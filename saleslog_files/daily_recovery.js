/** Automatic reconciliation of saved progress with the visible sales sheets. */
/** Rebuild reports from visible MONTHLY data before retiring obsolete progress. */
function _rebuildDailyReports(sheets, snapshot) {
  const {aliasMap} = getSalespersonMaps();
  const rows = collectMonthlyRowsWithDates_(sheets.monthly, snapshot).map(entry => entry.row);
  const counts = tallyCounts(rows, aliasMap, [{fiIdx:2,saleIdx:6},{fiIdx:9,saleIdx:13}]).counts;
  // Sized once; each RANGES lookup would read SALESPEOPLE again.
  const leaderboardRanges = getDynamicLeaderboardRanges();
  const leaderboardValues = updateLeaderboardFromCounts_(
    sheets.today.getRange(leaderboardRanges.leaderboard), counts);
  reapplyCF({throwOnError:true, context:{sheets, leaderboardRanges, leaderboardValues}});
  invalidateAnalyticsCache();
  const analytics = calculateMonthlyAnalytics(snapshot);
  if (!analytics) throw new Error('Sales reports could not finish rebuilding. Daily processing will retry recovery on its next run.');
  writeAnalyticsToMonthly(analytics, sheets.monthly);
}

/**
 * Assigns each saved row to at most one identical TODAY row, preferring its
 * original position. Further identical rows are separate entries.
 */
function _findSavedDailyRows(savedRows, today) {
  const hashes = today.map(row => rowHasSalesActivity_(row) ? generateRowHash_(row) : '');
  const owned = new Set();
  const displaced = [];
  savedRows.forEach(source => {
    const index = source.sheetRow - 2;
    if (hashes[index] === source.dataHash) owned.add(index);
    else displaced.push(source.dataHash);
  });
  let moved = 0;
  displaced.forEach(hash => {
    const index = hashes.findIndex((value, i) => value === hash && !owned.has(i));
    if (index >= 0) { owned.add(index); moved++; }
  });
  return {
    rows: Array.from(owned).sort((a, b) => a - b).map(index => index + 2),
    moved,
    unchanged: displaced.length === 0,
    hasOtherRows: hashes.some((hash, index) => hash && !owned.has(index)),
  };
}

/**
 * Pure decision. A saved row may be cleared only when this operation's own
 * verified MONTHLY block exists; a matching row elsewhere proves nothing.
 * @param {Array<{row: Array, dateValue: *}>} monthlyRows Dated MONTHLY sales
 * @param {boolean} hasMarkedData Whether this run's marker covers unverified content
 */
function _planDailyReconciliation(checkpoint, today, monthlyRows, hasBlock, hasMarkedData, nextDate) {
  const saved = _findSavedDailyRows(checkpoint.sourceRows, today);
  const review = reason => ({action:'review', clearRows:[], rows:saved.rows, reason});

  // TODAY was already cleared and verified, so matching rows are newer entries.
  if (['ANALYTICS_PENDING', 'ANALYTICS_FAILED'].includes(checkpoint.phase)) {
    return {action:saved.unchanged ? 'resume' : 'retire', clearRows:[]};
  }

  if (hasBlock) {
    // This phase is saved immediately before clearing. A matching row may be an
    // uncleared original or a newer identical sale, even in the same position.
    if (checkpoint.phase === 'TODAY_CLEAR_PENDING' && saved.rows.length) {
      return review('match sales already logged by an interrupted run that may have cleared them');
    }
    if (saved.unchanged && !saved.hasOtherRows) return {action:'resume', clearRows:[]};
    return {action:'retire', clearRows:saved.rows};
  }

  if (!saved.rows.length) return {action:'retire', clearRows:[]};
  if (hasMarkedData) {
    // The write path removes an incomplete tail block or refuses to append.
    return saved.unchanged && checkpoint.phase === 'MONTHLY_WRITE_STARTED'
      ? {action:'resume', clearRows:[]}
      : review('belong to a MONTHLY copy that was edited or is incomplete');
  }
  // This phase is saved before any MONTHLY write. Later phases need evidence.
  if (checkpoint.phase !== 'PRE_MONTHLY_WRITE') {
    const waiting = new Set(saved.rows.map(row => generateDataHash([today[row - 2]])));
    if (monthlyRows.some(entry => waiting.has(generateDataHash([entry.row])) &&
        (!normalizeDealDateIso_(entry.dateValue) || dailyCheckpointDateMatches_(entry.dateValue, checkpoint)))) {
      return review('may already be on MONTHLY without this run\'s marker');
    }
  }
  if (saved.unchanged) return {action:'restart', clearRows:[]};
  // Do not assign yesterday's date to older original sales mixed with replacements.
  if (normalizeDealDateIso_(checkpoint.dateProcessed) !== normalizeDealDateIso_(nextDate)) {
    return {action:saved.hasOtherRows ? 'conflict' : 'rebase', clearRows:[], rows:saved.rows};
  }
  return {action:'retire', clearRows:[]};
}

/**
 * Reads MONTHLY physically, so a date header still ends the preceding section
 * after it is unmerged, and a marker still identifies the rows beneath it.
 */
function _readDailyRecoveryEvidence(monthlySheet, snapshot, checkpoint, markerRows) {
  const values = snapshot.values;
  const isBlank = value => value === '' || value === null || value === undefined;
  const headers = new Set(markerRows);
  if (values.length) {
    monthlySheet.getRange(1, 1, values.length, 1).getMergedRanges()
      .filter(range => range.getColumn() === 1 && range.getWidth() >= 14)
      .forEach(range => headers.add(range.getRow()));
  }
  const rows = [];
  let dateValue = '';
  values.forEach((row, index) => {
    const isNumber = !(row[0] instanceof Date) && Number.isFinite(Number(row[0]));
    const hasActivity = rowHasSalesActivity_(row);
    if (headers.has(index + 1)) dateValue = row[0];
    else if (!hasActivity && !isBlank(row[0]) && !isNumber) dateValue = row[0];
    if (hasActivity) rows.push({row, dateValue});
  });
  let hasMarkedData = false;
  const emptyTailRows = [];
  markerRows.forEach(markerRow => {
    const header = values[markerRow - 1] || [];
    let next = markerRow + 1;
    while (next <= values.length && !headers.has(next) && values[next - 1].every(isBlank)) next++;
    const hasRows = next <= values.length && !headers.has(next);
    if (hasRows || !header.slice(1).every(isBlank) || !dailyCheckpointDateMatches_(header[0], checkpoint)) {
      hasMarkedData = true;
    } else if (markerRow === values.length) {
      emptyTailRows.push(markerRow);
    }
  });
  return {rows, hasMarkedData, emptyTailRows};
}

/** Runs inside processDaily's sales lock, without prompts or user overrides. */
function _reconcileDailyCheckpoint(sheets, checkpoint) {
  if (!checkpoint || !Array.isArray(checkpoint.sourceRows) || !checkpoint.sourceRows.length) return checkpoint;
  const range = sheets.today.getRange(RANGES.dailyData);
  const today = range.getValues();
  const snapshot = _readMonthlySalesSnapshot(sheets.monthly);
  const block = findMonthlyCheckpointBlock_(sheets.monthly, checkpoint);
  const markers = block ? [] : findMonthlyCheckpointMarkerRows_(sheets.monthly, checkpoint);
  const evidence = _readDailyRecoveryEvidence(sheets.monthly, snapshot, checkpoint, markers);
  const nextDate = formatDateOffset(1);
  const plan = _planDailyReconciliation(checkpoint, today, evidence.rows, !!block, evidence.hasMarkedData, nextDate);
  if (plan.action === 'resume') return checkpoint;
  if (plan.action === 'conflict') throw new Error(
    `TODAY rows ${plan.rows.join(', ')} still contain unlogged sales from ${checkpoint.dateProcessed}, mixed with changed entries. ` +
    'Their sales date cannot be determined safely. Sales were preserved. ' +
    'Move the other entries off TODAY, run to log these under their saved date, then put the others back and run again.'
  );
  if (plan.action === 'review') throw new Error(
    `TODAY rows ${plan.rows.join(', ')} ${plan.reason}. No entries were cleared or logged. ` +
    `Compare them with ${checkpoint.dateProcessed} on MONTHLY. If they are already there, delete them from TODAY and run again. ` +
    'If one is a newer, separate sale, remove it from TODAY, run, then enter it again and run. ' +
    'If they are missing or incomplete on MONTHLY, keep them and ask for help before running again.'
  );
  if (plan.action === 'restart') {
    if (markers.length) {
      sheets.monthly.getRangeList(markers.map(row => `A${row}`)).setNote('');
      evidence.emptyTailRows.forEach(row => sheets.monthly.getRange(row, 1, 1, 14).clearContent().breakApart());
      SpreadsheetApp.flush();
    }
    // No copy exists, and the original source is intact: keep its original date.
    if (!updateCheckpoint('PRE_MONTHLY_WRITE')) throw new Error('Could not resume the original sales transfer.');
    console.info('DAILY_AUTO_RECOVERY: missing MONTHLY copy; restarting original sales with their saved date.');
    return getOperationCheckpoint();
  }
  // Service work can take seconds. Verify both sources again before acting.
  if (JSON.stringify(range.getValues()) !== JSON.stringify(today) ||
      JSON.stringify(_readMonthlySalesSnapshot(sheets.monthly)) !== JSON.stringify(snapshot)) {
    throw new Error('Sales changed during automatic recovery. No entries were cleared; the next daily run will retry.');
  }
  if (plan.action === 'rebase') {
    // Only moved, unlogged originals remain. Save their new positions and old date.
    const rows = plan.rows.map(sheetRow => today[sheetRow - 2]);
    const sourceRows = plan.rows.map((sheetRow, index) => ({sheetRow, dataHash:generateRowHash_(rows[index])}));
    if (!createOperationCheckpoint({dateStr:checkpoint.dateProcessed, dateIso:checkpoint.dateIso,
      rowCount:sourceRows.length, rows, sourceRows,
      monthlySheetId:sheets.monthly.getSheetId()})) throw new Error('Could not resume relocated original sales.');
    return getOperationCheckpoint();
  }
  if (plan.clearRows.length) {
    if (!updateCheckpoint('TODAY_CLEAR_PENDING')) throw new Error('Could not checkpoint the pending TODAY clear.');
    sheets.today.getRangeList(plan.clearRows.map(row => `B${row}:N${row}`)).clearContent();
    SpreadsheetApp.flush();
    const cleared = range.getValues();
    if (plan.clearRows.some(sheetRow => {
      const row = cleared[sheetRow - 2];
      return !row || rowHasSalesActivity_(row);
    })) {
      throw new Error('TODAY clear verification failed during automatic recovery.');
    }
    if (!updateCheckpoint('ANALYTICS_PENDING')) throw new Error('Could not checkpoint the completed TODAY clear.');
  }
  _rebuildDailyReports(sheets, snapshot);
  if (JSON.stringify(_readMonthlySalesSnapshot(sheets.monthly)) !== JSON.stringify(snapshot)) {
    throw new Error('MONTHLY changed during report rebuilding. Daily recovery will retry against the updated sheet.');
  }
  // Keep the prior checkpoint intact until report rebuilding has succeeded.
  if (!clearOperationCheckpoint()) throw new Error('Could not finish automatic daily recovery.');
  console.info(JSON.stringify({event:'DAILY_AUTO_RECOVERY_COMPLETED',
    clearedSavedRows:plan.clearRows.length, date:checkpoint.dateProcessed}));
  return null;
}
