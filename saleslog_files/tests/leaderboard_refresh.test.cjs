/** Salesperson refresh and the shared sales lock, against the in-memory workbook. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {setup, sale, clone} = require('./fixtures/memory_workbook.cjs');

const MERGE = row => ({row, col: 1, rows: 1, cols: 14});

/** Ann has seven delivered sales on MONTHLY and 7 MTD; Bob has one. */
function start(names = ['Ann', 'Bob']) {
  const t = setup();
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'sales_analytics.js'), 'utf8'), t.c);
  const monthly = t.sheet('MONTHLY');
  for (let i = 1; i < monthly.values.length; i++) monthly.values[i].fill('');
  monthly.values[1][0] = '10/30/2026';
  monthly.merges = [MERGE(2)];
  for (let i = 0; i < 8; i++) {
    monthly.values[2 + i].splice(0, 14, i + 1, ...sale(`c${i}`, i < 7 ? 'ann' : 'bob').slice(1));
  }
  t.sheet('TODAY').values[1].splice(15, 3, 'Ann', 7, 4);
  t.sheet('TODAY').values[2].splice(15, 3, 'Bob', 1, 6);
  roster(t, names);
  t.book.commit();
  return t;
}
function roster(t, names) {
  const values = t.sheet('SALESPEOPLE').values;
  for (let i = 1; i < values.length; i++) values[i].fill('');
  names.forEach((name, i) => { values[i + 1][0] = name; });
}
const board = (t, rows = 4) => t.sheet('TODAY').values.slice(1, rows + 1).map(r => r.slice(15, 18));
const refresh = t => { try { t.c.manualRefreshLeaderboard(); return ''; } catch (error) { return error.message; } };
const EMPTY = ['', '', ''];

test('refresh rebuilds MTD and averages for the current roster', () => {
  const t = start(['Ann', 'Bob', 'Cy']);
  assert.equal(refresh(t), '');
  assert.deepEqual(board(t), [['Ann', 7, 4], ['Bob', 1, 6], ['Cy', 0, 0], EMPTY]);
});

for (const lossy of [false, true]) {
  test(`a kill before any refresh change keeps 7, and a retry finishes (unsaved changes ${lossy ? 'lost' : 'kept'})`, () => {
    const clean = start(['Ann', 'Bob', 'Cy']);
    refresh(clean);
    const expected = clone(clean.sheet('TODAY').values);
    let number = 1;
    for (; ; number++) {
      const t = start(['Ann', 'Bob', 'Cy']);
      if (!t.kill(number, lossy, () => refresh(t))) break;
      const ann = board(t).find(row => row[0] === 'Ann');
      assert.equal(ann && ann[1], 7, `kill ${number}`);
      assert.equal(refresh(t), '');
      assert.deepEqual(t.sheet('TODAY').values, expected, `kill ${number}`);
    }
    assert(number > 1);
  });
}

test('a rep already reset to 0 by an earlier interrupted refresh gets 7 back', () => {
  const t = start();
  t.sheet('TODAY').values[1].fill('', 15, 18);
  assert.equal(refresh(t), '');
  assert.deepEqual(board(t, 2), [['Ann', 7, 4], ['Bob', 1, 6]]);
});

test('refresh and recalculation agree with and without merged date headers', () => {
  for (const merged of [true, false]) {
    const t = start();
    if (!merged) t.sheet('MONTHLY').merges = [];
    refresh(t);
    const refreshed = board(t, 2);
    assert.deepEqual(refreshed, [['Ann', 7, 4], ['Bob', 1, 6]]);
    t.c.applyMonthlyRowFormatting = () => [];
    t.c.refreshAnalyticsInternal = () => ({success: true});
    t.sheet('TODAY').values[1][16] = 99;
    t.c.recalcMtdFromMonthly();
    assert.deepEqual(board(t, 2), refreshed);
  }
});

test('MONTHLY with no sales refreshes to zero', () => {
  for (const firstRow of [0, 1]) {
    const t = start();
    for (const row of t.sheet('MONTHLY').values.slice(firstRow)) row.fill('');
    t.sheet('MONTHLY').merges = [];
    assert.equal(refresh(t), '');
    assert.deepEqual(board(t, 2), [['Bob', 0, 6], ['Ann', 0, 4]]);
  }
});

test('one refresh credits a new alias on both reports, despite a cached roster', () => {
  const t = start();
  const monthly = t.sheet('MONTHLY').values;
  monthly[9][6] = 'CY2';
  monthly[4][19] = 99;
  monthly[10][18] = 'Removed rep';
  const removed = [];
  t.c.invalidateSalespersonMapCache = () => { removed.push(1); };
  const maps = t.c.getSalespersonMaps;
  t.c.getSalespersonMaps = () => removed.length ? maps() : {aliasMap: {ANN: 'Ann'}, displayCodeMap: {}};
  roster(t, ['Ann', 'Cy']);
  t.sheet('SALESPEOPLE').values[2][1] = 'cy2';
  t.sheet('SALESPEOPLE').values[2][2] = 'CY';
  t.book.reads = [];
  assert.equal(refresh(t), '');
  assert.deepEqual(board(t, 3), [['Ann', 7, 4], ['Cy', 1, 0], EMPTY]);
  assert.equal(monthly[4][19], 8);
  assert.equal(monthly[5][19], 1);
  assert.deepEqual(monthly.slice(8, 11).map(row => row.slice(18, 22)), [
    ['Ann', 7, 0, 7], ['CY', 1, 0, 1], ['', '', '', ''],
  ]);
  assert.equal(t.book.reads.filter(read => read === 'MONTHLY.getValues:1').length, 1);
});

test('a failed analytics write reports the partial refresh and a retry repairs the report', () => {
  const t = start();
  const write = t.c.writeAnalyticsToMonthly;
  t.c.writeAnalyticsToMonthly = () => { throw new Error('write failed'); };
  assert.match(refresh(t), /Leaderboard updated, but MONTHLY analytics failed: write failed/);
  assert.match(t.lastAlert(), /write failed/);
  t.c.writeAnalyticsToMonthly = write;
  assert.equal(refresh(t), '');
  assert.equal(t.sheet('MONTHLY').values[4][19], 8);
});

test('a failed read leaves the leaderboard unchanged', () => {
  for (const fn of ['_readMonthlySalesSnapshot', 'computeThreeMonthAverageMap', 'getSalespersonMaps']) {
    const t = start(['Ann']);
    const before = clone(t.book.state);
    t.c[fn] = () => { throw new Error('service failed'); };
    assert.match(refresh(t), /service failed/, fn);
    assert.deepEqual(t.book.state, before, fn);
    assert.equal(t.book.locked, false);
  }
});

test('a shrinking roster clears only surplus leaderboard rows', () => {
  const t = start(['Ann']);
  t.sheet('TODAY').values[2][14] = 'beside';
  t.sheet('TODAY').values[2][18] = 'beside';
  const cleared = [];
  const change = t.book.change;
  t.book.change = label => { cleared.push(label); change.call(t.book, label); };
  assert.equal(refresh(t), '');
  assert.deepEqual(board(t, 3), [['Ann', 7, 4], EMPTY, EMPTY]);
  assert.equal(t.sheet('TODAY').values[2][14], 'beside');
  assert.equal(t.sheet('TODAY').values[2][18], 'beside');
  assert(cleared.indexOf('setValues') < cleared.indexOf('clear'), 'writes before clearing');
});

test('blank roster rows and the active range agree', () => {
  const t = start(['Ann', '', '  ', 'Bob', '']);
  t.sheet('SALESPEOPLE').values[8][2] = 'stray display code';
  assert.equal(refresh(t), '');
  assert.deepEqual(board(t, 3), [['Ann', 7, 4], ['Bob', 1, 6], EMPTY]);
  assert.equal(t.c.getDynamicLeaderboardRanges().leaderboard, 'P2:R3');
});

test('an empty roster clears the leaderboard', () => {
  const t = start([]);
  assert.equal(refresh(t), '');
  assert.deepEqual(board(t, 3), [['', 0, 0], EMPTY, EMPTY]);
  assert.equal(t.c.getDynamicLeaderboardRanges().leaderboard, 'P2:R2');
});

test('an unreadable roster never shrinks the active range', () => {
  const t = start();
  t.c.getSheets = () => { throw new Error('service failed'); };
  assert.throws(() => t.c.getDynamicLeaderboardRanges(), /service failed/);
});

test('a daily run overlapping a refresh waits, and its sale is kept', () => {
  const t = start();
  t.enter(2, sale('new', 'ann'));
  t.c.formatDateOffset = () => '10/31/2026';
  let attempts = 0;
  for (const fn of ['computeThreeMonthAverageMap', 'reapplyCF', 'getSalespersonMaps']) {
    const original = t.c[fn];
    t.c[fn] = (...args) => {
      attempts++;
      assert.throws(() => t.c.processDaily({suppressAlert: true}), /Could not acquire script lock/);
      t.c[fn] = original;
      return original(...args);
    };
  }
  assert.equal(refresh(t), '');
  assert.equal(attempts, 3);
  assert.deepEqual(t.entered(), ['new']);
  t.c.processDaily({suppressAlert: true});
  assert.deepEqual(board(t, 1), [['Ann', 8, 4]]);
  assert.equal(refresh(t), '');
  assert.deepEqual(board(t, 1), [['Ann', 8, 4]]);
});

test('a refresh overlapping a daily run is refused', () => {
  const t = start();
  t.enter(2, sale('new', 'ann'));
  t.c.formatDateOffset = () => '10/31/2026';
  let refused = '';
  t.c.writeAnalyticsToMonthly = () => { refused = refresh(t); };
  t.c.processDaily({suppressAlert: true});
  assert.match(refused, /Could not acquire script lock/);
  assert.deepEqual(board(t, 1), [['Ann', 8, 4]]);
});

/** Records the order of commits and lock release. */
function traced({flushError} = {}) {
  const t = setup();
  const events = [];
  t.c.acquireScriptLockWithRetry = () => ({success: true, attempts: 1, lock: {releaseLock() { events.push('release'); }}});
  t.c.SpreadsheetApp.flush = () => { events.push('flush'); if (flushError) throw flushError; };
  t.c.logError = (context, error) => { events.push(`log ${error.message}`); };
  return {t, events};
}

test('pending writes are committed before the lock is released', () => {
  const {t, events} = traced();
  assert.equal(t.c.withScriptLock(() => { events.push('work'); return 5; }), 5);
  assert.deepEqual(events, ['work', 'flush', 'release']);
});

test('a processing error still commits, releases, and reaches the caller', () => {
  const {t, events} = traced();
  const failure = new Error('work failed');
  assert.throws(() => t.c.withScriptLock(() => { throw failure; }), error => error === failure);
  assert.deepEqual(events, ['flush', 'release']);
});

test('a commit error releases the lock and reaches the caller', () => {
  const failure = new Error('commit failed');
  const {t, events} = traced({flushError: failure});
  assert.throws(() => t.c.withScriptLock(() => 5), error => error === failure);
  assert.deepEqual(events.slice(-1), ['release']);
});

test('a commit error never hides the processing error', () => {
  const {t, events} = traced({flushError: new Error('commit failed')});
  const failure = new Error('work failed');
  assert.throws(() => t.c.withScriptLock(() => { throw failure; }), error => error === failure);
  assert.deepEqual(events, ['flush', 'log commit failed', 'release']);
});
