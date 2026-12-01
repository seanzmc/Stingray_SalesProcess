# CLAUDE.md

Sales Log Pro is a V8 Google Apps Script project bound to a dealership sales workbook. Edit runtime code and the Apps Script manifest in `saleslog_files/`. The repository’s [AGENTS.md](AGENTS.md) defines the coding rules.

## Local development and verification

- Run `node --test saleslog_files/tests/*.test.cjs` from the repository root. To check one workflow, pass its test file to `node --test`. The suite uses Node’s built-in test runner and in-memory Sheets fixtures. It needs no dependency installation or build step.
- Run `clasp status` to see which files would sync. The manifest and runtime JavaScript are tracked by clasp. The Node tests and fixtures stay local.
- The root `.clasp.json` points to the live bound project. Use `clasp open-script` to open its editor. Inspect remote changes before pulling over local work. Use `clasp push` there only for an authorized production update.
- For changes to workbook behavior, test the affected menu commands with synthetic sales in a disposable bound workbook. Use that workbook’s own script target. Check report cells, formatting, and saved checkpoints after an interrupted operation. The [remediation plan](docs/REMEDIATION_PLAN.md) records the checks already run.

## Workbook commands

`onOpen()` in `core_saleslogPro.js` builds **SalesLog Tools → Sales Tools**.

| Menu command | Handler | Workbook effect |
| --- | --- | --- |
| Log Yesterday’s Sales | `processDaily` | Logs active TODAY rows to MONTHLY, updates sales reports, and clears verified source rows. The daily time-driven trigger uses the same handler. |
| Recalculate Sales Numbers | `recalcMtdFromMonthly` | Rebuilds leaderboard MTD and monthly analytics from one MONTHLY sales snapshot. |
| Start New Month (Rollover) | `rolloverMonth` | Creates and verifies an archive tab in the bound workbook before clearing MONTHLY and resetting TODAY totals. |
| Refresh Salespeople List | `manualRefreshLeaderboard` | Reloads the roster and aliases, rebuilds MTD from MONTHLY, and refreshes three-month averages from archived leaderboards. |

## Runtime files

- `core_saleslogPro.js` owns menu setup, daily orchestration, sheet validation, credit allocation, leaderboard updates, and conditional formatting. `getSheets()` checks for TODAY, MONTHLY, and SALESPEOPLE. The TODAY stock rules also reference DEPOSITS.
- `monthly_reads.js` reads and validates A:N sales snapshots. `sales_analytics.js` calculates the report and writes it to MONTHLY!S:X.
- `daily_recovery.js` reconciles saved progress against visible sales. `daily_rollback.js` handles an interrupted write before TODAY was cleared. `daily_formatting.js`, `daily_duplicates.js`, and `daily_diagnostics.js` handle formatting, duplicate flags, and run diagnostics respectively.
- `month_rollover.js` owns archive creation, verification, reset, and retry. `utilities_locks.js` acquires the script lock with bounded retries. `error_logger.js` provides `logError` and `logWarning`.

## Working with shared state

- Use `withScriptLock()` around shared writes. Read sheet data in batches, compute in memory, and write the results in batches. Keep TODAY input within `A2:N101` and size leaderboard ranges from the roster.
- Daily processing saves progress in the script property `DAILY_OPERATION_CHECKPOINT`. Rollover uses `MONTH_ROLLOVER_CHECKPOINT`. Preserve legacy checkpoint readers and verify retries against the sheet before clearing sales.
- The five-minute script cache holds salesperson alias and display maps under `v1:SALESPEOPLE:maps`. Roster refresh invalidates it. Analytics uses a caller-supplied snapshot or reads current MONTHLY rows. Recovery takes fresh reads when it needs to verify a write or clear.
- Log errors and warnings with the operation name. Keep employee names, aliases, customer data, and credentials out of diagnostic messages. Daily runs record their stage and elapsed time.
- The [manifest](saleslog_files/appsscript.json) requests `spreadsheets.currentonly` and `script.container.ui`. Use the bound workbook for sales, reporting, and archive creation. Historical audits in `audit_md_docs/` describe earlier versions.
