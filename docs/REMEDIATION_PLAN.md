# Sales Log Pro repair checklist

Start with the recovery defects that can lose a sale or prevent yesterday’s work from finishing. Make daily recovery, month rollover, and roster refresh three independently testable changes. Each can be verified and delivered while the reporting and cleanup work is still pending. Rollover comes before refresh because MTD can be rebuilt from MONTHLY, while a deleted archive cannot. In phases 4 and 6, use a separate patch for each change with a different business outcome.

## Baseline

- [x] All four existing Node test files passed at `70bcb73`. Run `node --test saleslog_files/tests/*.test.cjs` from the repository root to repeat the check.
- [x] The source review traced all 61 top-level functions in `core_saleslogPro.js` to a menu or trigger path. The two functions with no in-project callers are `logErrorSimple` and `logInfo` in `error_logger.js`. [Full audit and line references](pro_audit_1.1.md)

## 1. Make daily recovery safe to retry

**Status:** Committed as `aec0222`. Not yet pushed to the live project. All five disposable-workbook checks passed on 2026-11-25: normal run, next-day retry after a failure, moved row, unmerged header, and December date logged in January. An interrupted TODAY clear and a checkpoint from the previous script version are covered by local tests only.

- [x] Add a regression through `processDaily` for an identical sale already logged on an earlier date. Clear TODAY only when the operation marker, date, row count, and saved row hashes prove that this operation wrote the rows. Clear at most one TODAY row per saved row, preferring its original position. Save the clear phase immediately before clearing. After that point a matching TODAY row may be a newer identical sale, so recovery and rollback leave both sheets alone for review. Replace the existing test that accepts an unmarked match from anywhere in MONTHLY.
- [x] When no verified copy exists, decide from the saved phase and dated evidence:
  - Nothing was written yet (`PRE_MONTHLY_WRITE`) and the source is unchanged: restart with the saved date.
  - A write may have begun and a waiting sale matches MONTHLY under the same date, or under a date that cannot be read: keep everything and stop for review.
  - Matches exist only under other dates: they are different sales, so restart.
  - The operation’s marker covers edited or incomplete rows, or its header is damaged: inspect the physical rows before removing the marker. Remove an empty tail header. Never append a second block while the marked rows hold other content.
- [x] Exercise the full moved-row recovery path and remove the undefined `remaining` reference. Keep the saved sales date when an original row moves, and whenever rollback leaves the original sale waiting in TODAY, including a failure on the original day. When a run finishes an earlier day, report any newer TODAY rows it left unlogged.
- [x] Compare full dates, and write new MONTHLY headers with the saved year while still displaying month and day. Earlier versions wrote yearless headers, so accept a saved December date stored under the following year. A match in any other year is a different date.

**Done when** an interrupted run followed by two retries logs the intended sale exactly once under its original date, or stops with both sheets unchanged when the evidence is ambiguous. An older identical sale and newer TODAY edits both survive. Include an interrupted TODAY clear and a checkpoint created by the previous script version. [Daily recovery](../saleslog_files/daily_recovery.js) · [Recovery tests](../saleslog_files/tests/daily_recovery.test.cjs)

## 2. Make month rollover resumable

**Status:** Committed as `7de3c56`. Not yet pushed to the live project. All disposable-workbook checks passed: normal rollover, interrupt and retry in each phase, cancel, unrelated archive name, pending TODAY sale, and daily recovery before month close. The analytics title merge in header row 1 and the leaderboard column resize are intended.

- [x] Record the target month, final archive name, a unique temporary archive name, source sheet ID, and phase in Script Properties before archiving. Use phases `ARCHIVING`, `ARCHIVED`, `MONTHLY_CLEARED`, and done. Create the copy under its temporary name in one call with `insertSheet(name, index, {template})`, so an interruption always leaves a sheet the retry can identify. Save its sheet ID, verify it, then give it the final name. Confirm in the disposable workbook that a templated copy keeps values, merges, notes, formatting, and column widths, and that its date headers read back the same. [Google Apps Script reference](https://developers.google.com/apps-script/reference/spreadsheet/spreadsheet#insertSheet(String,Object))
- [x] Verify the archive and its leaderboard before clearing MONTHLY, then record and verify the TODAY reset. Reuse only an archive proven to belong to that rollover. Clear MONTHLY only when every remaining cell below its header row matches the archive. Until the archive is verified, let the user cancel; if a failed start made no copy, discard it so daily logging is not left paused. Keep the existing abort for an unrelated archive with the same name.
- [x] Have daily processing, recalculation, and refresh stop while a rollover is pending.
- [x] Keep daily recovery in front of month close, using a recovery-only mode of `processDaily`. Today a recovery that retires its checkpoint goes on to log whatever is in TODAY, which can put new-month sales into the old month. An unstarted daily run dated after the closing month waits and logs into the new one.
- [x] Before closing, show the target month and warn when TODAY still has unlogged rows. Those sales would otherwise land in the new month. Also list MONTHLY dates from any other month, since they would be archived with the target month.

**Done when** interruptions during archive creation, after archive verification, and between the MONTHLY clear and TODAY reset all recover to one complete archive and correct new-month totals. An unrelated same-name archive and newer sales survive every case. Recovery before rollover logs no new TODAY rows.

## 3. Protect leaderboard refresh

**Verified on 2026-11-28.** All 97 local tests across seven files and all 11 checks in the private Google workbook passed. Committed locally as `f9fbb8a`. Production rollout is pending.

- [x] Read the roster, rebuild month-to-date sales (MTD) from MONTHLY, and replace the leaderboard under the same script lock as daily processing. With an unmerged MONTHLY date header, refresh rebuilt Ann’s count from 0 to 7 and manual recalculation rebuilt it from 99 to 7.
- [x] Build the replacement first, write the active rows, then clear the unused part of the reserved `TODAY!P2:R201` leaderboard. Adding Cy grew the board to `P2:R4`. Removing Bob cleared `P4:R201` and preserved the pending sale in `A4:N4` on the very same row. All daily entries and MONTHLY sales matched their pre-refresh values. The checks in `O4`, `S4`, and `Q202` also retained their values.
- [x] Use one roster reader for refresh and range sizing. With a blank row between Ann and Cy, both names appeared in `P2:P3`, MTD used `Q2:Q3`, averages used `R2:R3`, and all three leaderboard formatting rules covered `P2:R3`.
- [x] Flush pending Sheets writes before releasing the lock. Local tests verified the release order, release after a flush failure, and propagation of the original processing error when both processing and flushing failed. [Lock and refresh tests](../saleslog_files/tests/leaderboard_refresh.test.cjs) · [Google Lock reference](https://developers.google.com/apps-script/reference/lock/lock)

**Interruption and retry.** At `7de3c56`, interrupting the old refresh after it cleared the board reproduced a count of 0 on retry despite seven sales in MONTHLY. In the disposable workbook, the verified refresh stopped after writing the active rows and before clearing the surplus. Ann’s `TODAY!Q2` stayed at 7 through the interruption and two retries. The pending sale remained in `TODAY!E4`. [Leaderboard and lock code](../saleslog_files/core_saleslogPro.js)

**Overlapping daily run.** A separate Apps Script execution waited 2.54 seconds for the refresh lock, logged that same sale once in `MONTHLY!E12`, and cleared `TODAY!B4:N4`. Ann’s MTD reached 8 and stayed at 8 after another refresh. The exported workbook contained nine distinct stock numbers. The archive count stayed at zero, and the daily and rollover checkpoints were empty after retry and after daily processing.

## 4. Correct dates, formatting, and entry limits

**Verified 2026-11-28.** All six disposable-workbook checks and all 113 local tests passed. Production was inspected read-only.

- [x] Anchor the three-month average to the first day of the month. Test March 31 with February, January, and December totals of 12, 6, and 0. The result must be 6. Include a year boundary.
- [x] Replace only conditional-format rules identifiable by the script’s own E/L formula and data-entry range. Accept shifted row numbers so debris from commit `6bbd568` does not return, and stop using colors as evidence of ownership. Verify that daily formatting updates its stock warnings and preserves an unrelated user rule with the same colors.
- [x] Handle a header-only SALESPEOPLE sheet and a MONTHLY sheet ending at column X.
- [x] Log all 100 TODAY rows (`A2:N101`), up to 100 new and 100 used sales per run, matching the stock-warning range. Save each source row as a compact `row:hash` entry with a 128-bit row hash, so a full sheet needs about 4.3 KB of the 9 KB property limit. Keep reading checkpoints saved in the previous format. Refuse to save a checkpoint over 8,192 characters, before anything is written. Stop before processing when rows below 101 contain sales.
- [x] Count each date once in analytics selling days, so a day logged in two runs is not counted twice.

**Capacity decision.** One run handles the full 100-row TODAY sheet. Splitting the checkpoint across several properties was rejected: Google does not document a multi-property save as all-or-nothing, so an interruption could leave a mixed record. [Google quotas](https://developers.google.com/apps-script/guides/services/quotas)

**Live TODAY before testing.** All four stock and deposit rules matched the script’s formulas. The two new-car rules skipped `B39`. The remaining three rules covered the leaderboard. Row 102 was the last row, and `A102:N102` contained no values, formulas, or notes.

**Averages, warnings, and sheet boundaries.** The March 31, 2027 refresh returned 6. Three additional test salespeople, each with sales in only one archive, confirmed each month contributed once. A daily run replaced the old and shifted stock rules with four warnings on `B2:G101` and `I2:N101`. The user’s same-color `COUNTIF` kept its formula, range, and colors. With only the SALESPEOPLE header, refresh returned zero people and daily logging saved the sale. After deleting Y:Z, recalculation replaced stale analytics with 2 new, 0 used, 2 total, and 1 selling day, and wrote rank 1 in `MONTHLY!X9`.

**Full sheet and recovery.** Process Daily logged 100 new and 100 used sales exactly once and cleared TODAY in **8.391 seconds**. Google recorded 13.003 seconds including test setup and assertions. A second run reached `MONTHLY_WRITTEN` with a 4,228-byte checkpoint before Google terminated the test trigger. Two early retries each waited about 10 seconds for the busy lock. Exports confirmed both sheets stayed intact. Once the lock was available, a next-day retry finished in **5.306 seconds**. Another retry took 1.094 seconds. All 200 sales from the interrupted run appeared once under the original March 9 header in `MONTHLY!A107`. Four blocks across two dates produced two selling days. Local tests also covered the previous checkpoint format, the size guard, and interruptions at all four saved stages.

**Row 102.** With a sale in row 2 and another in row 102, Process Daily identified row 102 and directed the user to rows 2–101. Independent exports matched the complete TODAY and MONTHLY sheets before and after, including cell contents, formatting, merges, rules, and notes. Both checkpoints were empty.

## 5. Align sales totals

**Verified 2026-11-28.** All eight sales-credit cases passed in the private workbook. All 119 local tests passed, including direct HOUSE credit, a standalone unknown code, and a split with a missing second name. Step 5 is ready to commit. [Sales-credit tests](../saleslog_files/tests/sales_credit.test.cjs)

**Decision (2026-11-28):** unassigned credit goes to HOUSE, and the salesperson cell is still flagged with the warning color. No three-way splits: three or more names give the whole unit to HOUSE. A blank salesperson goes to HOUSE. The live SALESPEOPLE sheet has a House entry whose aliases cover desk managers and others without individual credit; those aliases assign credit to House without a flag.

- [x] Count each delivered new or used side as one team unit. One recognized salesperson earns the whole unit, and two names earn half each. A blank, unrecognized, or empty share goes to HOUSE and is flagged. A side naming three or more people goes entirely to HOUSE and is flagged. Entering `HOUSE` assigns the credit on purpose and is not flagged. A SALESPEOPLE entry named House receives all HOUSE credit and appears on the leaderboard after a refresh.
- [x] Use one credit rule for the daily summary, the leaderboard, monthly analytics, and the MONTHLY flags, so salesperson credit always totals team units. Analytics lists HOUSE last without a rank, and percentages total 100%. Test all four together on the same rows.

**November 27 daily log.** The test roster listed House with aliases `DM1` and `DM2` and display code `HSE`. The daily summary counted 4 new and 4 used deliveries and credited House 5, Ann 2.5, and Bob 0.5. The only warnings appeared in `MONTHLY!N9` (`AA/ZZZ`), `G10` (blank), and `N11` (`AA/BB/DM1`). The other five inputs were `DM1`, `AA/DM2`, `DM1/DM2`, `AA`, and `AA/BB`.

**Month-to-date totals.** Two November 25 deliveries brought the month to 5 new and 5 used. Before and after recalculation, analytics (`MONTHLY!S9:X11`) and the leaderboard (`TODAY!P2:Q4`) both credited House 7, Ann 2.5, and Bob 0.5. Analytics ranked Ann (25%) and Bob (5%), then listed House as `HSE` (70%) with a blank rank.

**Recalculate Sales Numbers** added warnings only to the older blank salesperson cells `MONTHLY!G3` (new) and `N4` (used). The blank salesperson cell on the pending used sale (`N3`) kept its red fill. The only other visible change was the **Last Updated** timestamp in `MONTHLY!T7`.

## 6. Reduce repeated work and trim the core file

**Status:** First item implemented locally on 2026-11-28; the rest not started. All twelve Node test files pass. Not committed or pushed. Manual recalculation now reads MONTHLY's A:N once instead of three times and SALESPEOPLE three times instead of four, with output identical to the `69cf83a` baseline on the same fixture. Rollover, rollback, and recovery size the leaderboard once and pass it to conditional formatting. The three archive columns were already resized together in step 2.

- [ ] Share one A:N snapshot for manual MTD and analytics. Preserve the manual fallback for sheets without merged date headers and the fresh reads that verify a pending clear. Compute leaderboard ranges once per operation and resize the three archive columns together. Compare report output and Sheets call counts on the same fixture.
- [ ] Consolidate the row-activity predicates, highlight-clearing loops, and new/used salesperson accumulation. Simplify the unused leaderboard add mode and unreachable checkpoint fallback after their callers are covered. Extract cohesive steps from `processDaily` only as those steps change. Keep the four menu handler names and legacy checkpoint readers.
- [ ] Remove the unused `onOpen` lookups, color cache key, unused threshold and range metadata, and the single-call conditional-format wrapper. Check installed triggers, button assignments, and sheet formulas before deleting either global logging helper.
- [ ] Remove analytics cache work that every active path immediately invalidates, version retained cache keys, and redact employee names from duplicate-alias logs. Migrate deprecated color reads with a visual comparison of theme and fixed colors.
- [ ] Update `CLAUDE.md`, which still describes the removed Recon export and says no tests exist.
- [ ] Optional: test the narrower `spreadsheets.currentonly` scope in its own change using an editor authorized with that scope. Exercise all four menu commands, including archive creation, before adopting it. [Manifest](../saleslog_files/appsscript.json) · [Google Sheet authorization reference](https://developers.google.com/apps-script/reference/spreadsheet/sheet)

## Verification and rollout

For each repair, reproduce the original failure locally, make the smallest fix, and run its regression alongside the existing suite. For changes to Sheets behavior, repeat the affected menu action in a disposable bound workbook with synthetic sales. Record the relevant cells, archive count, and checkpoint state before and after retry. Check off the item when its expected result is observed.

The first production candidate is phase 1. Keep a recoverable copy of the previous script revision for each release. If an operation is already in progress, use a revision that understands its saved checkpoint before switching versions.
