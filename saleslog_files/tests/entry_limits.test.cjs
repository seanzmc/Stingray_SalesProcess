/** Three-month averages, roster and TODAY capacity, against the in-memory workbook. */
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {setup, sale, clone} = require('./fixtures/memory_workbook.cjs');

function archive(t, name, ann) {
  const sheet = t.sheet(name) || t.book.add(name);
  sheet.values[1].splice(15, 3, 'Ann', ann, 0);
  t.book.commit();
}

test('March 31 averages February, January and December once each', () => {
  const t = setup({now: '2027-03-31T10:00:00'});
  archive(t, '2/27', 12); archive(t, '1/27', 6); archive(t, '12/26', 0);
  assert.equal(t.c.computeThreeMonthAverageMap(['Ann']).Ann, 6);
});

test('January 31 averages across the year boundary', () => {
  const t = setup({now: '2027-01-31T10:00:00'});
  archive(t, '12/26', 9); archive(t, '11/26', 3); archive(t, '10/26', 0);
  assert.equal(t.c.computeThreeMonthAverageMap(['Ann']).Ann, 4);
});

test('a header-only SALESPEOPLE sheet gives empty maps, and sales still log', () => {
  const t = setup();
  for (const row of t.sheet('SALESPEOPLE').values.slice(1)) row.fill('');
  t.book.commit();
  assert.deepEqual(JSON.parse(JSON.stringify(t.c.getSalespersonMaps())), {aliasMap: {}, displayCodeMap: {}});
  t.enter(2, sale('new'));
  t.c.formatDateOffset = () => '10/31/2026';
  t.c.processDaily({suppressAlert: true});
  assert.equal(t.daily(), null);
  assert(t.customers('MONTHLY').includes('new'));
});

test('sales below row 101 stop processing before anything changes', () => {
  for (const extra of [102, 115]) {
    const t = setup();
    t.enter(2, sale('first'));
    t.enter(extra, sale('late'));
    const before = clone(t.book.state);
    t.c.formatDateOffset = () => '10/31/2026';
    assert.throws(() => t.c.processDaily({suppressAlert: true}), new RegExp(`TODAY row ${extra} `));
    assert.deepEqual(t.book.state, before);
    assert.equal(t.book.locked, false);
  }
});

test('an unfinished run still finishes its saved sales when later rows hold sales', () => {
  const t = setup();
  t.enter(2, sale('saved'));
  t.c.formatDateOffset = () => '10/31/2026';
  const create = t.c.createOperationCheckpoint;
  t.c.createOperationCheckpoint = data => { create(data); throw new Error('killed'); };
  const rollback = t.c._rollbackUnclearedDaily;
  t.c._rollbackUnclearedDaily = () => '';
  assert.throws(() => t.c.processDaily({suppressAlert: true}), /killed/);
  Object.assign(t.c, {createOperationCheckpoint: create, _rollbackUnclearedDaily: rollback});
  t.enter(105, sale('late'));
  t.c.processDaily({suppressAlert: true});
  assert.equal(t.daily(), null);
  assert(t.customers('MONTHLY').includes('saved'));
  assert.deepEqual(t.entered(), []);
  assert.equal(t.sheet('TODAY').values[104][1], 'late');
  assert.throws(() => t.c.processDaily({suppressAlert: true}), /TODAY row 105 /);
});

/** 100 new and 100 used sales: every input row full on both sides. */
function fillToday(t) {
  for (let row = 2; row <= 101; row++) {
    const values = sale(`new${row}`);
    values.splice(8, 6, `used${row}`, 'B', '', `ustock${row}`, '', 'bob');
    t.enter(row, values);
  }
}
const loggedCustomers = t => t.sheet('MONTHLY').values.slice(1)
  .flatMap(r => [r[1], r[8]]).filter(name => /^(new|used)\d+$/.test(name)).sort();
const allCustomers = Array.from({length: 100}, (_, i) => [`new${i + 2}`, `used${i + 2}`]).flat().sort();

test('a full TODAY sheet logs all 200 sales in one run', () => {
  const t = setup();
  fillToday(t);
  let largest = 0;
  const props = t.c.PropertiesService.getScriptProperties;
  t.c.PropertiesService.getScriptProperties = () => {
    const store = props();
    return {...store, setProperty(key, value) {
      if (key === 'DAILY_OPERATION_CHECKPOINT') largest = Math.max(largest, value.length);
      store.setProperty(key, value);
    }};
  };
  t.c.formatDateOffset = () => '10/31/2026';
  t.c.processDaily({suppressAlert: true});
  assert.equal(t.daily(), null);
  assert.deepEqual(loggedCustomers(t), allCustomers);
  assert.deepEqual(t.entered(), []);
  assert(largest > 3000 && largest < 5000, `checkpoint was ${largest} characters`);
});

for (const phase of ['PRE_MONTHLY_WRITE', 'MONTHLY_WRITE_STARTED', 'MONTHLY_WRITTEN', 'ANALYTICS_PENDING']) {
  test(`a full TODAY sheet killed at ${phase} logs each sale once after two retries`, () => {
    const t = setup();
    fillToday(t);
    t.c.formatDateOffset = () => '10/31/2026';
    const update = t.c.updateCheckpoint, create = t.c.createOperationCheckpoint, rollback = t.c._rollbackUnclearedDaily;
    const stop = saved => { if (saved === phase) throw new Error('killed'); };
    t.c.updateCheckpoint = (next, data) => { const ok = update(next, data); stop(next); return ok; };
    t.c.createOperationCheckpoint = data => { const ok = create(data); stop('PRE_MONTHLY_WRITE'); return ok; };
    t.c._rollbackUnclearedDaily = () => '';
    assert.throws(() => t.c.processDaily({suppressAlert: true}), /killed/);
    Object.assign(t.c, {updateCheckpoint: update, createOperationCheckpoint: create, _rollbackUnclearedDaily: rollback});
    assert.equal(t.daily().phase, phase);
    t.c.formatDateOffset = () => '11/1/2026';
    t.c.processDaily({suppressAlert: true});
    t.c.processDaily({suppressAlert: true});
    assert.equal(t.daily(), null);
    assert.deepEqual(loggedCustomers(t), allCustomers);
    assert.deepEqual(t.entered(), []);
    assert(t.sheet('MONTHLY').values.some(r => r[0] === '10/31/2026'));
    assert(!t.sheet('MONTHLY').values.some(r => r[0] === '11/1/2026'));
  });
}

test('a checkpoint saved by the previous version, with full row hashes, still resumes', () => {
  const t = setup();
  t.enter(2, sale('saved'));
  t.c.formatDateOffset = () => '10/31/2026';
  const update = t.c.updateCheckpoint;
  t.c.updateCheckpoint = (next, data) => {
    const ok = update(next, data);
    if (next === 'MONTHLY_WRITTEN') throw new Error('killed');
    return ok;
  };
  const rollback = t.c._rollbackUnclearedDaily;
  t.c._rollbackUnclearedDaily = () => '';
  assert.throws(() => t.c.processDaily({suppressAlert: true}), /killed/);
  Object.assign(t.c, {updateCheckpoint: update, _rollbackUnclearedDaily: rollback});
  const saved = JSON.parse(t.book.state.props.DAILY_OPERATION_CHECKPOINT);
  const row = t.sheet('TODAY').values[1].slice(0, 14);
  saved.sourceRows = [{sheetRow: 2, dataHash: t.c.generateDataHash([row])}];
  assert.equal(saved.sourceRows[0].dataHash.length, 64);
  t.book.state.props.DAILY_OPERATION_CHECKPOINT = JSON.stringify(saved);
  t.c.processDaily({suppressAlert: true});
  assert.equal(t.daily(), null);
  assert.deepEqual(t.customers('MONTHLY').filter(name => name === 'saved'), ['saved']);
  assert.deepEqual(t.entered(), []);
});

test('an oversized checkpoint is refused before anything is written', () => {
  const t = setup();
  const sourceRows = Array.from({length: 250}, (_, i) => ({sheetRow: i + 2, dataHash: 'f'.repeat(32)}));
  assert.equal(t.c.createOperationCheckpoint({dateStr: '10/31/2026', dateIso: '2026-10-31',
    rowCount: 250, rows: sourceRows.map(() => sale('x')), sourceRows, monthlySheetId: 2}), false);
  assert.equal(t.daily(), null);
});

test('a day logged in two runs counts as one selling day', () => {
  const t = setup();
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'sales_analytics.js'), 'utf8'), t.c);
  const header = date => [date, ...Array(13).fill('')];
  const row = (n, name) => [n, ...sale(name).slice(1)];
  const data = [header('10/30/2026'), row(1, 'a'), row(2, 'b'), header('10/30/2026'), row(1, 'c'),
    header('10/31/2026'), row(1, 'd'), header(''), row(1, 'e')];
  assert.equal(t.c.processMonthlyDataForAnalytics(data, {}).sellingDays, 3);
});

test('only sales cells in B:G or I:N make a row active', () => {
  const {c} = setup();
  for (const row of [undefined, null, [], [1], [1, ' ', 0, false, null, '', '', 2]]) {
    assert.equal(c.rowHasSalesActivity_(row), false);
  }
  for (let column = 0; column < 15; column++) {
    const row = Array(column + 1).fill('');
    row[column] = 'entered';
    assert.equal(c.rowHasSalesActivity_(row), column !== 0 && column !== 7 && column !== 14);
  }
});
