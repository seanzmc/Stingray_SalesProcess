/** Manual recalculation: same results as the step 6 baseline, with fewer sheet reads. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const {setup, sale, clone} = require('./fixtures/memory_workbook.cjs');

function start({merged = true, extra = false} = {}) {
  const t = setup();
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'sales_analytics.js'), 'utf8'), t.c);
  vm.runInContext(require('./fixtures/recalc_before.cjs'), t.c);
  const monthly = t.sheet('MONTHLY');
  if (!merged) monthly.merges = [];
  if (extra) {
    // A side report below the sales in S:X extends getLastRow past A:N.
    monthly.values[30][19] = 'report';
    monthly.values[7].splice(0, 14, 1, ...sale('blank', '').slice(1));
  }
  t.sheet('TODAY').values[1][16] = 99;
  t.book.commit();
  const shown = [];
  Object.assign(t.c, {
    toastInfo() {},
    alertError: message => shown.push(message),
    applyMonthlyRowFormatting: t.c.applyMonthlyRowFormatting,
  });
  return {t, shown};
}
const run = (t, fn) => {
  t.book.reads = [];
  t.c[fn]();
  const reads = t.book.reads;
  t.book.reads = null;
  return reads;
};
const state = t => {
  const s = clone(t.book.state);
  // Only the analytics timestamp may differ.
  s.sheets.forEach(sheet => { if (sheet.name === 'MONTHLY') sheet.values[6][19] = ''; });
  return s;
};

for (const options of [{}, {merged: false}, {extra: true}]) {
  test(`recalculation matches the baseline with fewer reads ${JSON.stringify(options)}`, () => {
    const before = start(options), after = start(options);
    const oldReads = run(before.t, 'baselineRecalcMtdFromMonthly');
    const newReads = run(after.t, 'recalcMtdFromMonthly');
    assert.deepEqual(after.shown, before.shown);
    assert.deepEqual(state(after.t), state(before.t));
    const count = (reads, name) => reads.filter(read => read === name || read.startsWith(`${name}.`)).length;
    // Sales columns A:N are read once. Analytics still reads its own S:X block.
    assert.equal(count(newReads, 'MONTHLY.getValues:1'), 1, newReads.join());
    assert(count(oldReads, 'MONTHLY.getValues:1') > 1, oldReads.join());
    // The test cache never hits; live runs usually skip the alias-map read.
    assert(count(newReads, 'SALESPEOPLE') < count(oldReads, 'SALESPEOPLE'), oldReads.join());
  });
}

test('recalculation of an empty MONTHLY clears MTD as before', () => {
  const before = start(), after = start();
  for (const {t} of [before, after]) {
    for (const row of t.sheet('MONTHLY').values.slice(1)) row.fill('');
    t.sheet('MONTHLY').merges = [];
    t.book.commit();
  }
  run(before.t, 'baselineRecalcMtdFromMonthly');
  run(after.t, 'recalcMtdFromMonthly');
  assert.deepEqual(state(after.t), state(before.t));
});

for (const merged of [false, true]) {
  test(`recalculation clears stale analytics after removing the last sale (merged header: ${merged})`, () => {
    const before = start({merged}), after = start({merged});
    for (const {t} of [before, after]) {
      const monthly = t.sheet('MONTHLY');
      for (const row of monthly.values.slice(1)) row.fill('');
      monthly.merges = merged ? monthly.merges.slice(0, 1) : [];
      if (merged) monthly.values[1][0] = '10/30/2026';
      monthly.values[4][19] = 99; // Old total in T5 keeps the report area populated.
      t.book.commit();
    }
    run(before.t, 'baselineRecalcMtdFromMonthly');
    const reads = run(after.t, 'recalcMtdFromMonthly');
    assert.equal(before.t.sheet('MONTHLY').values[4][19], 0);
    assert.equal(after.t.sheet('MONTHLY').values[4][19], 0);
    assert.deepEqual(after.shown, []);
    assert.deepEqual(state(after.t), state(before.t));
    assert.equal(reads.filter(read => read === 'MONTHLY.getValues:1').length, 1);
  });
}
