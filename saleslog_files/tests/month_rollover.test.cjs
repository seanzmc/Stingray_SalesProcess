/** End-to-end month rollover against an in-memory workbook that can be killed at any change. */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const WIDTH = 26, ROWS = 60;
const ROLLOVER = 'MONTH_ROLLOVER_CHECKPOINT', DAILY = 'DAILY_OPERATION_CHECKPOINT';
const grid = value => Array.from({length: ROWS}, () => Array(WIDTH).fill(value));
const clone = value => JSON.parse(JSON.stringify(value));

function sale(customer, rep = 'ann') {
  const row = Array(14).fill('');
  Object.assign(row, {1: customer, 2: 'A', 4: `stock-${customer}`, 6: rep});
  return row;
}

function inert(methods) {
  return new Proxy(methods, {get(target, key, proxy) {
    return key in target ? target[key] : () => proxy;
  }});
}

/**
 * Changes stay unsaved until a flush or read, as in Sheets; a kill may lose them.
 * Script Properties are saved immediately.
 */
class Workbook {
  constructor() {
    this.state = {sheets: [], props: {}, nextId: 1, active: 1};
    this.changes = 0;
    this.killAt = 0;
    this.dead = false;
    this.lossy = false;
  }
  add(name, from) {
    const base = from ? clone(from) : {values: grid(''), notes: grid(''), merges: []};
    const sheet = {...base, name, id: this.state.nextId++};
    this.state.sheets.push(sheet);
    return sheet;
  }
  named(name) { return this.state.sheets.find(sheet => sheet.name === name); }
  commit() { this.saved = clone({...this.state, props: {}}); }
  read() { if (this.dead) throw new Error('killed'); if (this.lossy) this.commit(); }
  change(label) {
    if (this.dead) throw new Error('killed');
    if (++this.changes === this.killAt) {
      this.dead = true;
      if (this.lossy) this.state = {...clone(this.saved), props: this.state.props};
      throw new Error(`killed before ${label}`);
    }
  }
  revive() { this.dead = false; this.killAt = 0; this.commit(); }
}

function sheetApi(book, id) {
  const data = () => book.state.sheets.find(sheet => sheet.id === id);
  const index = letter => letter.charCodeAt(0) - 64;
  const api = {
    id,
    getSheetId: () => id,
    getName: () => data().name,
    getMaxRows: () => ROWS,
    getMaxColumns: () => WIDTH,
    getLastRow() {
      book.read();
      for (let i = ROWS; i > 0; i--) if (data().values[i - 1].some(value => value !== '')) return i;
      return 0;
    },
    setName(name) {
      book.change('setName');
      if (book.named(name)) throw new Error('duplicate name');
      data().name = name;
      return api;
    },
    setTabColor() { book.change('setTabColor'); return api; },
    getConditionalFormatRules: () => [],
    getRangeList: list => {
      const ranges = list.map(a1 => api.getRange(a1));
      return inert({
        clearContent() { ranges.forEach(r => r.clearContent()); return this; },
        setNote(note) { ranges.forEach(r => r.setNote(note)); return this; },
      });
    },
    getRange(a, col, rows = 1, cols = 1) {
      let row = a;
      if (typeof a === 'string') {
        const [, c1, r1, c2 = c1, r2 = r1] = a.match(/^([A-Z])(\d+)(?::([A-Z])(\d+))?$/);
        [row, col, rows, cols] = [+r1, index(c1), r2 - r1 + 1, index(c2) - index(c1) + 1];
      }
      assert(row >= 1 && row + rows - 1 <= ROWS && col + cols - 1 <= WIDTH, 'range outside sheet');
      const take = cells => Array.from({length: rows}, (_, i) => cells[row - 1 + i].slice(col - 1, col - 1 + cols));
      const fill = (cells, value) => {
        for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) cells[row - 1 + i][col - 1 + j] = value;
      };
      const inside = m => m.row >= row && m.row < row + rows && m.col >= col && m.col < col + cols;
      return inert({
        getRow: () => row,
        getColumn: () => col,
        getValue() { book.read(); return data().values[row - 1][col - 1]; },
        getValues() { book.read(); return clone(take(data().values)); },
        getNotes() { book.read(); return clone(take(data().notes)); },
        getFontColors: () => take(data().values).map(r => r.map(() => '#000000')),
        getBackgrounds: () => take(data().values).map(r => r.map(() => '#ffffff')),
        getNumberFormats: () => take(data().values).map(r => r.map(() => 'General')),
        setValues(values) {
          book.change('setValues');
          if (book.dropWrites && book.dropWrites(data().name, col)) return this;
          assert.equal(values.length, rows);
          values.forEach((r, i) => r.forEach((v, j) => { data().values[row - 1 + i][col - 1 + j] = v; }));
          return this;
        },
        setValue(value) { book.change('setValue'); data().values[row - 1][col - 1] = value; return this; },
        setNote(note) {
          book.change('setNote');
          if (rows === 1 && cols === 14) data().notes[row - 1][0] = note; else fill(data().notes, note);
          return this;
        },
        clear() { book.change('clear'); fill(data().values, ''); return this; },
        clearContent() { book.change('clearContent'); fill(data().values, ''); return this; },
        clearNote() { book.change('clearNote'); fill(data().notes, ''); return this; },
        merge() { book.change('merge'); data().merges.push({row, col, rows, cols}); return this; },
        breakApart() { book.change('breakApart'); data().merges = data().merges.filter(m => !inside(m)); return this; },
        getMergedRanges() {
          book.read();
          return data().merges.filter(inside).map(m => ({
            getRow: () => m.row, getColumn: () => m.col, getWidth: () => m.cols,
            getNumRows: () => m.rows, getNumColumns: () => m.cols,
          }));
        },
      });
    },
  };
  return inert(api);
}

function setup({now = '2026-11-02T10:00:00'} = {}) {
  const book = new Workbook();
  const today = book.add('TODAY'), monthly = book.add('MONTHLY');
  book.add('SALESPEOPLE').values.splice(0, 3, ...['Name', 'Ann', 'Bob'].map(name => [name, ...Array(WIDTH - 1).fill('')]));
  const september = book.add('9/26');
  const leaderboard = [['Ann', 2, 4], ['Bob', 1, 6]];
  leaderboard.forEach((row, i) => today.values[i + 1].splice(15, 3, ...row));
  [['Ann', 4, 0], ['Bob', 6, 0]].forEach((row, i) => september.values[i + 1].splice(15, 3, ...row));
  monthly.values[0][1] = 'Customer';
  const put = (row, values) => monthly.values[row - 1].splice(0, 14, ...values);
  const header = (row, date) => {
    put(row, [date, ...Array(13).fill('')]);
    monthly.notes[row - 1][0] = `DAILY_OPERATION:old-${row}`;
    monthly.merges.push({row, col: 1, rows: 1, cols: 14});
  };
  header(2, '10/30/2026'); put(3, [1, ...sale('one').slice(1)]); put(4, [2, ...sale('two', 'bob').slice(1)]);
  header(5, '10/31/2026'); put(6, [1, ...sale('three').slice(1)]);
  monthly.notes[2][1] = 'duplicate warning';
  book.commit();

  const wrappers = new Map();
  const wrap = sheet => {
    if (!sheet) return null;
    if (!wrappers.has(sheet.id)) wrappers.set(sheet.id, sheetApi(book, sheet.id));
    return wrappers.get(sheet.id);
  };
  const alerts = [];
  const answers = [];
  let uuid = 0;
  const SS = {
    toast() {},
    getSheetByName(name) { book.read(); return wrap(book.named(name)); },
    getSheets() { book.read(); return book.state.sheets.map(wrap); },
    getActiveSheet: () => wrap(book.state.sheets.find(sheet => sheet.id === book.state.active) || book.state.sheets[0]),
    setActiveSheet(sheet) { book.change('setActiveSheet'); book.state.active = sheet.id; },
    insertSheet(name, index, {template}) {
      book.change('insertSheet');
      const sheet = book.add(name, book.state.sheets.find(entry => entry.id === template.id));
      book.state.active = sheet.id;
      return wrap(sheet);
    },
  };
  const Button = {YES: 'YES', NO: 'NO', CANCEL: 'CANCEL'};
  const c = vm.createContext({
    console: {info() {}, error() {}, warn() {}},
    Logger: {log() {}},
    Utilities: {
      getUuid: () => `id-${++uuid}`,
      formatDate: d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      DigestAlgorithm: {SHA_256: 'sha256'}, Charset: {UTF_8: 'utf8'},
      computeDigest: (_, text) => [...crypto.createHash('sha256').update(text).digest()].map(b => b > 127 ? b - 256 : b),
    },
    Session: {getScriptTimeZone: () => 'UTC'},
    CacheService: {getScriptCache: () => ({remove() {}, get: () => null, put() {}})},
    PropertiesService: {getScriptProperties: () => ({
      getProperty(key) { if (book.dead) throw new Error('killed'); return book.state.props[key] ?? null; },
      setProperty(key, value) { book.change(`save ${key}`); book.state.props[key] = value; },
      deleteProperty(key) { book.change(`delete ${key}`); delete book.state.props[key]; },
    })},
    SpreadsheetApp: {
      getActive: () => SS,
      flush() { book.read(); },
      BorderStyle: {},
      getUi: () => ({
        Button, ButtonSet: {YES_NO: 1, YES_NO_CANCEL: 2, OK: 3},
        alert(...args) {
          const asks = args[2] === 1 || args[2] === 2;
          alerts.push(`${args[0]}\n${args[1]}`);
          return asks ? answers.shift() || Button.YES : Button.OK;
        },
      }),
    },
  });
  vm.runInContext(`{ const Real = Date;
    globalThis.Date = class extends Real {
      constructor(...args) { if (args.length) super(...args); else super(${JSON.stringify(now)}); }
    }; }`, c);
  for (const file of ['error_logger.js', 'monthly_reads.js', 'core_saleslogPro.js', 'daily_diagnostics.js',
    'daily_rollback.js', 'daily_recovery.js', 'month_rollover.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), c);
  }
  Object.assign(c, {
    acquireScriptLockWithRetry: () => ({success: true, attempts: 1, lock: {releaseLock() {}}}),
    shouldSkipSundays: () => false,
    getSalespersonMaps: () => ({aliasMap: {ANN: 'Ann', BOB: 'Bob'}, displayCodeMap: {}}),
    reapplyCF() {},
    invalidateAnalyticsCache() {},
    calculateMonthlyAnalytics: () => ({}),
    writeAnalyticsToMonthly(_, sheet) { sheet.getRange('T7').setValue('refreshed'); },
    _formatDailyMonthlyRows: () => [],
    _flagDailyMonthlyDuplicates: () => [],
    _showDailyResult() {},
  });
  const t = {
    c, book, alerts, answers,
    sheet: name => book.named(name),
    pending: () => book.state.props[ROLLOVER] ? JSON.parse(book.state.props[ROLLOVER]) : null,
    daily: () => book.state.props[DAILY] ? JSON.parse(book.state.props[DAILY]) : null,
    enter(row, values) { t.sheet('TODAY').values[row - 1].splice(0, 14, ...values); book.commit(); },
    entered: () => t.sheet('TODAY').values.slice(1, 51).map(r => r[1]).filter(Boolean),
    customers: name => t.sheet(name).values.slice(1).map(r => r[1]).filter(Boolean),
    run(...reply) { answers.splice(0, answers.length, ...reply); c.rolloverMonth(); },
    lastAlert: () => alerts[alerts.length - 1],
    /** Kills the execution before one numbered change; every later call fails too. */
    kill(number, lossy = false) {
      Object.assign(book, {changes: 0, killAt: number, lossy});
      book.commit();
      t.run();
      const died = book.dead;
      book.revive();
      return died;
    },
    killWhen(label) {
      const original = book.change;
      book.change = name => {
        if (!book.dead && name === label) { book.dead = true; throw new Error(`killed before ${label}`); }
        original.call(book, name);
      };
      t.run();
      book.change = original;
      assert(book.dead, `never reached ${label}`);
      book.revive();
    },
    killAfterPhase(phase) {
      const save = c._saveRolloverCheckpoint;
      c._saveRolloverCheckpoint = value => {
        const result = save(value);
        if (value.phase === phase) { book.dead = true; throw new Error('killed'); }
        return result;
      };
      t.run();
      c._saveRolloverCheckpoint = save;
      book.revive();
      assert.equal(t.pending().phase, phase);
    },
  };
  return t;
}

const summary = t => ({
  names: t.book.state.sheets.map(sheet => sheet.name).sort(),
  archive: (({values, notes, merges}) => ({values, notes, merges}))(t.sheet('10/26')),
  monthly: (({values, notes, merges}) => ({values, notes, merges}))(t.sheet('MONTHLY')),
  today: t.sheet('TODAY').values,
  props: t.book.state.props,
});

function assertClosed(t) {
  assert.equal(t.pending(), null);
  assert.deepEqual(t.book.state.sheets.map(sheet => sheet.name).sort(), ['10/26', '9/26', 'MONTHLY', 'SALESPEOPLE', 'TODAY']);
  assert.deepEqual(t.customers('10/26'), ['one', 'two', 'three']);
  assert.equal(t.sheet('10/26').values[6][19], 'refreshed');
  assert.deepEqual(t.sheet('10/26').merges.map(m => m.row), [2, 5]);
  assert.equal(t.sheet('10/26').notes[2][1], 'duplicate warning');
  assert.deepEqual(t.sheet('10/26').values.slice(1, 3).map(r => r.slice(15, 18)), [['Ann', 2, 4], ['Bob', 1, 6]]);
  assert.deepEqual(t.customers('MONTHLY'), []);
  assert.deepEqual(t.sheet('MONTHLY').merges, []);
  // September and October archives average (4+2)/2 and (6+1)/2.
  assert.deepEqual(t.sheet('TODAY').values.slice(1, 3).map(r => r.slice(15, 18)), [['Ann', '', 3], ['Bob', '', 3.5]]);
}

test('uninterrupted rollover archives once and resets totals', () => {
  const t = setup();
  t.run();
  assertClosed(t);
  assert.match(t.alerts[0], /close 2026-10[\s\S]*"10\/26"/);
  assert.match(t.lastAlert(), /Complete/);
  assert.equal(t.book.state.active, t.sheet('TODAY').id);
});

for (const lossy of [false, true]) {
  test(`a kill before any change, then a retry, closes the month once (unsaved changes ${lossy ? 'lost' : 'kept'})`, () => {
    const clean = setup();
    clean.run();
    const expected = summary(clean);
    let number = 1;
    for (; ; number++) {
      const t = setup();
      if (!t.kill(number, lossy)) break;
      t.run();
      assertClosed(t);
      assert.deepEqual(summary(t), expected, `kill ${number}`);
    }
    assert(number > 12, `only ${number} changes exercised`);
  });

  test(`two kills, then a retry, close the month once (unsaved changes ${lossy ? 'lost' : 'kept'})`, () => {
    for (let first = 1; ; first++) {
      if (!setup().kill(first, lossy)) break;
      for (let second = 1; ; second++) {
        const t = setup();
        t.kill(first, lossy);
        if (!t.kill(second, lossy)) break;
        t.run();
        assertClosed(t);
      }
    }
  });
}

test('sales logged after a recovered rollover produce correct new-month totals', () => {
  const t = setup();
  t.enter(2, sale('new'));
  t.killWhen('clearContent');
  t.run();
  assertClosed(t);
  assert.deepEqual(t.entered(), ['new']);
  t.c.formatDateOffset = () => '11/1/2026';
  t.c.processDaily();
  assert.deepEqual(t.customers('MONTHLY'), ['new']);
  assert.deepEqual(t.sheet('TODAY').values[1].slice(15, 17), ['Ann', 1]);
});

for (const phase of ['ARCHIVING', 'ARCHIVED', 'MONTHLY_CLEARED']) {
  test(`daily processing, recalculation and refresh stop while ${phase}`, () => {
    const t = setup();
    t.enter(2, sale('new'));
    t.killAfterPhase(phase);
    const before = summaryState(t);
    assert.throws(() => t.c.processDaily({suppressAlert: true}), /rollover "10\/26" is unfinished/);
    t.c.recalcMtdFromMonthly();
    assert.match(t.lastAlert(), /rollover "10\/26" is unfinished/);
    assert.throws(() => t.c.manualRefreshLeaderboard(), /rollover "10\/26" is unfinished/);
    assert.deepEqual(summaryState(t), before);
    t.run();
    assertClosed(t);
    assert.deepEqual(t.entered(), ['new']);
  });
}

function summaryState(t) { return clone(t.book.state); }

test('an unrelated archive with the same name is never reused or changed', () => {
  const t = setup();
  t.book.add('10/26').values[1][1] = 'unrelated';
  t.book.commit();
  const before = summaryState(t);
  t.run();
  assert.match(t.lastAlert(), /already exists/);
  assert.deepEqual(summaryState(t), before);
});

for (const phase of ['ARCHIVING', 'ARCHIVED']) {
  test(`an unrelated archive added while ${phase} stops until it is renamed`, () => {
    const t = setup();
    t.killAfterPhase(phase);
    t.book.add('10/26').values[1][1] = 'unrelated';
    t.run();
    assert.match(t.lastAlert(), /Another sheet is already named/);
    assert.deepEqual(t.customers('MONTHLY'), ['one', 'two', 'three']);
    assert.deepEqual(t.customers('10/26'), ['unrelated']);
    t.sheet('10/26').name = 'mine';
    t.run();
    assert.equal(t.pending(), null);
    assert.deepEqual(t.customers('10/26'), ['one', 'two', 'three']);
    assert.deepEqual(t.customers('mine'), ['unrelated']);
  });
}

test('MONTHLY edited after the unfinished copy stops; deleting the copy makes a new one', () => {
  const t = setup();
  t.killWhen('setActiveSheet');
  const copy = t.pending().tempName;
  t.sheet('MONTHLY').values[6].splice(0, 14, ...[2, ...sale('late').slice(1)]);
  t.run();
  assert.match(t.lastAlert(), /does not match MONTHLY/);
  assert.deepEqual(t.customers('MONTHLY'), ['one', 'two', 'three', 'late']);
  t.book.state.sheets = t.book.state.sheets.filter(sheet => sheet.name !== copy);
  t.run();
  assert.equal(t.pending(), null, t.lastAlert());
  assert.deepEqual(t.customers('10/26'), ['one', 'two', 'three', 'late']);
  assert.deepEqual(t.customers('MONTHLY'), []);
});

for (const stage of ['before', 'after']) {
  test(`a sale typed on MONTHLY ${stage} its clear is never erased`, () => {
    const t = setup();
    if (stage === 'before') t.killAfterPhase('ARCHIVED'); else t.killWhen('clearNote');
    const row = stage === 'before' ? 7 : 2;
    t.sheet('MONTHLY').values[row - 1].splice(0, 14, ...[1, ...sale('typed').slice(1)]);
    t.run();
    assert.match(t.lastAlert(), new RegExp(`MONTHLY rows ${row} are not in archive`));
    assert(t.customers('MONTHLY').includes('typed'));
    t.sheet('MONTHLY').values[row - 1].fill('', 0, 14);
    t.run();
    assertClosed(t);
  });
}

test('a sale typed on MONTHLY after a verified clear survives the retry', () => {
  const t = setup();
  t.killAfterPhase('MONTHLY_CLEARED');
  t.sheet('MONTHLY').values[1].splice(0, 14, ...sale('typed'));
  t.run();
  assert.equal(t.pending(), null);
  assert.deepEqual(t.customers('MONTHLY'), ['typed']);
});

test('archive deleted before any clear is made again', () => {
  const t = setup();
  t.killAfterPhase('ARCHIVED');
  const id = t.pending().archiveSheetId;
  t.book.state.sheets = t.book.state.sheets.filter(sheet => sheet.id !== id);
  t.run();
  assertClosed(t);
});

test('archive deleted after MONTHLY changed stops until it is restored', () => {
  const t = setup();
  t.killAfterPhase('MONTHLY_CLEARED');
  const id = t.pending().archiveSheetId;
  const archive = t.book.state.sheets.find(sheet => sheet.id === id);
  t.book.state.sheets = t.book.state.sheets.filter(sheet => sheet !== archive);
  t.run();
  assert.match(t.lastAlert(), /Restore the sheet from version history/);
  assert.equal(t.pending().phase, 'MONTHLY_CLEARED');
  t.book.state.sheets.push(archive);
  t.run();
  assertClosed(t);
});

test('a failed copy leaves nothing pending, so daily logging continues', () => {
  const t = setup();
  const before = summaryState(t);
  t.c.SpreadsheetApp.getActive().insertSheet = () => { throw new Error('cell limit'); };
  t.run();
  assert.match(t.lastAlert(), /cell limit/);
  assert.doesNotMatch(t.lastAlert(), /paused/);
  assert.deepEqual(summaryState(t), before);
});

test('an ordinary failure after the copy is resumed into the same archive', () => {
  const t = setup();
  const reapply = t.c.reapplyCF;
  t.c.reapplyCF = () => { throw new Error('CF failed'); };
  t.run();
  assert.match(t.lastAlert(), /CF failed[\s\S]*paused/);
  t.c.reapplyCF = reapply;
  t.run();
  assertClosed(t);
});

test('a leaderboard missing from the archive stops before MONTHLY is cleared', () => {
  const t = setup();
  t.book.dropWrites = name => name.startsWith('Rollover');
  t.run();
  assert.match(t.lastAlert(), /archived leaderboard does not match/);
  assert.deepEqual(t.customers('MONTHLY'), ['one', 'two', 'three']);
  t.book.dropWrites = null;
  t.run();
  assertClosed(t);
});

test('TODAY totals that did not reset keep the rollover pending', () => {
  const t = setup();
  t.book.dropWrites = (name, col) => name === 'TODAY' && col === 18;
  t.run();
  assert.match(t.lastAlert(), /TODAY totals could not be verified/);
  assert.equal(t.pending().phase, 'MONTHLY_CLEARED');
  t.book.dropWrites = null;
  t.run();
  assertClosed(t);
});

test('an interrupted rollover can be cancelled only before the archive is verified', () => {
  const t = setup();
  const before = clone(t.sheet('MONTHLY'));
  t.killAfterPhase('ARCHIVING');
  t.killWhen('setTabColor');
  t.run('NO');
  assert.deepEqual(t.sheet('MONTHLY'), before);
  assert.match(t.lastAlert(), /cancelled[\s\S]*delete the unfinished copy/);
  assert.equal(t.pending(), null);
  assert.deepEqual(t.customers('MONTHLY'), ['one', 'two', 'three']);

  const later = setup();
  later.killAfterPhase('ARCHIVED');
  later.run('NO');
  assert.equal(later.pending().phase, 'ARCHIVED');
});

test('cancelling either prompt changes nothing', () => {
  const t = setup();
  const before = summaryState(t);
  t.run('NO');
  assert.deepEqual(summaryState(t), before);
  t.enter(2, sale('waiting'));
  const waiting = summaryState(t);
  t.run('YES', 'NO');
  assert.match(t.lastAlert(), /TODAY still has 1 unlogged row/);
  assert.deepEqual(summaryState(t), waiting);
});

test('sales dated in another month are named before closing', () => {
  const t = setup();
  t.sheet('MONTHLY').values[4][0] = '11/1/2026';
  t.run('YES', 'NO');
  assert.match(t.lastAlert(), /sales dated 2026-11-01/);
  assert.deepEqual(t.customers('MONTHLY'), ['one', 'two', 'three']);
});

test('January closes December of the previous year', () => {
  const t = setup({now: '2027-01-02T10:00:00'});
  t.run();
  assert(t.sheet('12/26'));
});

/** Leaves a daily run at the named phase, as a hard kill would. */
function interruptDaily(t, date, phase) {
  t.c.formatDateOffset = () => date;
  const update = t.c.updateCheckpoint, create = t.c.createOperationCheckpoint, rollback = t.c._rollbackUnclearedDaily;
  const stop = saved => { if (saved === phase) throw new Error('killed'); };
  t.c.updateCheckpoint = (next, data) => { const ok = update(next, data); stop(next); return ok; };
  t.c.createOperationCheckpoint = data => { const ok = create(data); stop('PRE_MONTHLY_WRITE'); return ok; };
  t.c._rollbackUnclearedDaily = () => '';
  assert.throws(() => t.c.processDaily({suppressAlert: true}), /killed/);
  Object.assign(t.c, {updateCheckpoint: update, createOperationCheckpoint: create, _rollbackUnclearedDaily: rollback});
  assert.equal(t.daily().phase, phase);
}

for (const phase of ['PRE_MONTHLY_WRITE', 'MONTHLY_WRITTEN', 'ANALYTICS_PENDING']) {
  test(`recovery before rollover finishes the saved sale and logs no new TODAY rows (${phase})`, () => {
    const t = setup();
    t.enter(2, sale('last'));
    interruptDaily(t, '10/31/2026', phase);
    t.enter(3, sale('november'));
    t.c.formatDateOffset = () => '11/1/2026';
    t.run();
    assert.equal(t.pending(), null);
    assert.equal(t.daily(), null);
    assert.deepEqual(t.customers('10/26'), ['one', 'two', 'three', 'last']);
    assert.deepEqual(t.sheet('10/26').values[1].slice(15, 17), ['Ann', 3]);
    assert.deepEqual(t.entered(), ['november']);
    t.c.processDaily();
    assert.deepEqual(t.customers('MONTHLY'), ['november']);
  });
}

test('a recovery that retires its checkpoint does not log the replacement rows', () => {
  const t = setup();
  t.enter(2, sale('last'));
  interruptDaily(t, '10/31/2026', 'PRE_MONTHLY_WRITE');
  t.enter(2, sale('november'));
  t.run();
  assert.equal(t.daily(), null);
  assert.deepEqual(t.customers('10/26'), ['one', 'two', 'three']);
  assert.deepEqual(t.entered(), ['november']);
});

test('an unstarted new-month daily run waits and logs into the new month', () => {
  const t = setup();
  t.enter(2, sale('november'));
  interruptDaily(t, '11/1/2026', 'PRE_MONTHLY_WRITE');
  t.run();
  assertClosed(t);
  t.c.formatDateOffset = () => '11/2/2026';
  t.c.processDaily();
  assert.equal(t.daily(), null);
  assert.deepEqual(t.customers('MONTHLY'), ['november']);
  assert.equal(t.sheet('MONTHLY').values[1][0], '11/1/2026');
});

test('daily recovery that cannot finish stops the rollover before archiving', () => {
  const t = setup();
  t.enter(2, sale('last'));
  interruptDaily(t, '10/31/2026', 'MONTHLY_WRITTEN');
  t.sheet('MONTHLY').values[7][1] = 'edited';
  t.run();
  assert.match(t.lastAlert(), /Rollover Failed/);
  assert.equal(t.pending(), null);
  assert(!t.sheet('10/26'));
  assert.deepEqual(t.entered(), ['last']);
});
