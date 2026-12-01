/** A fresh, execution-local A:N read shared by derived sales reports only. */
function _readMonthlySalesSnapshot(sheet) {
  const upperRow = sheet.getLastRow();
  return _snapshotMonthlySales(sheet, upperRow ? sheet.getRange(1, 1, upperRow, 14).getValues() : []);
}

/** Builds the snapshot from A:N values a caller already read. */
function _snapshotMonthlySales(sheet, values) {
  const rows = values.slice();
  // Side reports may extend getLastRow beyond the actual A:N sales data.
  while (rows.length && rows[rows.length - 1].every(
    value => value === '' || value === null || value === undefined
  )) rows.pop();
  return {sheetId: sheet.getSheetId(), values: rows};
}

function _validateMonthlySalesSnapshot(sheet, snapshot) {
  if (!snapshot || snapshot.sheetId !== sheet.getSheetId() ||
      !Array.isArray(snapshot.values) ||
      !snapshot.values.every(row => Array.isArray(row) && row.length === 14)) {
    throw new Error('Invalid MONTHLY sales snapshot or mismatched sheet identity.');
  }
}
