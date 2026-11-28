/** End-to-end month rollover against an in-memory workbook that can be killed at any change. */
const assert = require('node:assert/strict');
const test = require('node:test');
const {setup, sale, clone} = require('./fixtures/memory_workbook.cjs');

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
