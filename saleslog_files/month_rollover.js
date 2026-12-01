/**
 * Resumable month rollover. Progress is saved in Script Properties:
 *   ARCHIVING       MONTHLY is untouched; an unfinished copy may exist
 *   ARCHIVED        the copy is verified; MONTHLY may be partly cleared
 *   MONTHLY_CLEARED only the TODAY totals remain to be reset
 * Finishing deletes the saved progress.
 */
const ROLLOVER_CHECKPOINT_KEY = 'MONTH_ROLLOVER_CHECKPOINT';
const ROLLOVER_VERSION = 1;
const ROLLOVER_PHASES = ['ARCHIVING', 'ARCHIVED', 'MONTHLY_CLEARED'];

function _getRolloverCheckpoint() {
  const saved = PropertiesService.getScriptProperties().getProperty(ROLLOVER_CHECKPOINT_KEY);
  if (!saved) return null;
  let checkpoint;
  try {
    checkpoint = JSON.parse(saved);
  } catch (error) {
    logError('_getRolloverCheckpoint', error);
    throw new Error('Unable to read the saved month rollover safely. Ask for help before running again.');
  }
  if (checkpoint.version !== ROLLOVER_VERSION || !ROLLOVER_PHASES.includes(checkpoint.phase)) {
    throw new Error('The saved month rollover has an unsupported format. Ask for help before running again.');
  }
  return checkpoint;
}

function _saveRolloverCheckpoint(checkpoint) {
  PropertiesService.getScriptProperties().setProperty(ROLLOVER_CHECKPOINT_KEY, JSON.stringify(checkpoint));
  return checkpoint;
}

function _clearRolloverCheckpoint() {
  PropertiesService.getScriptProperties().deleteProperty(ROLLOVER_CHECKPOINT_KEY);
}

/** Daily processing, recalculation, and refresh would change data a pending rollover still needs. */
function _assertNoPendingRollover() {
  const pending = _getRolloverCheckpoint();
  if (pending) throw new Error(
    `Month rollover "${pending.archiveName}" is unfinished. Run "${SALES_MENU_LABELS.rollover}" first. No sales were changed.`
  );
}

/** The month before the current one, matching the archive names averages are read from. */
function _getRolloverTarget() {
  const now = new Date();
  const first = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const month = first.getMonth() + 1;
  const year = first.getFullYear();
  return {
    month: `${year}-${String(month).padStart(2, '0')}`,
    archiveName: `${month}/${String(year % 100).padStart(2, '0')}`,
  };
}

function _findRolloverArchive(checkpoint) {
  return SS.getSheets().find(sheet => checkpoint.archiveSheetId === undefined
    ? sheet.getName() === checkpoint.tempName
    : sheet.getSheetId() === checkpoint.archiveSheetId) || null;
}

/** An unstarted daily run dated after the closing month can wait and log into the new month. */
function _dailyRunBelongsAfterRollover(daily, targetMonth, monthlySheet) {
  return daily.phase === 'PRE_MONTHLY_WRITE' &&
    String(daily.dateIso || '').slice(0, 7) > targetMonth &&
    !findMonthlyCheckpointMarkerRows_(monthlySheet, daily).length;
}

function _hashRolloverSales(values) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256,
    JSON.stringify(values.map(row => row.map(normalizeDailyHashValue_))), Utilities.Charset.UTF_8)
    .map(byte => ((byte + 256) % 256).toString(16).padStart(2, '0')).join('');
}

/** Sales, notes and merged date headers: everything daily reports and recovery rely on. */
function _readRolloverContent(sheet) {
  const values = _readMonthlySalesSnapshot(sheet).values;
  const range = values.length ? sheet.getRange(1, 1, values.length, 14) : null;
  return JSON.stringify({
    values: values.map(row => row.map(normalizeDailyHashValue_)),
    notes: range ? range.getNotes() : [],
    merges: range ? range.getMergedRanges()
      .map(merge => [merge.getRow(), merge.getColumn(), merge.getNumRows(), merge.getNumColumns()].join(','))
      .sort() : [],
  });
}

function _confirmRollover(ui, pending, target) {
  if (!pending) {
    return ui.alert('Confirm Month Rollover',
      `This will close ${target.month} and:\n` +
        `1. Archive the current "MONTHLY" sheet as "${target.archiveName}".\n` +
        '2. Copy the final leaderboard to the archive.\n' +
        '3. Clear the "MONTHLY" sheet for the new month.\n' +
        '4. Clear MTD sales (Column Q) on the "TODAY" sheet.\n' +
        '5. Recalculate 3-Month Rolling Averages (Column R) on "TODAY".\n\n' +
        'Are you sure you want to proceed?',
      ui.ButtonSet.YES_NO) === ui.Button.YES ? 'run' : 'stop';
  }
  if (pending.phase !== 'ARCHIVING') {
    return ui.alert('Finish Month Rollover',
      `The rollover for ${pending.month} was interrupted after its archive was verified. Finish it now?`,
      ui.ButtonSet.YES_NO) === ui.Button.YES ? 'run' : 'stop';
  }
  const answer = ui.alert('Finish Month Rollover',
    `The rollover for ${pending.month} was interrupted before its archive was finished. "MONTHLY" was not cleared.\n\n` +
      'Yes: finish it now.\nNo: cancel this rollover and keep using "MONTHLY".\nCancel: decide later.',
    ui.ButtonSet.YES_NO_CANCEL);
  if (answer === ui.Button.YES) return 'run';
  return answer === ui.Button.NO ? 'abandon' : 'stop';
}

/** Sales that would be counted in a different month than their date. */
function _getRolloverWarnings(sheets, target) {
  const warnings = [];
  const waiting = sheets.today.getRange(RANGES.dailyData).getValues().filter(rowHasSalesActivity_).length;
  if (waiting) warnings.push(
    `TODAY still has ${waiting} unlogged row(s). They stay on TODAY and will be logged in the new month. ` +
    `To count them in ${target.month}, choose No and log them first.`
  );
  const otherDates = collectMonthlyRowsWithDates_(sheets.monthly)
    .map(entry => normalizeDealDateIso_(entry.dateDisplay))
    // Older yearless headers can hold the wrong year, so compare the month alone.
    .filter(iso => iso && iso.slice(5, 7) !== target.month.slice(5, 7));
  if (otherDates.length) warnings.push(
    `MONTHLY contains sales dated ${Array.from(new Set(otherDates)).join(', ')}. ` +
    `They will be archived with ${target.month}.`
  );
  return warnings;
}

/** Creates or reuses this rollover's own copy. MONTHLY is only read. */
function _archiveRolloverMonth(sheets, checkpoint) {
  let archive = _findRolloverArchive(checkpoint);
  if (!archive) {
    const activeSheet = SS.getActiveSheet();
    // One call creates and names the copy, so a retry can always recognize it.
    archive = SS.insertSheet(checkpoint.tempName, SS.getSheets().length, {template: sheets.monthly});
    SS.setActiveSheet(activeSheet);
    SpreadsheetApp.flush();
  }

  try {
    // Refresh the report on the copy, so a cancelled rollover leaves MONTHLY as it was.
    const analytics = calculateMonthlyAnalytics();
    if (analytics) writeAnalyticsToMonthly(analytics, archive);
  } catch (error) {
    // An outdated report must not block month close.
    logWarning('rolloverMonth', 'Archive analytics refresh failed', {error: error.toString()});
  }

  const leaderboardA1 = RANGES.leaderboard;
  const leaderboard = sheets.today.getRange(leaderboardA1);
  const leaderboardValues = leaderboard.getValues();
  const archivedLeaderboard = archive.getRange(leaderboardA1);
  archivedLeaderboard
    .setValues(leaderboardValues)
    .setBackgrounds(leaderboard.getBackgrounds())
    .setFontWeights(leaderboard.getFontWeights())
    .setFontSizes(leaderboard.getFontSizes())
    .setFontFamilies(leaderboard.getFontFamilies())
    .setFontColorObjects(_fixedFontColors(leaderboard.getFontColorObjects()));
  archive.setTabColor(null);
  archive.autoResizeColumns(16, 3);
  SpreadsheetApp.flush();

  if (_readRolloverContent(archive) !== _readRolloverContent(sheets.monthly)) {
    throw new Error(
      `The copy "${archive.getName()}" does not match MONTHLY. MONTHLY was not cleared. ` +
      'Delete that copy and run again to make a new one, or run again and choose No to cancel the rollover.'
    );
  }
  if (JSON.stringify(archivedLeaderboard.getValues()) !== JSON.stringify(leaderboardValues)) {
    throw new Error('The archived leaderboard does not match TODAY. MONTHLY was not cleared. Run again to retry.');
  }
  return _saveRolloverCheckpoint({
    ...checkpoint,
    phase: 'ARCHIVED',
    archiveSheetId: archive.getSheetId(),
    salesHash: _hashRolloverSales(_readMonthlySalesSnapshot(sheets.monthly).values),
  });
}

/** Clears only what the archive holds. Safe to repeat after a partial clear. */
function _clearRolloverMonthly(sheets, checkpoint, archive) {
  const sameName = SS.getSheetByName(checkpoint.archiveName);
  if (sameName && sameName.getSheetId() !== checkpoint.archiveSheetId) {
    throw new Error(
      `Another sheet is already named "${checkpoint.archiveName}". ` +
      'MONTHLY was not cleared by this run. Rename that sheet and run again.'
    );
  }
  if (!sameName) archive.setName(checkpoint.archiveName);
  SpreadsheetApp.flush();

  const archived = _readMonthlySalesSnapshot(archive).values;
  const current = _readMonthlySalesSnapshot(sheets.monthly).values;
  const isBlank = value => value === '' || value === null || value === undefined;
  const unsafeRows = current.reduce((rows, row, index) => {
    const kept = archived[index] || [];
    const safe = index === 0 || row.every((value, column) =>
      isBlank(value) || normalizeDailyHashValue_(value) === normalizeDailyHashValue_(kept[column]));
    return safe ? rows : rows.concat(index + 1);
  }, []);
  if (unsafeRows.length) {
    throw new Error(
      `MONTHLY rows ${unsafeRows.join(', ')} are not in archive "${checkpoint.archiveName}". Nothing was cleared by this run. ` +
      'Move new sales to TODAY, or make the archive match MONTHLY, then run again.'
    );
  }

  // The archive's size covers formats and notes left behind by a partial clear.
  const lastRow = Math.min(
    Math.max(sheets.monthly.getLastRow(), archive.getLastRow()),
    sheets.monthly.getMaxRows()
  );
  if (lastRow > 1) {
    const range = sheets.monthly.getRange(2, 1, lastRow - 1, sheets.monthly.getMaxColumns());
    range.clear();
    range.clearNote();
    range.breakApart();
    sheets.monthly.setRowHeights(2, lastRow - 1, 21);
  }
  sheets.monthly
    .getRange(1, 1, 51, 14)
    .setBorder(null, null, null, null, null, null)
    .setBorder(true, true, true, true, true, true, '#000000', SpreadsheetApp.BorderStyle.SOLID);
  SpreadsheetApp.flush();
  if (_readMonthlySalesSnapshot(sheets.monthly).values.length > 1) {
    throw new Error('MONTHLY could not be verified as cleared. Run again to finish.');
  }
  return _saveRolloverCheckpoint({...checkpoint, phase: 'MONTHLY_CLEARED'});
}

function _resetRolloverToday(sheets) {
  // Sized once; each RANGES lookup would read SALESPEOPLE again.
  const leaderboardRanges = getDynamicLeaderboardRanges();
  const mtd = sheets.today.getRange(leaderboardRanges.mtd);
  mtd.clearContent();
  const names = sheets.today.getRange(leaderboardRanges.leaderboard).getValues().map(row => row[0]);
  const averages = computeThreeMonthAverageMap(names);
  const averageValues = names.map(name => [averages[String(name || '').trim()] || 0]);
  const average = sheets.today.getRange(leaderboardRanges.avg);
  average.setValues(averageValues).setNumberFormat('0.#');
  reapplyCF({throwOnError: true, context: {sheets, leaderboardRanges,
    leaderboardValues: names.map((name, index) => [name, '', averageValues[index][0]])}});
  SpreadsheetApp.flush();
  if (mtd.getValues().some(row => row[0] !== '') ||
      JSON.stringify(average.getValues()) !== JSON.stringify(averageValues)) {
    throw new Error('TODAY totals could not be verified as reset. Run again to finish.');
  }
}

/** Runs under the sales lock and continues from whatever phase was saved. */
function _runRollover(target) {
  const sheets = getSheets();
  let checkpoint = _getRolloverCheckpoint();
  try {
    if (!checkpoint || checkpoint.phase === 'ARCHIVING') {
      const daily = getOperationCheckpoint();
      const targetMonth = checkpoint ? checkpoint.month : target.month;
      if (daily && !_dailyRunBelongsAfterRollover(daily, targetMonth, sheets.monthly)) {
        throw new Error(
          `Rollover stopped: daily recovery is incomplete for checkpoint ${daily.operationId || '(legacy)'} ` +
          `in phase ${daily.phase || 'unknown'}. Review the Process Daily error first.`
        );
      }
    }
    if (!checkpoint) {
      if (SS.getSheetByName(target.archiveName)) {
        throw new Error(`Archive "${target.archiveName}" already exists. Rollover aborted.`);
      }
      checkpoint = _saveRolloverCheckpoint({
        version: ROLLOVER_VERSION,
        phase: 'ARCHIVING',
        month: target.month,
        archiveName: target.archiveName,
        tempName: `Rollover ${target.archiveName} ${Utilities.getUuid()}`,
        sourceSheetId: sheets.monthly.getSheetId(),
        timestamp: new Date().toISOString(),
      });
    }
    if (checkpoint.sourceSheetId !== sheets.monthly.getSheetId()) {
      throw new Error('This rollover belongs to a different MONTHLY sheet. Nothing was cleared.');
    }
    if (checkpoint.phase === 'ARCHIVED' && !_findRolloverArchive(checkpoint) &&
        _hashRolloverSales(_readMonthlySalesSnapshot(sheets.monthly).values) === checkpoint.salesHash) {
      // The archive was deleted before any sales were cleared: copy MONTHLY again.
      const {archiveSheetId, salesHash, ...unfinished} = checkpoint;
      checkpoint = _saveRolloverCheckpoint({...unfinished, phase: 'ARCHIVING'});
    }
    if (checkpoint.phase === 'ARCHIVING') {
      toastInfo('Archiving MONTHLY...', 'Working (1/3)');
      checkpoint = _archiveRolloverMonth(sheets, checkpoint);
    }
    const archive = _findRolloverArchive(checkpoint);
    if (!archive) {
      throw new Error(
        `Archive "${checkpoint.archiveName}" is missing after MONTHLY changed. ` +
        'Restore the sheet from version history, then run again.'
      );
    }
    if (checkpoint.phase === 'ARCHIVED') {
      toastInfo(`Archived as "${checkpoint.archiveName}". Clearing MONTHLY...`, 'Working (2/3)');
      checkpoint = _clearRolloverMonthly(sheets, checkpoint, archive);
    }
    toastInfo('Resetting TODAY totals...', 'Working (3/3)');
    _resetRolloverToday(sheets);
    _clearRolloverCheckpoint();
    return checkpoint.archiveName;
  } catch (error) {
    _discardUnstartedRollover();
    throw error;
  }
}

/** Without a copy, a failed start changed nothing and must not keep daily logging paused. */
function _discardUnstartedRollover() {
  try {
    const checkpoint = _getRolloverCheckpoint();
    if (checkpoint && checkpoint.phase === 'ARCHIVING' && !_findRolloverArchive(checkpoint)) {
      _clearRolloverCheckpoint();
    }
  } catch (error) {
    logError('rolloverMonth.discard', error);
  }
}

function _abandonRollover() {
  const checkpoint = _getRolloverCheckpoint();
  if (!checkpoint) return 'No rollover is pending.';
  if (checkpoint.phase !== 'ARCHIVING') {
    throw new Error('The rollover has moved past archiving and can no longer be cancelled. Run again to finish it.');
  }
  const copy = _findRolloverArchive(checkpoint);
  _clearRolloverCheckpoint();
  return 'Rollover cancelled. MONTHLY was not cleared.' +
    (copy ? ` You can delete the unfinished copy "${copy.getName()}".` : '');
}

function rolloverMonth() {
  try {
    const ui = SpreadsheetApp.getUi();
    const pending = _getRolloverCheckpoint();
    const target = pending || _getRolloverTarget();
    const choice = _confirmRollover(ui, pending, target);
    if (choice === 'abandon') {
      showCustomAlert('Rollover Cancelled', withScriptLock(_abandonRollover, {suppressAlert: true}));
      return;
    }
    if (choice !== 'run') {
      toastInfo(pending ? 'Rollover is still unfinished.' : 'Rollover cancelled.', 'Cancelled');
      return;
    }

    if (!pending || pending.phase === 'ARCHIVING') {
      const sheets = getSheets();
      const daily = getOperationCheckpoint();
      if (!pending && daily && !_dailyRunBelongsAfterRollover(daily, target.month, sheets.monthly)) {
        toastInfo('Finishing the previous daily operation before rollover...', 'Daily Recovery');
        // Owns its own lock. Finishes saved sales only; new TODAY rows are not logged.
        processDaily({suppressAlert: true, recoveryOnly: true});
      }
      const warnings = _getRolloverWarnings(sheets, target);
      if (warnings.length && ui.alert('Review Before Rollover',
        `${warnings.join('\n\n')}\n\nContinue closing ${target.month}?`,
        ui.ButtonSet.YES_NO) !== ui.Button.YES) {
        toastInfo(pending ? 'Rollover is still unfinished.' : 'Rollover cancelled.', 'Cancelled');
        return;
      }
    }

    const archiveName = withScriptLock(() => _runRollover(target), {suppressAlert: true});
    showCustomAlert('Month Rollover Complete!',
      `"${archiveName}" created. "MONTHLY" & MTD reset. Averages updated.`);
  } catch (error) {
    logError('rolloverMonth', error);
    let next = '';
    try {
      const pending = _getRolloverCheckpoint();
      if (pending) next = `\n\nDaily logging is paused. Run "${SALES_MENU_LABELS.rollover}" again to finish.`;
    } catch (readError) {
      logError('rolloverMonth.status', readError);
    }
    alertError('Error during month rollover: ' + error.toString() + next, 'Rollover Failed');
  }
}
