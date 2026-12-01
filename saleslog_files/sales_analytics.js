/**
 * sales_analytics.js
 * Sales Analytics Module for Sales Log Pro
 *
 * Provides comprehensive sales metrics including total sales,
 * new/used breakdowns, and per-salesperson analytics.
 *
 * Integration: Automatically calculates analytics during processDaily()
 * and preserves data during rolloverMonth() operations.
 */

// ============================================================================
// MODULE CONSTANTS
// ============================================================================

const ANALYTICS_START_COL = 19; // Column S (1-indexed)
const ANALYTICS_COL_COUNT = 6; // Columns S through X
const CACHE_KEY_ANALYTICS = 'monthlyAnalytics';
const CACHE_TTL_ANALYTICS = 300; // 5 minutes (consistent with existing patterns)

// ============================================================================
// PUBLIC API FUNCTIONS
// ============================================================================

/**
 * Calculates comprehensive sales analytics for the current month.
 * Reads all data from MONTHLY sheet, processes by salesperson and inventory type,
 * and returns analytics summary object.
 *
 * Uses existing utilities: getSalespersonMaps(), tallyCounts(), findLastRowInCols()
 *
 * @param {Object|null} snapshot Optional fresh A:N snapshot from this execution.
 * @returns {Object|null} Analytics summary object containing:
 *   - totals: {Object} Month-level totals (delivered, newDelivered, usedDelivered)
 *   - teamMetrics: {Object} Team-level metrics (sellingDays, newPerDay, usedPerDay)
 *   - salespersonMetrics: {Array<Object>} Individual salesperson metrics
 *   - timestamp: {string} ISO timestamp of calculation
 *   - dataQuality: {Object} Data quality metrics and unknown salespeople
 *
 * @throws {Error} If MONTHLY sheet is missing or has insufficient columns
 */
function calculateMonthlyAnalytics(snapshot = null) {
  try {
    // Check cache first
    const cached = snapshot ? null : CACHE.get(CACHE_KEY_ANALYTICS);
    if (cached) {
      try {
        const cachedAnalytics = JSON.parse(cached);
        const cacheValidationErrors = validateAnalyticsData(cachedAnalytics);
        if (cacheValidationErrors.length === 0) {
          return cachedAnalytics;
        }
        logWarning('calculateMonthlyAnalytics', 'Invalid analytics cache', {
          errors: cacheValidationErrors,
        });
        CACHE.remove(CACHE_KEY_ANALYTICS);
      } catch (e) {
        logWarning('calculateMonthlyAnalytics', 'Analytics cache parse error', {
          error: e.toString(),
        });
        CACHE.remove(CACHE_KEY_ANALYTICS);
      }
    }

    // Standard sheet validation pattern - ensures all required sheets exist
    const sheets = getSheets();
    const monthlySheet = sheets.monthly;

    // Validate sheet has sufficient columns
    const maxCols = monthlySheet.getMaxColumns();
    const requiredCols = ANALYTICS_START_COL + ANALYTICS_COL_COUNT - 1;
    if (maxCols < requiredCols) {
      const msg =
        `MONTHLY sheet needs at least ${requiredCols} columns (A-X) for analytics. Current: ` +
        maxCols;
      logError('calculateMonthlyAnalytics', msg, { maxCols, required: requiredCols });
      return null;
    }

    // Find last row with data in columns A-N
    if (snapshot) _validateMonthlySalesSnapshot(monthlySheet, snapshot);
    const lastRow = snapshot ? snapshot.values.length : findLastRowInCols(monthlySheet, 1, 14);
    if (lastRow < 2) {
      Logger.log('Analytics: MONTHLY sheet is empty, returning zero counts');
      return createEmptyAnalytics();
    }

    // Get salesperson maps (cached by getSalespersonMaps)
    const { aliasMap, displayCodeMap } = getSalespersonMaps();

    // Batch read all MONTHLY data at once (columns A-N)
    const monthlyData = snapshot ? snapshot.values.slice(1) : monthlySheet
      .getRange(2, 1, lastRow - 1, 14)
      .getValues();

    // Process data to extract metrics
    const processedData = processMonthlyDataForAnalytics(monthlyData, aliasMap);

    // Format for display
    const analyticsData = formatAnalyticsForDisplay(
      processedData,
      displayCodeMap
    );

    // Validate before returning
    const validationErrors = validateAnalyticsData(analyticsData);
    if (validationErrors.length > 0) {
      logError('calculateMonthlyAnalytics', 'Analytics validation failed', {
        errors: validationErrors,
      });
      return null;
    }

    // Cache the result
    CACHE.put(
      CACHE_KEY_ANALYTICS,
      JSON.stringify(analyticsData),
      CACHE_TTL_ANALYTICS
    );

    return analyticsData;
  } catch (e) {
    logError('calculateMonthlyAnalytics', e);
    return null;
  }
}

/**
 * Writes analytics data to MONTHLY sheet in designated columns (S-X).
 * Creates formatted summary section at top of sheet with headers, totals, and team metrics.
 * Writes per-salesperson breakdown below summary section.
 *
 * Summary Section (Rows 1-8):
 *   Columns S-T: Total Delivered, New Delivered, Used Delivered, Last Updated
 *   Columns U-V: Team metrics (Selling Days, New Sold per Day, Used Sold per Day)
 *
 * Salesperson Section (Row 9+):
 *   S: Salesperson Display Code
 *   T: New Sales Count
 *   U: Used Sales Count
 *   V: Total Sales Count
 *   W: Percentage of Team Total
 *   X: Rank
 *
 * @param {Object} analyticsData - Output from calculateMonthlyAnalytics()
 * @param {GoogleAppsScript.Spreadsheet.Sheet} monthlySheet - MONTHLY sheet reference
 * @returns {void}
 *
 * @throws {Error} If sheet has insufficient columns or data is malformed
 */
function writeAnalyticsToMonthly(analyticsData, monthlySheet) {
  if (!analyticsData || !monthlySheet) {
    throw new Error('writeAnalyticsToMonthly: Invalid parameters');
  }

  try {
    const validationErrors = validateAnalyticsData(analyticsData);
    if (validationErrors.length > 0) {
      throw new Error(`Invalid analytics data: ${validationErrors.join('; ')}`);
    }

    // Build and validate all replacement data before touching the sheet.
    const summaryData = buildSummarySection(analyticsData);
    const salespersonData = buildSalespersonSection(analyticsData);
    const previousLastRow = findLastRowInCols(
      monthlySheet,
      ANALYTICS_START_COL,
      ANALYTICS_START_COL + ANALYTICS_COL_COUNT - 1
    );

    // Write summary section
    monthlySheet
      .getRange(1, ANALYTICS_START_COL, summaryData.length, ANALYTICS_COL_COUNT)
      .setValues(summaryData);

    // Write salesperson data starting at row 9
    if (salespersonData.length > 0) {
      monthlySheet
        .getRange(
          9,
          ANALYTICS_START_COL,
          salespersonData.length,
          ANALYTICS_COL_COUNT
        )
        .setValues(salespersonData);

    }

    // Apply formatting only after all values were written successfully.
    formatSummarySection(monthlySheet);
    formatSalespersonSection(monthlySheet, salespersonData.length);

    // Remove only stale rows left below the new analytics output.
    const outputLastRow = summaryData.length + salespersonData.length;
    if (previousLastRow > outputLastRow) {
      monthlySheet
        .getRange(
          outputLastRow + 1,
          ANALYTICS_START_COL,
          previousLastRow - outputLastRow,
          ANALYTICS_COL_COUNT
        )
        .clear();
    }

    SpreadsheetApp.flush();
    Logger.log('Analytics written to MONTHLY sheet columns S-X');
  } catch (e) {
    logError('writeAnalyticsToMonthly', e);
    throw e;
  }
}

/**
 * Reads existing analytics data from MONTHLY sheet columns S-Z.
 * Returns parsed analytics object without performing new calculations.
 * Useful for displaying current state or exporting data.
 *
 * @returns {Object|null} Analytics object or null if no analytics exist
 */


/**
 * Invalidates analytics cache
 * Should be called after processDaily, recalcMtdFromMonthly, or manual data edits
 * @returns {void}
 */
function invalidateAnalyticsCache() {
  try {
    CACHE.remove(CACHE_KEY_ANALYTICS);
  } catch (error) {
    logError('invalidateAnalyticsCache', error, {
      severity: 'MEDIUM',
      operation: 'cache_invalidation',
      cacheKey: CACHE_KEY_ANALYTICS,
      impact:
        'Stale analytics data may be served until cache expires naturally (5 minutes)',
    });
    // Continue execution - cache invalidation failure is non-fatal
  }
}
/**
 * Internal helper that performs analytics refresh without user prompts.
 * Used by recalcMtdFromMonthly().
 *
 * @param {Object} sheets - Sheet references from getSheets()
 * @param {Object} [snapshot] - A:N snapshot the caller already read
 * @returns {Object} Result object with structure:
 *   {
 *     success: boolean,
 *     data: Object|null,  // Analytics data if successful
 *     error: string|null   // Error message if failed
 *   }
 */
function refreshAnalyticsInternal(sheets, snapshot = null) {
  try {
    // Invalidate cache
    invalidateAnalyticsCache();

    // Calculate analytics
    const analytics = calculateMonthlyAnalytics(snapshot);

    if (!analytics) {
      return {
        success: false,
        data: null,
        error: 'Analytics calculation returned no data',
      };
    }

    // Write to sheet
    writeAnalyticsToMonthly(analytics, sheets.monthly);

    return {
      success: true,
      data: analytics,
      error: null,
    };
  } catch (e) {
    Logger.log('refreshAnalyticsInternal error: ' + e);
    return {
      success: false,
      data: null,
      error: e.message || String(e),
    };
  }
}

// ============================================================================
// DATA PROCESSING FUNCTIONS
// ============================================================================

/**
 * Processes raw MONTHLY sheet data to extract analytics metrics.
 * Filters for delivered deals only (single-letter FI flags A-Z).
 * Separates new vs. used inventory based on column positions.
 * Handles split sales (e.g., "John/Jane") with 0.5 credit each.
 * Counts selling days where column A contains exactly 1.
 *
 * @param {Array<Array>} monthlyData - 2D array from MONTHLY sheet (columns A-N)
 * @param {Object} aliasMap - Salesperson alias mapping from getSalespersonMaps()
 *
 * @returns {Object} Processed analytics data:
 *   - totalNew: {number} Total new units delivered
 *   - totalUsed: {number} Total used units delivered
 *   - sellingDays: {number} Distinct dates with a row numbered 1 in column A
 *   - salespersonAccumulator: {Object} Map of fullName -> {newCount, usedCount}
 *   - unknownSalespeople: {Array<string>} Unrecognized salesperson inputs
 */
function processMonthlyDataForAnalytics(monthlyData, aliasMap) {
  const metrics = {
    totalNew: 0,
    totalUsed: 0,
    sellingDays: 0,
    houseName: (aliasMap && aliasMap[HOUSE_CREDIT_NAME]) || HOUSE_CREDIT_NAME,
    salespersonAccumulator: {},
    unknownSalespeople: [],
    totalRowsProcessed: monthlyData.length,
    deliveredRowsProcessed: 0,
  };

  // A day logged in two runs has two blocks under the same date; count it once.
  const sellingDates = new Set();
  let blockDate = '';
  monthlyData.forEach((row, index) => {
    try {
      const first = row[0];
      // Any unnumbered row without sales is a header; a blank one has no known date.
      if (typeof first !== 'number' && !rowHasSalesActivity_(row)) {
        blockDate = normalizeDealDateIso_(first);
      }
      if (first === 1) {
        // An unreadable date still counts its block as a day.
        sellingDates.add(blockDate || `block:${index}`);
        metrics.sellingDays = sellingDates.size;
      }

      // Process New Car Section (columns B-G, array indices 1-6)
      const newFI = String(row[2] || '')
        .trim()
        .toUpperCase(); // Col C (index 2)
      const newSalesperson = String(row[6] || '').trim(); // Col G (index 6)

      // A blank salesperson still delivered a unit; its credit goes to HOUSE.
      if (isValidFIFlag(newFI)) {
        processNewSale(newSalesperson, metrics, aliasMap);
        metrics.deliveredRowsProcessed++;
      }

      // Process Used Car Section (columns I-N, array indices 8-13)
      const usedFI = String(row[9] || '')
        .trim()
        .toUpperCase(); // Col J (index 9)
      const usedSalesperson = String(row[13] || '').trim(); // Col N (index 13)

      if (isValidFIFlag(usedFI)) {
        processUsedSale(usedSalesperson, metrics, aliasMap);
        if (!isValidFIFlag(newFI)) {
          // Only increment if not already counted from new section
          metrics.deliveredRowsProcessed++;
        }
      }
    } catch (e) {
      logWarning('processMonthlyDataForAnalytics', 'Error processing row', {
        row: index + 2,
        error: e.toString(),
      });
    }
  });

  return metrics;
}

/**
 * Processes a single new car sale
 * Handles split sales by dividing credit (0.5 each for "John/Jane")
 * Updates metrics.totalNew and metrics.salespersonAccumulator
 *
 * @param {string} salespersonInput - Raw salesperson input from sheet (may contain "/" for splits)
 * @param {Object} metrics - Metrics accumulator object to update
 * @param {Object} aliasMap - Alias to full name mapping
 * @returns {void}
 */
function processNewSale(salespersonInput, metrics, aliasMap) {
  applySplitSalespersonInput_(
    salespersonInput,
    aliasMap,
    (fullName, increment) => {
      if (!metrics.salespersonAccumulator[fullName]) {
        metrics.salespersonAccumulator[fullName] = {
          newCount: 0,
          usedCount: 0,
        };
      }
      metrics.salespersonAccumulator[fullName].newCount += increment;
      metrics.totalNew += increment;
    },
    (unknown) => {
      if (!metrics.unknownSalespeople.includes(unknown)) {
        metrics.unknownSalespeople.push(unknown);
      }
    }
  );
}

/**
 * Processes a single used car sale
 * Handles split sales by dividing credit (0.5 each for "John/Jane")
 * Updates metrics.totalUsed and metrics.salespersonAccumulator
 *
 * @param {string} salespersonInput - Raw salesperson input from sheet (may contain "/" for splits)
 * @param {Object} metrics - Metrics accumulator object to update
 * @param {Object} aliasMap - Alias to full name mapping
 * @returns {void}
 */
function processUsedSale(salespersonInput, metrics, aliasMap) {
  applySplitSalespersonInput_(
    salespersonInput,
    aliasMap,
    (fullName, increment) => {
      if (!metrics.salespersonAccumulator[fullName]) {
        metrics.salespersonAccumulator[fullName] = {
          newCount: 0,
          usedCount: 0,
        };
      }
      metrics.salespersonAccumulator[fullName].usedCount += increment;
      metrics.totalUsed += increment;
    },
    (unknown) => {
      if (!metrics.unknownSalespeople.includes(unknown)) {
        metrics.unknownSalespeople.push(unknown);
      }
    }
  );
}

// ============================================================================
// FORMATTING FUNCTIONS
// ============================================================================

/**
 * Converts processed analytics into formatted display-ready structure.
 * Sorts salespeople by total sales (descending).
 * Calculates team percentages and team-level metrics.
 * Maps full names to display codes for compact presentation.
 *
 * @param {Object} processedData - Output from processMonthlyDataForAnalytics()
 * @param {Object} displayCodeMap - Display code mapping from getSalespersonMaps()
 *
 * @returns {Object} Formatted analytics ready for writeAnalyticsToMonthly()
 */
function formatAnalyticsForDisplay(processedData, displayCodeMap) {
  const totalDelivered = processedData.totalNew + processedData.totalUsed;
  const sellingDays = processedData.sellingDays || 0;

  // Calculate team-level metrics
  const teamMetrics = {
    sellingDays: sellingDays,
    newPerDay:
      sellingDays > 0
        ? Math.round((processedData.totalNew / sellingDays) * 100) / 100
        : 0,
    usedPerDay:
      sellingDays > 0
        ? Math.round((processedData.totalUsed / sellingDays) * 100) / 100
        : 0,
  };

  // Convert accumulator to array
  const salespersonMetrics = [];
  Object.entries(processedData.salespersonAccumulator).forEach(
    ([fullName, counts]) => {
      const totalSales = counts.newCount + counts.usedCount;

      salespersonMetrics.push({
        fullName: fullName,
        displayCode: displayCodeMap[fullName] || fullName,
        newSales: counts.newCount,
        usedSales: counts.usedCount,
        totalSales: totalSales,
        isHouse: fullName === (processedData.houseName || HOUSE_CREDIT_NAME),
        percentOfTeam:
          totalDelivered > 0 ? (totalSales / totalDelivered) * 100 : 0,
        rank: 0, // Will be set after sorting
      });
    }
  );

  // Sort by total sales descending
  // HOUSE is listed last and is not ranked against salespeople.
  salespersonMetrics.sort(
    (a, b) => a.isHouse - b.isHouse || b.totalSales - a.totalSales
  );

  // Assign ranks
  salespersonMetrics.forEach((person, index) => {
    person.rank = person.isHouse ? '' : index + 1;
  });

  return {
    version: '1.0',
    timestamp: new Date().toISOString(),
    totals: {
      delivered: totalDelivered,
      newDelivered: processedData.totalNew,
      usedDelivered: processedData.totalUsed,
    },
    teamMetrics: teamMetrics,
    salespersonMetrics: salespersonMetrics,
    dataQuality: {
      unknownSalespeople: processedData.unknownSalespeople || [],
      totalRowsProcessed: processedData.totalRowsProcessed || 0,
      deliveredRowsProcessed: processedData.deliveredRowsProcessed || 0,
      errorCount: (processedData.unknownSalespeople || []).length,
    },
  };
}

/**
 * Builds summary section data array for MONTHLY sheet.
 * Creates rows 1-8 with headers, totals, and team metrics.
 *
 * @param {Object} analyticsData - Formatted analytics data
 * @returns {Array<Array>} 2D array for summary section
 */
function buildSummarySection(analyticsData) {
  const now = new Date();
  const dateStr = `${now.getMonth() + 1
    }/${now.getDate()}/${now.getFullYear()} ${now.toLocaleTimeString()}`;

  const sellingDays = analyticsData.teamMetrics.sellingDays;

  return [
    ['MONTHLY ANALYTICS', '', '', '', '', ''], // Row 1 (will merge S1:X1)
    ['Performance', 'MTD', 'Daily Rate', 'Pacing EOM', '', ''], // Row 2
    [
      'New Sales',
      analyticsData.totals.newDelivered,
      '=IF(T6=0, "", T3/T6)',
      '=IF(T6=0, "", U3*V6)',
      '',
      '',
    ], // Row 3
    [
      'Used Sales',
      analyticsData.totals.usedDelivered,
      '=IF(T6=0, "", T4/T6)',
      '=IF(T6=0, "", U4*V6)',
      '',
      '',
    ], // Row 4
    [
      'Total Sales',
      analyticsData.totals.delivered,
      '=IF(T6=0, "", T5/T6)',
      '=IF(T6=0, "", U5*V6)',
      '',
      '',
    ], // Row 5
    [
      'Selling Days Passed',
      sellingDays,
      'Total Selling Days',
      '=NETWORKDAYS.INTL(EOMONTH(A2, -1) + 1, EOMONTH(A2, 0), 11)',
      '',
      '',
    ], // Row 6
    ['Last Updated', dateStr, '', '', '', ''], // Row 7
    ['Salesperson', 'New', 'Used', 'Total', '% of Team', 'Rank'], // Row 8
  ];
}

/**
 * Builds salesperson data array for MONTHLY sheet.
 * Creates rows starting at row 9 with individual metrics.
 * Outputs 6 columns (S-X): Salesperson, New, Used, Total, % of Team, Rank
 *
 * @param {Object} analyticsData - Formatted analytics data
 * @returns {Array<Array>} 2D array for salesperson section
 */
function buildSalespersonSection(analyticsData) {
  return analyticsData.salespersonMetrics.map((person) => [
    person.displayCode, // Column S
    person.newSales, // Column T
    person.usedSales, // Column U
    person.totalSales, // Column V
    Math.round(person.percentOfTeam * 10) / 10, // Column W - Round to 1 decimal
    person.rank, // Column X
  ]);
}

/**
 * Applies formatting to summary section (rows 1-7)
 * Sets fonts, colors, alignments, and merges header cells
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet - MONTHLY sheet
 * @returns {void}
 */
function formatSummarySection(sheet) {
  try {
    // Merge and format header (row 1)
    sheet
      .getRange(1, ANALYTICS_START_COL, 1, ANALYTICS_COL_COUNT)
      .merge()
      .setHorizontalAlignment('center')
      .setFontWeight('bold')
      .setFontSize(12)
      .setBackground('#4A86E8')
      .setFontColor('#FFFFFF')
      .setFontFamily('Calibri');

    // Format column headers (row 2)
    sheet
      .getRange(2, ANALYTICS_START_COL, 1, ANALYTICS_COL_COUNT)
      .setFontWeight('bold')
      .setBackground('#E8F0FE')
      .setHorizontalAlignment('center')
      .setFontFamily('Calibri')
      .setFontSize(10);

    // Format data rows (3-7)
    sheet
      .getRange(3, ANALYTICS_START_COL, 5, ANALYTICS_COL_COUNT)
      .setFontFamily('Calibri')
      .setFontSize(10)
      .setHorizontalAlignment('center')
      .setFontWeight('bold');

    // Number formatting for Daily Rate (U3:U5) - 2 decimals
    sheet
      .getRange(3, ANALYTICS_START_COL + 2, 3, 1) // Column U is Start + 2
      .setNumberFormat('0.00');

    // Number formatting for Pacing EOM (V3:V5) - Whole number
    sheet
      .getRange(3, ANALYTICS_START_COL + 3, 3, 1) // Column V is Start + 3
      .setNumberFormat('0');

    // Border for Row 6 (Selling Days context)
    // S6:V6 (Start, Row 6, 4 columns)
    sheet
      .getRange(6, ANALYTICS_START_COL, 1, 4)
      .setBorder(
        true, null, null, null, null, null, // top, left, bottom, right, vertical, horizontal
        '#6D9EEB', // cornflower blue
        SpreadsheetApp.BorderStyle.SOLID_MEDIUM
      );

    // Format salesperson header row (row 8)
    sheet
      .getRange(8, ANALYTICS_START_COL, 1, ANALYTICS_COL_COUNT)
      .setFontWeight('bold')
      .setBackground('#E8F0FE')
      .setHorizontalAlignment('center')
      .setFontFamily('Calibri')
      .setFontSize(10);
  } catch (e) {
    logWarning('formatSummarySection', 'Error formatting summary section', {
      error: e.toString(),
    });
  }
}

/**
 * Applies formatting to salesperson data section
 * Sets fonts, number formats for counts and percentages
 *
 * @param {GoogleAppsScript.Spreadsheet.Sheet} sheet - MONTHLY sheet
 * @param {number} rowCount - Number of salesperson rows to format
 * @returns {void}
 */
function formatSalespersonSection(sheet, rowCount) {
  try {
    if (rowCount === 0) return;

    const dataRange = sheet.getRange(
      9,
      ANALYTICS_START_COL,
      rowCount,
      ANALYTICS_COL_COUNT
    );

    dataRange
      .setFontFamily('Calibri')
      .setFontSize(10)
      .setHorizontalAlignment('center')
      .setFontWeight('bold');

    // Set number formats
    sheet
      .getRange(9, ANALYTICS_START_COL + 1, rowCount, 3) // Columns T-V (counts)
      .setNumberFormat('0.#');

    sheet
      .getRange(9, ANALYTICS_START_COL + 4, rowCount, 1) // Column W (percentage)
      .setNumberFormat('0.0"%"');
  } catch (e) {
    logWarning(
      'formatSalespersonSection',
      'Error formatting salesperson section',
      { error: e.toString() }
    );
  }
}

// ============================================================================
// VALIDATION FUNCTIONS
// ============================================================================

/**
 * Performs validation checks on analytics data before writing to sheet.
 * Ensures all required fields are present and valid.
 * Checks for data integrity issues (negative counts, missing names, etc.).
 *
 * @param {Object} analyticsData - Analytics data to validate
 *
 * @returns {Array<string>} Array of validation error messages (empty if valid)
 */
function validateAnalyticsData(analyticsData) {
  const errors = [];

  if (!analyticsData) {
    errors.push('Analytics data is null or undefined');
    return errors;
  }

  if (analyticsData.version !== '1.0') {
    errors.push('Invalid analytics version');
  }
  if (
    typeof analyticsData.timestamp !== 'string' ||
    Number.isNaN(Date.parse(analyticsData.timestamp))
  ) {
    errors.push('Invalid analytics timestamp');
  }

  // Validate totals
  if (!analyticsData.totals) {
    errors.push('Missing totals object');
  } else {
    if (!Number.isFinite(analyticsData.totals.delivered)) {
      errors.push('Invalid delivered count');
    }
    if (!Number.isFinite(analyticsData.totals.newDelivered)) {
      errors.push('Invalid newDelivered count');
    }
    if (!Number.isFinite(analyticsData.totals.usedDelivered)) {
      errors.push('Invalid usedDelivered count');
    }

    // Check for negative values
    if (
      analyticsData.totals.delivered < 0 ||
      analyticsData.totals.newDelivered < 0 ||
      analyticsData.totals.usedDelivered < 0
    ) {
      errors.push('Negative count values detected');
    }

    // Check totals match
    const expectedTotal =
      analyticsData.totals.newDelivered + analyticsData.totals.usedDelivered;
    if (Math.abs(analyticsData.totals.delivered - expectedTotal) > 0.01) {
      errors.push("Total delivered doesn't match sum of new and used");
    }
  }

  // Validate team metrics used by the summary builder.
  if (!analyticsData.teamMetrics) {
    errors.push('Missing teamMetrics object');
  } else {
    ['sellingDays', 'newPerDay', 'usedPerDay'].forEach((field) => {
      const value = analyticsData.teamMetrics[field];
      if (!Number.isFinite(value) || value < 0) {
        errors.push(`Invalid teamMetrics.${field}`);
      }
    });
  }

  // Validate salesperson metrics
  if (!Array.isArray(analyticsData.salespersonMetrics)) {
    errors.push('salespersonMetrics is not an array');
  } else {
    analyticsData.salespersonMetrics.forEach((person, index) => {
      if (!person || typeof person !== 'object') {
        errors.push(`Invalid salesperson entry at index ${index}`);
        return;
      }
      if (!person.displayCode) {
        errors.push(`Salesperson at index ${index} missing displayCode`);
      }
      ['newSales', 'usedSales', 'totalSales', 'percentOfTeam', 'rank'].forEach(
        (field) => {
          const value = person[field];
          if (field === 'rank' && person.isHouse && value === '') return;
          if (!Number.isFinite(value) || value < 0) {
            errors.push(
              `Invalid ${field} for ${person.displayCode || index}`
            );
          }
        }
      );
    });
  }

  if (!analyticsData.dataQuality) {
    errors.push('Missing dataQuality object');
  } else {
    if (!Array.isArray(analyticsData.dataQuality.unknownSalespeople)) {
      errors.push('Invalid dataQuality.unknownSalespeople');
    }
    ['totalRowsProcessed', 'deliveredRowsProcessed', 'errorCount'].forEach(
      (field) => {
        const value = analyticsData.dataQuality[field];
        if (!Number.isFinite(value) || value < 0) {
          errors.push(`Invalid dataQuality.${field}`);
        }
      }
    );
  }

  return errors;
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

/**
 * Creates an empty analytics object for when MONTHLY sheet is empty.
 *
 * @returns {Object} Empty analytics object
 */
function createEmptyAnalytics() {
  return {
    version: '1.0',
    timestamp: new Date().toISOString(),
    totals: {
      delivered: 0,
      newDelivered: 0,
      usedDelivered: 0,
    },
    teamMetrics: {
      sellingDays: 0,
      newPerDay: 0,
      usedPerDay: 0,
    },
    salespersonMetrics: [],
    dataQuality: {
      unknownSalespeople: [],
      totalRowsProcessed: 0,
      deliveredRowsProcessed: 0,
      errorCount: 0,
    },
  };
}
