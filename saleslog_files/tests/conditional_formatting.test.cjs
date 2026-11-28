/** Which TODAY conditional-format rules reapplyCF owns and replaces. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const FILL = '#b4ff0c', TEXT = '#ff0000';
const column = letter => letter.charCodeAt(0) - 64;
function range(a1) {
  const [, c1, r1, c2, r2] = a1.match(/^([A-Z])(\d+):([A-Z])(\d+)$/);
  return {getA1Notation: () => a1, getColumn: () => column(c1), getLastColumn: () => column(c2),
    getRow: () => +r1, getLastRow: () => +r2};
}
function rule(formula, ranges, bg = FILL, font = TEXT) {
  return {formula, ranges, getRanges: () => ranges.map(range),
    getBooleanCondition: () => ({getCriteriaType: () => 'custom', getCriteriaValues: () => [formula],
      getBackground: () => bg, getFontColor: () => font})};
}
function builder() {
  const d = {};
  const b = {
    whenFormulaSatisfied(v) { d.formula = v; return b; },
    setBackground(v) { d.bg = v; return b; },
    setFontColor(v) { d.font = v; return b; },
    setRanges(v) { d.ranges = v.map(r => r.getA1Notation()); return b; },
    build: () => rule(d.formula, d.ranges, d.bg, d.font),
  };
  return b;
}
function apply(existing) {
  const today = {
    rules: existing,
    getConditionalFormatRules() { return this.rules; },
    setConditionalFormatRules(rules) { this.rules = rules; },
    getRange: a1 => range(a1),
  };
  const c = vm.createContext({Logger: {log() {}}, console,
    SpreadsheetApp: {getActive: () => ({toast() {}}), BooleanCriteria: {CUSTOM_FORMULA: 'custom'},
      newConditionalFormatRule: builder},
    CacheService: {getScriptCache: () => ({})}});
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'core_saleslogPro.js'), 'utf8'), c);
  Object.assign(c, {memoizedGetSellingDays: () => ({daysElapsed: 8, totalDays: 26}),
    toastInfo() {}, logError: (_, e) => { throw e; }});
  c.reapplyCF({throwOnError: true, context: {sheets: {today},
    leaderboardRanges: {leaderboard: 'P2:R3', mtd: 'Q2:Q3'}, leaderboardValues: [['Ann', 1]]}});
  return today.rules;
}
const stockRules = rules => rules.filter(r => /COUNTIF/.test(r.formula));
const plain = value => JSON.parse(JSON.stringify(value));

test('stock warnings cover the 100 rows logged per run, and repeat runs replace them', () => {
  const once = apply([]);
  const twice = apply(once);
  assert.deepEqual(plain(twice.map(r => [r.formula, r.ranges])), plain(once.map(r => [r.formula, r.ranges])));
  assert.deepEqual(plain(stockRules(once).map(r => [r.formula, r.ranges.join()])), [
    ['=AND($E2<>"",COUNTIF($E$2:$E$101,$E2)>1)', 'B2:G101'],
    ['=AND($L2<>"",COUNTIF($L$2:$L$101,$L2)>1)', 'I2:N101'],
    ['=AND($E2<>"",COUNTIF(INDIRECT("DEPOSITS!G:G"),$E2)>0)', 'B2:G101'],
    ['=AND($L2<>"",COUNTIF(INDIRECT("DEPOSITS!G:G"),$L2)>0)', 'I2:N101'],
  ]);
});

test('older and shifted copies of the stock warnings are replaced', () => {
  const debris = [
    rule('=AND($E2<>"",COUNTIF($E$2:$E$51,$E2)>1)', ['B2:G51']),
    rule('=COUNTIF($L$2:$L$101,$L2)>1', ['I2:N101']),
    rule('=COUNTIF($E$1:$E$100,$E1)>1', ['B1:G100']),
    rule('=AND($E5<>"",COUNTIF($E$5:$E$104,$E5)>1)', ['B5:G104'], '#ffffff', '#000000'),
    rule('=and($L3<>"", countif($L$3:$L$102,$L3)>1)', ['I3:N60', 'I70:N102']),
    rule('=AND($E7<>"",COUNTIF(INDIRECT("DEPOSITS!G:G"),$E7)>0)', ['B7:G106']),
  ];
  assert.equal(stockRules(apply(debris)).length, 4);
});

test('user rules survive, even with the stock-warning colors', () => {
  const mine = [
    rule('=COUNTIF($B$2:$B$20,$B2)>1', ['B2:B20']),
    rule('=COUNTIF($E$2:$E$101,$E2)>1', ['T2:T10']),
    rule('=$C2="X"', ['B2:N51']),
  ];
  const result = apply(mine);
  for (const kept of mine) assert(result.includes(kept), kept.formula);
});
