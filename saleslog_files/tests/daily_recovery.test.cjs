/** End-to-end daily recovery against in-memory TODAY and MONTHLY sheets. */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const DAY_1 = '9/7/2026';
const DAY_2 = '9/8/2026';
const COLS = 14;

function sale(customer) {
  const row = Array(COLS).fill('');
  row[1] = customer;
  row[2] = 'A';
  row[4] = `stock-${customer}`;
  row[6] = 'REP';
  return row;
}

/** Minimal sheet: values, notes and merged date headers are real; styling is inert. */
class Sheet {
  constructor(id, rowCount) {
    this.id = id;
    this.values = Array.from({length: rowCount}, () => Array(COLS).fill(''));
    this.notes = this.values.map(() => Array(COLS).fill(''));
    this.formats = this.values.map(() => Array(COLS).fill('General'));
    this.merged = new Set();
  }
  getSheetId() { return this.id; }
  getMaxRows() { return this.values.length; }
  getLastRow() {
    for (let i = this.values.length; i > 0; i--) {
      if (this.values[i - 1].some(value => value !== '')) return i;
    }
    return 0;
  }
  getRange(a, col, rows = 1, cols = 1) {
    if (typeof a !== 'string') return range(this, a, col, rows, cols);
    const [, c1, r1, c2 = c1, r2 = r1] = a.match(/^([A-Z])(\d+)(?::([A-Z])(\d+))?$/);
    const index = letter => letter.charCodeAt(0) - 64;
    return range(this, +r1, index(c1), r2 - r1 + 1, index(c2) - index(c1) + 1);
  }
  getRangeList(list) {
    const ranges = list.map(a1 => this.getRange(a1));
    return inert({
      clearContent() { ranges.forEach(r => r.clearContent()); return this; },
      setNote(note) { ranges.forEach(r => r.setNote(note)); return this; },
    });
  }
}

function inert(methods) {
  return new Proxy(methods, {get(target, key, proxy) {
    if (key in target) return target[key];
    return () => proxy;
  }});
}

function range(sheet, row, col, rows, cols) {
  const read = grid => Array.from({length: rows}, (_, i) => grid[row - 1 + i].slice(col - 1, col - 1 + cols));
  const fill = (grid, value) => {
    for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) grid[row - 1 + i][col - 1 + j] = value;
  };
  return inert({
    getRow: () => row,
    getColumn: () => col,
    getValue: () => sheet.values[row - 1][col - 1],
    getValues: () => read(sheet.values),
    getNotes: () => read(sheet.notes),
    getFontColors: () => read(sheet.values).map(r => r.map(() => '#000000')),
    getBackgrounds: () => read(sheet.values).map(r => r.map(() => '#ffffff')),
    getNumberFormats: () => read(sheet.values).map(r => r.map(() => 'General')),
    setValues(values) {
      values.forEach((r, i) => r.forEach((v, j) => { sheet.values[row - 1 + i][col - 1 + j] = v; }));
      return this;
    },
    setValue(value) {
      sheet.values[row - 1][col - 1] = value;
      // Sheets parses a date string and applies its own date format, replacing any earlier one.
      if (/^\d+\/\d+\/\d+$/.test(value)) sheet.formats[row - 1][col - 1] = 'M/d/yyyy';
      return this;
    },
    setNumberFormat(format) { fill(sheet.formats, format); return this; },
    setNote(note) {
      // Notes on a merged date header live on its first cell.
      if (cols === COLS && rows === 1) sheet.notes[row - 1][0] = note; else fill(sheet.notes, note);
      return this;
    },
    clearContent() { fill(sheet.values, ''); return this; },
    merge() { sheet.merged.add(row); return this; },
    breakApart() { for (let i = 0; i < rows; i++) sheet.merged.delete(row + i); return this; },
    getMergedRanges: () => [...sheet.merged].filter(r => r >= row && r < row + rows).map(r => ({
      getRow: () => r, getColumn: () => 1, getWidth: () => COLS,
      getNumRows: () => 1, getNumColumns: () => COLS,
    })),
  });
}

function setup() {
  let property = null, uuid = 0;
  const today = new Sheet(1, 120), monthly = new Sheet(2, 60);
  monthly.values[0][1] = 'Customer';
  const c = vm.createContext({
    console: {info() {}, error() {}, warn() {}},
    Logger: {log() {}},
    Utilities: {
      getUuid: () => `op-${++uuid}`,
      formatDate: d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
      DigestAlgorithm: {SHA_256: 'sha256'}, Charset: {UTF_8: 'utf8'},
      computeDigest: (_, text) => [...crypto.createHash('sha256').update(text).digest()].map(b => b > 127 ? b - 256 : b),
    },
    Session: {getScriptTimeZone: () => 'UTC'},
    CacheService: {getScriptCache: () => ({remove() {}})},
    PropertiesService: {getScriptProperties: () => ({
      getProperty: key => key === 'DAILY_OPERATION_CHECKPOINT' ? property : null,
      setProperty: (_, value) => { property = value; },
      deleteProperty: () => { property = null; },
    })},
    SpreadsheetApp: {getActive: () => ({toast() {}}), flush() {}, BorderStyle: {}},
  });
  for (const file of ['error_logger.js', 'monthly_reads.js', 'core_saleslogPro.js', 'daily_diagnostics.js',
    'daily_rollback.js', 'daily_recovery.js', 'month_rollover.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), c);
  }
  // Report output is covered elsewhere. Recovery, checkpoints and sheet writes run for real.
  Object.assign(c, {
    acquireScriptLockWithRetry: () => ({success: true, attempts: 1, lock: {releaseLock() {}}}),
    getSheets: () => ({today, monthly}),
    shouldSkipSundays: () => false,
    getSalespersonMaps: () => ({aliasMap: {}, displayCodeMap: {}}),
    getDynamicLeaderboardRanges: () => ({leaderboard: 'A55:C55', mtd: 'B55', avg: 'C55'}),
    updateLeaderboardFromCounts_: () => [],
    reapplyCF() {},
    invalidateAnalyticsCache() {},
    calculateMonthlyAnalytics: () => ({}),
    writeAnalyticsToMonthly() {},
    _formatDailyMonthlyRows: () => [],
    _flagDailyMonthlyDuplicates: () => [],
  });
  const t = {
    c, today, monthly,
    checkpoint: () => property && JSON.parse(property),
    setCheckpoint: value => { property = JSON.stringify(value); },
    put(...rows) { // 1-based TODAY input positions, starting at sheet row 2
      for (let i = 1; i < 101; i++) today.values[i] = rows[i - 1] ? [...rows[i - 1]] : Array(COLS).fill('');
    },
    customers: () => today.values.slice(1, 101).map(r => r[1]).filter(Boolean),
    run(date) { c.formatDateOffset = () => date; c.processDaily({suppressAlert: true}); },
    /** A hard kill once the named phase is saved: the rest of the run and its rollback never execute. */
    killAt(date, phase) {
      const original = c.updateCheckpoint, create = c.createOperationCheckpoint, rollback = c._rollbackUnclearedDaily;
      const stop = saved => { if (saved === phase) throw new Error('killed'); };
      c.updateCheckpoint = (next, data) => { const ok = original(next, data); stop(next); return ok; };
      c.createOperationCheckpoint = data => { const ok = create(data); stop('PRE_MONTHLY_WRITE'); return ok; };
      c._rollbackUnclearedDaily = () => '';
      try { assert.throws(() => t.run(date), /killed/); }
      finally { Object.assign(c, {updateCheckpoint: original, createOperationCheckpoint: create, _rollbackUnclearedDaily: rollback}); }
      assert.equal(t.checkpoint().phase, phase);
    },
    /** A hard kill just before the named phase is saved. */
    killBefore(date, phase) {
      const original = c.updateCheckpoint, rollback = c._rollbackUnclearedDaily;
      c.updateCheckpoint = (next, data) => {
        if (next === phase) throw new Error('killed');
        return original(next, data);
      };
      c._rollbackUnclearedDaily = () => '';
      try { assert.throws(() => t.run(date), /killed/); }
      finally { Object.assign(c, {updateCheckpoint: original, _rollbackUnclearedDaily: rollback}); }
    },
    /** MONTHLY as [date, customer] pairs. */
    logged() {
      let date = '';
      return monthly.values.flatMap((r, i) => {
        if (monthly.merged.has(i + 1)) { date = r[0]; return []; }
        return i && r[1] ? [[date, r[1]]] : [];
      });
    },
    log(date, ...customers) { // an already finished day
      t.put(...customers.map(sale)); t.run(date);
      assert.equal(t.checkpoint(), null);
    },
  };
  return t;
}

test('normal run logs once and clears TODAY', () => {
  const t = setup();
  t.log(DAY_1, 'ann', 'bob');
  assert.deepEqual(t.logged(), [[DAY_1, 'ann'], [DAY_1, 'bob']]);
  assert.deepEqual(t.customers(), []);
});

test('new date header keeps its year but displays month and day', () => {
  const t = setup();
  t.log(DAY_1, 'ann');
  const row = [...t.monthly.merged][0];
  assert.equal(t.monthly.values[row - 1][0], DAY_1);
  assert.equal(t.monthly.formats[row - 1][0], 'm/d');
});

test('retry with no saved row identities and no MONTHLY block preserves both sheets', () => {
  const t = setup();
  t.put(sale('waiting'));
  t.killAt(DAY_1, 'PRE_MONTHLY_WRITE');
  const checkpoint = {...t.checkpoint(), sourceRows: []};
  t.setCheckpoint(checkpoint);
  assert.throws(() => t.run(DAY_1), /missing TODAY row identities/);
  assert.deepEqual(t.customers(), ['waiting']);
  assert.deepEqual(t.logged(), []);
  assert.deepEqual(t.checkpoint(), checkpoint);
});

for (const moved of [false, true]) {
  test(`a missing TODAY readback row retains the pending clear (moved: ${moved})`, () => {
    const t = setup();
    t.put(sale('ann'));
    if (moved) {
      t.killAt(DAY_1, 'MONTHLY_WRITTEN');
      t.put(null, sale('ann'));
    }
    const getRange = t.today.getRange.bind(t.today);
    t.today.getRange = (...args) => {
      const range = getRange(...args);
      if (args[0] === 'A2:N101') {
        const read = range.getValues;
        range.getValues = () => t.checkpoint()?.phase === 'TODAY_CLEAR_PENDING' ? [] : read();
      }
      return range;
    };
    assert.throws(() => t.run(DAY_1), /clear verification failed/);
    assert.equal(t.checkpoint().phase, 'TODAY_CLEAR_PENDING');
    t.today.getRange = getRange;
    t.run(DAY_2);
    assert.equal(t.checkpoint(), null);
    assert.deepEqual(t.logged(), [[DAY_1, 'ann']]);
  });
}

for (const phase of ['PRE_MONTHLY_WRITE', 'MONTHLY_WRITE_STARTED']) {
  test(`identical older sale never causes an unlogged sale to be cleared (${phase})`, () => {
    const t = setup();
    t.log('9/5/2026', 'ann');
    t.put(sale('ann'));
    t.killAt(DAY_1, phase);
    t.run(DAY_2);
    t.run(DAY_2);
    assert.deepEqual(t.logged(), [['9/5/2026', 'ann'], [DAY_1, 'ann']]);
    assert.deepEqual(t.customers(), []);
    assert.equal(t.checkpoint(), null);
  });
}

for (const phase of ['PRE_MONTHLY_WRITE', 'MONTHLY_WRITE_STARTED', 'MONTHLY_WRITTEN', 'ANALYTICS_PENDING']) {
  test(`kill at ${phase}, then two later retries, logs each sale once under its date`, () => {
    const t = setup();
    t.put(sale('ann'), sale('bob'));
    t.killAt(DAY_1, phase);
    t.run(DAY_2);
    t.run(DAY_2);
    assert.deepEqual(t.logged(), [[DAY_1, 'ann'], [DAY_1, 'bob']]);
    assert.deepEqual(t.customers(), []);
    assert.equal(t.checkpoint(), null);
  });
}

test('moved unlogged sale keeps its original date', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killAt(DAY_1, 'PRE_MONTHLY_WRITE');
  t.put(null, null, sale('ann'));
  t.run(DAY_2);
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann']]);
  assert.deepEqual(t.customers(), []);
});

test('moved unlogged sale is not mistaken for an identical older sale', () => {
  const t = setup();
  t.log('9/5/2026', 'ann');
  t.put(sale('ann'));
  t.killAt(DAY_1, 'MONTHLY_WRITE_STARTED');
  t.put(null, sale('ann'));
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [['9/5/2026', 'ann'], [DAY_1, 'ann']]);
});

test('moved original mixed with a new sale on a later date stops for review', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killAt(DAY_1, 'PRE_MONTHLY_WRITE');
  t.put(sale('new'), sale('ann'));
  assert.throws(() => t.run(DAY_2), /date cannot be determined/);
  assert.deepEqual(t.customers(), ['new', 'ann']);
  assert.deepEqual(t.logged(), []);
  assert(t.checkpoint());
});

test('an extra copy of a moved original on a later date stops for review', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killAt(DAY_1, 'PRE_MONTHLY_WRITE');
  t.put(null, sale('ann'), sale('ann'));
  assert.throws(() => t.run(DAY_2), /date cannot be determined/);
  assert.deepEqual(t.customers(), ['ann', 'ann']);
});

test('rows matching an interrupted clear stop for review and resolve once removed', () => {
  // Uncleared, partially cleared with a newer entry, and moved rows all look alike to the script.
  for (const rows of [[sale('ann'), sale('bob')], [sale('new'), sale('bob')], [null, null, sale('ann')]]) {
    const t = setup();
    t.put(sale('ann'), sale('bob'));
    t.killAt(DAY_1, 'TODAY_CLEAR_PENDING');
    t.put(...rows);
    const before = t.customers();
    for (let i = 0; i < 2; i++) assert.throws(() => t.run(DAY_2), /no entries were cleared/i);
    assert.deepEqual(t.customers(), before);
    assert.deepEqual(t.logged(), [[DAY_1, 'ann'], [DAY_1, 'bob']]);
    assert.equal(t.checkpoint().phase, 'TODAY_CLEAR_PENDING');
    const kept = rows.filter(row => row && row[1] === 'new');
    t.put(...kept);
    t.run(DAY_2);
    assert.deepEqual(t.logged(), [[DAY_1, 'ann'], [DAY_1, 'bob'], ...kept.map(() => [DAY_2, 'new'])]);
    assert.equal(t.checkpoint(), null);
  }
});

test('a newer identical sale in the same cleared cell survives every retry', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killBefore(DAY_1, 'ANALYTICS_PENDING');
  assert.deepEqual(t.customers(), []);
  t.put(sale('ann'));
  for (let i = 0; i < 2; i++) assert.throws(() => t.run(DAY_2), /no entries were cleared/i);
  assert.deepEqual(t.customers(), ['ann']);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann']]);
});

test('a cleared TODAY finishes automatically when only newer sales remain', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killBefore(DAY_1, 'ANALYTICS_PENDING');
  t.put(sale('new'));
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann'], [DAY_2, 'new']]);
});

test('verified copy clears only the saved row, not an additional identical entry', () => {
  const t = setup();
  t.log('9/5/2026', 'ann');
  t.put(sale('ann'));
  t.killAt(DAY_1, 'MONTHLY_WRITTEN');
  t.put(sale('ann'), sale('ann'));
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [['9/5/2026', 'ann'], [DAY_1, 'ann'], [DAY_2, 'ann']]);
});

test('verified copy clears an original that moved before clearing began', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killAt(DAY_1, 'MONTHLY_WRITTEN');
  t.put(null, sale('ann'));
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann']]);
  assert.deepEqual(t.customers(), []);
});

test('an entry typed after a verified clear is never cleared by recovery', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killAt(DAY_1, 'ANALYTICS_PENDING');
  t.put(null, sale('ann'));
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann'], [DAY_2, 'ann']]);
});

test('same-date copy without its marker stops for review on every retry', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killAt(DAY_1, 'MONTHLY_WRITTEN');
  t.monthly.notes.forEach(r => r.fill(''));
  for (let i = 0; i < 2; i++) assert.throws(() => t.run(DAY_2), /no entries were cleared/i);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann']]);
  assert.deepEqual(t.customers(), ['ann']);
  assert.equal(t.checkpoint().phase, 'MONTHLY_WRITTEN');
});

test('copy whose date cannot be read stops for review', () => {
  for (const damage of [t => { t.monthly.values[1][0] = 'unknown'; }, t => t.monthly.merged.clear()]) {
    const t = setup();
    t.put(sale('ann'));
    t.killAt(DAY_1, 'MONTHLY_WRITTEN');
    t.monthly.notes.forEach(r => r.fill(''));
    damage(t);
    assert.throws(() => t.run(DAY_2), /no entries were cleared/i);
    assert.deepEqual(t.customers(), ['ann']);
  }
});

test('marked copy edited on MONTHLY is never appended again', () => {
  const t = setup();
  t.put(sale('ann'), sale('bob'));
  t.killAt(DAY_1, 'MONTHLY_WRITTEN');
  t.monthly.values[2][1] = 'ann corrected';
  t.monthly.values[3][1] = 'bob corrected';
  for (let i = 0; i < 2; i++) assert.throws(() => t.run(DAY_2), /no entries were cleared/i);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann corrected'], [DAY_1, 'bob corrected']]);
  assert.deepEqual(t.customers(), ['ann', 'bob']);
  // Removing the already logged rows from TODAY resolves it.
  t.put();
  t.run(DAY_2);
  assert.equal(t.checkpoint(), null);
  assert.equal(t.logged().length, 2);
});

test('incomplete marked tail block is rebuilt once', () => {
  const t = setup();
  t.put(sale('ann'), sale('bob'));
  t.killAt(DAY_1, 'MONTHLY_WRITTEN');
  t.monthly.values[3] = Array(COLS).fill('');
  t.setCheckpoint({...t.checkpoint(), phase: 'MONTHLY_WRITE_STARTED'});
  t.run(DAY_2);
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann'], [DAY_1, 'bob']]);
});

test('header written without rows restarts under the saved date', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killAt(DAY_1, 'MONTHLY_WRITTEN');
  t.monthly.values[2] = Array(COLS).fill('');
  t.run(DAY_2);
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann']]);
  assert.deepEqual([...t.monthly.merged], [2], 'one header for the day');
  assert.equal(t.monthly.notes.flat().filter(Boolean).length, 1);
});

for (const phase of ['MONTHLY_WRITE_STARTED', 'MONTHLY_WRITTEN']) {
  for (const damage of ['unmerged', 'unmerged without marker', 'other date', 'extra cell']) {
    test(`damaged marked header never causes a duplicate (${damage}, ${phase})`, () => {
      const t = setup();
      t.log('9/5/2026', 'zed');
      t.put(sale('ann'));
      t.killAt(DAY_1, 'MONTHLY_WRITTEN');
      t.setCheckpoint({...t.checkpoint(), phase});
      if (damage.startsWith('unmerged')) t.monthly.merged.delete(4);
      if (damage.endsWith('marker')) t.monthly.notes[3].fill('');
      if (damage === 'other date') t.monthly.values[3][0] = '9/7/2023';
      if (damage === 'extra cell') t.monthly.values[5][0] = 'hand-typed';
      const before = JSON.stringify([t.monthly.values, t.monthly.notes]);
      for (let i = 0; i < 2; i++) assert.throws(() => t.run(DAY_2), /no entries were cleared|refusing to append/i);
      assert.equal(JSON.stringify([t.monthly.values, t.monthly.notes]), before);
      assert.deepEqual(t.customers(), ['ann']);
    });
  }
}

test('same month and day in another year is a different sale', () => {
  const t = setup();
  t.log('9/7/2025', 'ann');
  t.put(sale('ann'));
  t.killAt(DAY_1, 'MONTHLY_WRITE_STARTED');
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [['9/7/2025', 'ann'], [DAY_1, 'ann']]);
});

test('yearless dates are written to MONTHLY with the saved year', () => {
  const t = setup();
  t.put(sale('ann'));
  t.run('12/31');
  const [[date]] = t.logged();
  assert.match(date, /^12\/31\/\d{4}$/);
  assert.deepEqual(t.customers(), []);
});

test('finishing an earlier day reports newer rows and the next run logs them', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killAt(DAY_1, 'PRE_MONTHLY_WRITE');
  t.put(sale('ann'), sale('new'));
  let shown;
  t.c._showDailyResult = (title, message) => { shown = title + message; };
  t.c.formatDateOffset = () => DAY_2;
  t.c.processDaily();
  assert.match(shown, /1 other TODAY row/);
  assert.deepEqual(t.customers(), ['new']);
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann'], [DAY_2, 'new']]);
});

for (const fn of ['findLastRowInCols', '_formatDailyMonthlyRows', 'reapplyCF']) {
  test(`an ordinary failure on the original day keeps that date (${fn})`, () => {
    const t = setup();
    t.put(sale('ann'));
    const original = t.c[fn];
    let failed = false;
    t.c[fn] = (...args) => {
      if (!failed) { failed = true; throw new Error('Sheets failure'); }
      return original(...args);
    };
    assert.throws(() => t.run(DAY_1), /Sheets failure/);
    t.c[fn] = original;
    assert.deepEqual(t.logged(), []);
    assert.equal(t.checkpoint().phase, 'PRE_MONTHLY_WRITE');
    t.run(DAY_2);
    assert.deepEqual(t.logged(), [[DAY_1, 'ann']]);
    assert.deepEqual(t.customers(), []);
  });
}

test('rows corrected after a same-day failure log once under that day', () => {
  const t = setup();
  t.put(sale('ann'), sale('bob'));
  const original = t.c._formatDailyMonthlyRows;
  t.c._formatDailyMonthlyRows = () => { throw new Error('Sheets failure'); };
  assert.throws(() => t.run(DAY_1), /Sheets failure/);
  t.c._formatDailyMonthlyRows = original;
  t.put(sale('ann fixed'), sale('bob'));
  t.run(DAY_1);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann fixed'], [DAY_1, 'bob']]);
  assert.equal(t.checkpoint(), null);
});

for (const stage of ['before the write', 'after the write']) {
  test(`a retry that fails ${stage} on a later day keeps the original date`, () => {
    const t = setup();
    t.put(sale('ann'));
    t.killAt(DAY_1, 'PRE_MONTHLY_WRITE');
    const fn = stage === 'before the write' ? 'findLastRowInCols' : '_formatDailyMonthlyRows';
    const original = t.c[fn];
    let failed = false;
    t.c[fn] = (...args) => {
      if (!failed) { failed = true; throw new Error('Sheets failure'); }
      return original(...args);
    };
    assert.throws(() => t.run(DAY_2), /Sheets failure/);
    t.c[fn] = original;
    assert.deepEqual(t.logged(), []);
    t.run(DAY_2);
    assert.deepEqual(t.logged(), [[DAY_1, 'ann']]);
    assert.deepEqual(t.customers(), []);
  });
}

test('report failure after a recovery clear resumes without relogging', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killAt(DAY_1, 'MONTHLY_WRITTEN');
  t.put(sale('ann'), sale('new'));
  const original = t.c.reapplyCF;
  t.c.reapplyCF = () => { throw new Error('report failure'); };
  assert.throws(() => t.run(DAY_2), /report failure/);
  t.c.reapplyCF = original;
  assert.deepEqual(t.customers(), ['new']);
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann'], [DAY_2, 'new']]);
});

test('previous-version checkpoint is adopted and finished once', () => {
  const t = setup();
  t.put(sale('ann'));
  t.killAt(DAY_1, 'MONTHLY_WRITTEN');
  t.monthly.notes.forEach(r => r.fill(''));
  t.setCheckpoint({timestamp: new Date().toISOString(), dateProcessed: DAY_1, rowCount: 1, phase: 'MONTHLY_WRITTEN',
    dataHash: t.c.generateLegacyDataHash_([sale('ann')]), monthlyInsertRow: 3, rowsInserted: 1});
  t.run(DAY_2);
  t.run(DAY_2);
  assert.deepEqual(t.logged(), [[DAY_1, 'ann']]);
  assert.deepEqual(t.customers(), []);
});

test('December date stored with the new year still matches its marked block', () => {
  const t = setup();
  const header = vm.runInContext('new Date(2027, 11, 31)', t.c);
  const checkpoint = {dateProcessed: '12/31', dateIso: '2026-12-31'};
  assert.equal(t.c.dailyCheckpointDateMatches_(header, checkpoint), true);
  assert.equal(t.c.dailyCheckpointDateMatches_(vm.runInContext('new Date(2027, 11, 30)', t.c), checkpoint), false);
  assert.equal(t.c.dailyCheckpointDateMatches_('', checkpoint), false);
  assert.equal(t.c.dailyCheckpointDateMatches_('12/31/2028', checkpoint), false);
  assert.equal(t.c.dailyCheckpointDateMatches_('9/7/2023', {dateProcessed: '9/7', dateIso: '2026-09-07'}), false);
});
