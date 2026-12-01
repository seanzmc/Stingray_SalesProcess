/** One credit rule for the daily summary, leaderboard, analytics and MONTHLY flags. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {setup} = require('./fixtures/memory_workbook.cjs');

const plain = value => JSON.parse(JSON.stringify(value));
function side(rep, fi = 'A') {
  const row = Array(14).fill('');
  Object.assign(row, {1: `cust-${rep}`, 2: fi, 4: `stock-${rep}`, 6: rep});
  return row;
}
// [salesperson cell, expected credit, flagged]
const CASES = [
  ['ann', {Ann: 1}, false],
  ['ann/bob', {Ann: 0.5, Bob: 0.5}, false],
  ['ANN / bob', {Ann: 0.5, Bob: 0.5}, false],
  ['ann/zed', {Ann: 0.5, HOUSE: 0.5}, true],
  ['', {HOUSE: 1}, true],
  ['ann/bob/cy', {HOUSE: 1}, true],
  ['house', {HOUSE: 1}, false],
  ['ann/House', {Ann: 0.5, HOUSE: 0.5}, false],
  ['zed', {HOUSE: 1}, true],
  ['ann/', {Ann: 0.5, HOUSE: 0.5}, true],
];
const used = (() => { const row = Array(14).fill(''); Object.assign(row, {8: 'u', 9: 'B', 11: 'us', 13: 'bob'}); return row; })();
const pending = side('zed', 'pending');
const ROWS = [...CASES.map(([rep]) => side(rep)), used, pending];
// 10 new and 1 used delivered side; the pending deal earns nothing.
const TOTAL = {Ann: 3.5, Bob: 2, HOUSE: 5.5};

function context() {
  const t = setup();
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'sales_analytics.js'), 'utf8'), t.c);
  return t;
}
const SIDES = [{fiIdx: 2, saleIdx: 6}, {fiIdx: 9, saleIdx: 13}];

test('roster cache ignores old keys, refreshes on demand and logs alias conflicts by row', () => {
  const t = context();
  const cache = vm.runInContext('CACHE', t.c);
  const entries = new Map([['salespersonMaps', JSON.stringify({aliasMap: {}, displayCodeMap: {}})]]);
  const key = 'v1:SALESPEOPLE:maps';
  cache.get = k => entries.get(k);
  cache.put = (k,v,ttl) => { assert.equal(k,key); assert.equal(ttl,300); entries.set(k,v); };
  cache.remove = k => { assert.equal(k,key); entries.delete(k); };
  const logs = [];
  t.c.Logger.log = line => logs.push(line);
  const roster = t.sheet('SALESPEOPLE').values;
  roster[1].splice(0,3,'First Person','sensitive-alias','FP');
  roster[2].splice(0,3,'Second Person','sensitive-alias','SP');
  assert.equal(t.c.getSalespersonMaps().aliasMap['SENSITIVE-ALIAS'],'Second Person');
  assert.equal(logs.length,1);
  assert.match(logs[0], /duplicate alias/i);
  assert.match(logs[0], /row: 3/);
  assert.doesNotMatch(logs[0], /First Person|Second Person|sensitive-alias/i);
  roster[2][1] = 'replacement';
  assert.equal(t.c.getSalespersonMaps().aliasMap['SENSITIVE-ALIAS'],'Second Person');
  assert.equal(logs.length,1);
  t.c.invalidateSalespersonMapCache();
  assert.equal(t.c.getSalespersonMaps().aliasMap['SENSITIVE-ALIAS'],'First Person');
});

test('each delivered side is one unit, split as the rule says', () => {
  const t = context();
  const {aliasMap} = t.c.getSalespersonMaps();
  for (const [rep, credit] of CASES) {
    assert.deepEqual(plain(t.c.tallyCounts([side(rep)], aliasMap, SIDES).counts), credit, rep);
  }
});

test('daily summary, leaderboard and analytics agree on units and credit', () => {
  const t = context();
  const {aliasMap, displayCodeMap} = t.c.getSalespersonMaps();
  const summary = t.c.summarizeRows(ROWS);
  assert.deepEqual([summary.newCount, summary.usedCount], [10, 1]);

  const tally = t.c.tallyCounts(ROWS, aliasMap, SIDES);
  assert.deepEqual(plain(tally.counts), TOTAL);
  assert(tally.unknownInputs.includes('zed'));

  const analytics = t.c.formatAnalyticsForDisplay(
    t.c.processMonthlyDataForAnalytics([['10/30/2026', ...Array(13).fill('')], ...ROWS], aliasMap), displayCodeMap);
  assert.deepEqual(plain(analytics.totals), {delivered: 11, newDelivered: 10, usedDelivered: 1});
  const people = Object.fromEntries(analytics.salespersonMetrics.map(p => [p.fullName, p.totalSales]));
  assert.deepEqual(people, TOTAL);
  const percent = analytics.salespersonMetrics.reduce((sum, p) => sum + p.percentOfTeam, 0);
  assert(Math.abs(percent - 100) < 1e-9, `percentages total ${percent}`);
  assert.equal(analytics.salespersonMetrics.at(-1).fullName, 'HOUSE');
  assert.deepEqual(plain(analytics.salespersonMetrics.map(p => p.rank)), [1, 2, '']);
  assert.deepEqual(plain(t.c.validateAnalyticsData(analytics)), []);
  assert.deepEqual(plain(t.c.buildSalespersonSection(analytics).at(-1)), ['HOUSE', 5.5, 0, 5.5, 50, '']);
});

test('the salesperson cell is flagged exactly when credit went to HOUSE unassigned', () => {
  const t = context();
  const {aliasMap} = t.c.getSalespersonMaps();
  for (const [rep, , flagged] of CASES) {
    const bg = Array(6).fill(null);
    assert.equal(t.c.checkSalespersonError(rep, bg, Array(6).fill(null), aliasMap, '#FFEBEE', '#FFEBEE'), flagged, rep);
    assert.equal(bg[5], flagged ? '#FFEBEE' : null, rep);
  }
});

test('two delivered sides count as one processed row and keep separate salesperson credits', () => {
  const t = context();
  const {aliasMap} = t.c.getSalespersonMaps();
  const both = [...side('ann/bob').slice(0, 7), ...used.slice(7)];
  const result = t.c.processMonthlyDataForAnalytics([both, pending], aliasMap);
  assert.equal(result.deliveredRowsProcessed, 1);
  assert.deepEqual([result.totalNew, result.totalUsed], [1, 1]);
  assert.deepEqual(plain(result.salespersonAccumulator), {
    Ann: {newCount: 0.5, usedCount: 0}, Bob: {newCount: 0.5, usedCount: 1},
  });
});

test('a SALESPEOPLE entry named House receives HOUSE credit and joins the leaderboard', () => {
  const t = context();
  t.sheet('SALESPEOPLE').values[3][0] = 'House';
  t.book.commit();
  const {aliasMap} = t.c.getSalespersonMaps();
  assert.deepEqual(plain(t.c.tallyCounts([side(''), side('house')], aliasMap, SIDES).counts), {House: 2});
  t.enter(2, side(''));
  t.c.formatDateOffset = () => '10/31/2026';
  t.c.processDaily({suppressAlert: true});
  t.c.manualRefreshLeaderboard();
  const board = t.sheet('TODAY').values.slice(1, 4).map(r => r.slice(15, 17));
  assert.deepEqual(board.find(r => r[0] === 'House'), ['House', 1]);
});

test('a daily run reports HOUSE credit and keeps HOUSE off a roster-only leaderboard', () => {
  const t = context();
  ROWS.forEach((row, i) => t.enter(i + 2, row));
  t.c.formatDateOffset = () => '10/31/2026';
  const shown = [];
  t.c._showDailyResult = (title, message) => shown.push(message);
  t.c.processDaily();
  assert.equal(t.daily(), null);
  assert.match(shown[0], /TOTAL DELIVERED UNITS: 11/);
  assert.match(shown[0], /HOUSE: 5.5/);
  assert.match(shown[0], /Unassigned or unrecognized credit goes to HOUSE/);
  // The fixture's MONTHLY already credits Ann 2 and Bob 1.
  const board = t.sheet('TODAY').values.slice(1, 3).map(r => r.slice(15, 17));
  assert.deepEqual(board, [['Ann', 5.5], ['Bob', 3]]);
});

test('House aliases on SALESPEOPLE assign credit to House without a flag', () => {
  const t = context();
  const people = t.sheet('SALESPEOPLE').values;
  people[3].splice(0, 3, 'House', 'dm1, dm2', 'HSE');
  t.book.commit();
  const {aliasMap, displayCodeMap} = t.c.getSalespersonMaps();
  const cases = [
    ['dm1', {House: 1}, false],
    ['ann/dm2', {Ann: 0.5, House: 0.5}, false],
    ['HSE', {House: 1}, false],
    ['dm1/dm2', {House: 1}, false],
    ['ann/zed', {Ann: 0.5, House: 0.5}, true],
    ['', {House: 1}, true],
    ['ann/bob/dm1', {House: 1}, true],
  ];
  for (const [rep, credit, flagged] of cases) {
    assert.deepEqual(plain(t.c.tallyCounts([side(rep)], aliasMap, SIDES).counts), credit, rep);
    const bg = Array(6).fill(null);
    assert.equal(t.c.checkSalespersonError(rep, bg, Array(6).fill(null), aliasMap, '#F00', '#F00'), flagged, rep);
  }
  const analytics = t.c.formatAnalyticsForDisplay(t.c.processMonthlyDataForAnalytics(
    [['10/30/2026', ...Array(13).fill('')], side('dm1'), side('dm2'), side('ann')], aliasMap), displayCodeMap);
  assert.deepEqual(plain(analytics.salespersonMetrics.map(p => [p.displayCode, p.totalSales, p.rank])),
    [['Ann', 1, 1], ['HSE', 2, '']]);
});
