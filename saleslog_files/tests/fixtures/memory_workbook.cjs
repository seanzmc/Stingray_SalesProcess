/** In-memory workbook running the real script; it can be killed at any change. */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const {ColorType, rgb} = require('./colors.cjs');

const WIDTH = 26, ROWS = 120;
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
  revive() { this.dead = false; this.locked = false; this.killAt = 0; this.commit(); }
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
      assert(rows >= 1 && cols >= 1 && row >= 1 && row + rows - 1 <= ROWS && col + cols - 1 <= WIDTH, 'range outside sheet');
      const take = cells => Array.from({length: rows}, (_, i) => cells[row - 1 + i].slice(col - 1, col - 1 + cols));
      const fill = (cells, value) => {
        for (let i = 0; i < rows; i++) for (let j = 0; j < cols; j++) cells[row - 1 + i][col - 1 + j] = value;
      };
      const inside = m => m.row >= row && m.row < row + rows && m.col >= col && m.col < col + cols;
      return inert({
        getRow: () => row,
        getColumn: () => col,
        getValue() { book.read(); return data().values[row - 1][col - 1]; },
        getValues() { book.read(); if (book.reads) book.reads.push(`${data().name}.getValues:${col}`); return clone(take(data().values)); },
        getNotes() { book.read(); return clone(take(data().notes)); },
        getFontColorObjects: () => take(data().values).map(r => r.map(() => rgb('#000000'))),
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
      ColorType,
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
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8'), c);
  }
  Object.assign(c, {
    acquireScriptLockWithRetry() {
      if (book.locked) return {success: false, attempts: 1, totalTime: 0};
      book.locked = true;
      return {success: true, attempts: 1, lock: {releaseLock() { book.locked = false; }}};
    },
    shouldSkipSundays: () => false,
    reapplyCF() {},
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
    kill(number, lossy = false, action = () => t.run()) {
      Object.assign(book, {changes: 0, killAt: number, lossy});
      book.commit();
      action();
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

module.exports = {setup, sale, clone};
