# Attendance verification, 19 December 2026

The follow-up uses the working tree containing Parts 1–6 as its baseline. The separate comparison with Git revision `5a94275ab079a5d13aab14ada079256f1b08ef6c` checks the two disputed billing failures. Tests used synthetic fixtures, disposable local PostgreSQL 16 clusters and a mock HTTP transport for the app replay. [Test output and failure names](attendance-verification-tests-2026-12-19.txt) are included separately.

**Historical limits.** The supplied dates and snapshot values do not uniquely identify an HTTP request. There was no request body, deployed revision or before/after stay audit for the two edit sessions. V1 and V5 distinguish the paths reproduced locally from attribution to those sessions. Dates below are calendar dates. Source locations refer to this working tree. “Stamp tests” refers to `backend/tests/attendant_stamp.integration.test.ts`.

## V1 — Episode isolation

**PASS for the regressions. FAIL for definitive attribution of the 10:17 UTC rewrite.** The ordinary two-cycle sequence already passed before this follow-up. I reproduced two cross-cycle end-date writes and a separate way to strand the December start on a July admission. I did not reproduce a December start replacing an existing July start on the same identified attendant in a normal two-cycle save.

| Reproduction | Before | Fix and evidence |
|---|---|---|
| July 22–25 snapshot W1, discharge, December 19 rejoin, then December 19–21 W2 via stay and patient PUT | W1 unchanged | Stamp tests 42, 337–369 compare the complete PostgreSQL `patient_snapshot::text` before rejoin and after each operation. New-stay inheritance already selects the same cycle at `backend/src/routes/stays.ts:191–213`. |
| Legacy July stay active with null `cycle_id` and July snapshot admission, December patient PUT | W1 end changed from July 25 to December 21 | `backend/src/routes/patients.ts:1249–1254,1311–1329` formerly treated null as any cycle. It now resolves ownership before alias resolution and writing, using the locked patient's pre-edit admission. `backend/src/services/billing.ts:77–87` checks cycle ID, snapshot admission, then unique segment owner. The prior list still comes from that stay. Stamp tests 371–379. |
| PUT to the July stay with a December snapshot and a local note | Same end-date leak | `backend/src/routes/stays.ts:466–493,522,552` previously merged an incoming foreign roster with local history. It now logs a conflicting cycle or snapshot admission, retains the target roster and accepts the note with HTTP 200. Metadata-only PUTs bypass roster ownership lookup. Stamp tests 381–388. |
| December 19 registration and roster creation corrected to July 22 on the same anchor | Admission moved to July while start stayed December 19 | `backend/src/routes/patients.ts:1321–1325,1345` and `backend/src/services/admission_repair.ts:54–72` pass the explicit registration correction to `backend/src/services/attendant_roster.ts:119–123,194–206`. A start matching both the former admission and roster creation day follows the correction. A separately dated arrival and end survive. Stamp tests 390–407. |

**Files changed** include the four writer files above and the stamp tests. Billing code was read only. **Six new cases passed**, including backdating with and without a submitted roster. T6 and T7 also passed at lines 322 and 451. See the evidence file for exact test names.

The last case corrects one episode's own admission. Convergence skips an existing target cycle. It cannot explain a merge of two proven distinct anchors. An unstamped roster has no source-cycle identifier, and dates alone cannot distinguish a historical default from a manually chosen arrival identical to the old admission and creation day. These are limits on what the stored data proves.

## V2 — Saved status fidelity

**PASS.** A successful save could display the wrong value. A canonical ID and an obsolete name or alias can coexist because `backend/src/routes/attendance.ts:180–185` merges attendant JSON keys. The former editor preferred any Present over the canonical Unmarked. The click used the displayed value. The dirty comparison used the direct ID alone, which also lost a clear on an alias-only record.

The old editor replay started on Present and cycled twice. It sent Unmarked, received HTTP 200 and still displayed Present. The next tap sent Absent. The fixed replay displayed Unmarked after the clear and sent Present on the next tap. This reproduces the discrepancy without a 400. There was no evidence of a server conversion from Present to Unmarked or a way to reconstruct the historical tap sequence.

**Files changed**

- `lib/screens/attendance/attendance.dart:220,239–241` displays editor status and calls the editor at tap time.
- `lib/screens/attendance/attendance_service.dart:415–474,477–536` gives a canonical record priority, including explicit clears. Alias and unambiguous name fallback apply only when it is absent. A first tap uses the stored value, successive taps use the pending edit, and dirty comparison uses the same stored baseline. Bulk serialization preserves the chosen status and acknowledges the submitted records.
- `test/attendance_save_recovery_test.dart:120,213` adds two tests. Both failed before and passed after. **V2 canonical Unmarked beats stale Present aliases across September, save and reload** verifies 14 Present payloads on September 17–30, then one clear and one Absent. It compares all 30 cells against the mock server both immediately after acknowledgement and after independent reload. **V2 clearing an alias-only mark must send canonical Unmarked** checks clear and undo. T13 and T14 at lines 281 and 291 and retry at 336 also passed.

## V3 — Balances left by deleted stays

**PASS for the requested safety decision. No automatic drop.** A reference to a missing stay is observable. A previous local deletion is not established by that reference. Both fixtures produced the same July cycle, finalized total of 1,200, `segmentCharges: {"stamp-stay": 1200}`, zero receipts and no surviving July stay. Both projected 1,200 due and retained the balance after persistence.

- `backend/src/routes/stays.ts:600` deletes the row. `backend/src/importer/index.ts:606` accepts imported balances with the same missing segment. Neither path gives this balance a reliable deletion or import marker.
- `backend/src/services/billing.ts:249–260,483–486,503,526,587–591` seeds groups from saved balance keys, uses stored totals without segments, retains segment metadata and writes the computed balances back.
- **Only tests changed.** Stamp tests 409, **V3 deleting the last historical stay leaves an unreceipted invoice indistinguishable from import**, and `backend/tests/importer.integration.test.ts:285`, **V3 preserves a legacy imported invoice with a missing segment and no receipts on its cycle**, both passed before and after.

A blanket drop would erase valid legacy invoices. Existing ghosts can therefore persist. For future deletions, one option is to record patient, cycle, segment and origin in the deletion transaction, preserve imported invoices explicitly, and require proof for every missing segment plus no remaining stays or receipts before excluding a cycle. Historical cases require independent deletion evidence or individual review. No repair or patient exception was added.

## V4 — Sweep safety

**PASS.** Only the stamp tests changed here. Two Present variants were added. All nine T1–T5 cases passed. The sweep and scheduling are unchanged in this follow-up. See `backend/src/services/attendant_repair.ts:7,38–41,71–113`.

| Required behavior | Passing PostgreSQL test and assertion |
|---|---|
| Denylisted patient matches but remains untouched | T4 line 308 compares the entire stay before/after and checks zero repairs, skips and failures. S5 line 515 also exercises exclusion. |
| Idempotence | T5 line 316 checks one repair and then zero on the second pass. |
| Genuine late arrival | T2 lines 279–289 checks canonical Present on the start day and Absent. T2 line 300 preserves marked arrivals even with an earlier roster row. |
| Hidden attendant | T1 line 266 treats Unmarked and another person's Present as zero marks and verifies admission anchoring plus logged ID, from and to. T3 line 291 confirms earlier Present still wins. |
| Alias evidence | T2 lines 282–288 checks both a nested alias record and a flat legacy ID with Present after the start. Both yield zero repairs and an unchanged window. |

## V5 — Admission-day end writer

**PASS for the writer and history regressions. FAIL for definitive attribution of the December 15 session.** I can identify a writer that produced the exact November 23–23 window. The earlier report overstated what omission from a profile edit alone explains.

- The backend stay PUT merged a foreign snapshot into the existing stay. `prepareStaySnapshot` combines incoming fields in `backend/src/services/attendant_roster.ts:187–190`. `admissionRoster` at lines 119–130 keeps the old start but takes a valid carried `requestedEnd` when it differs from the entry day. The stay UPDATE at `backend/src/routes/stays.ts:522,552` persisted that result. An open November 23 stay plus a November 8 snapshot carrying a November 23 end yielded both dates equal to November 23 without a removal.
- The changed caller at `backend/src/routes/stays.ts:466–493` now excludes foreign windows before the merge. Same-episode explicit ends still work. The inline editor at `lib/screens/patients/widgets/inline_stay_editor.dart:546–552` serializes attendants. There is no captured edit payload proving the historical source of that end.
- With the writer clock fixed to December 15, the old omission path wrote **December 15**. It cannot independently account for a November 23 end on that day. The existing Parts 1–6 fix at `backend/src/routes/patients.ts:1279–1281` and `backend/src/services/attendant_roster.ts:210–215` uses IDs returned by actual roster deletion. A direct explicit end is still accepted by the writer.

**Two new stamp tests passed.** Line 424, **V5 a carried end matching the new admission must not close its open window**, failed before this follow-up and now compares the entire open snapshot unchanged. Line 435, **V5 later profile edit keeps November snapshot-only history and a live roster window open**, failed on Git HEAD and passed on both follow-up snapshots. It compares the whole open historical entry, relation, identity aliases and already closed entry before and after a real removal. Only the removed member closes on removal day. T8 and T9 at 461 and 483 and S1 at 70 passed. The changed files for this case are the stay route shared with V1 and the stamp tests.

## V6 — Grid and Excel conformance

**PASS.** The focused Flutter runs passed 17/17 and 3/3. The follow-up added one widget case in `test/attendance_save_recovery_test.dart` and extended T15 in `test/attendance_workbook_test.dart`. It also fixed the Excel fallback in `lib/screens/patients/utils/patient_workbook.dart:304–310`. With a canonical Unmarked and stale name-keyed Present, T15 initially decoded a P at column index 5. It now decodes a blank.

### Grid

`lib/screens/attendance/attendance_service.dart:144–220,267–283,454–455` builds rows by episode membership and enables cells by interval. `lib/screens/attendance/attendance.dart:235–254` renders the dash and disables taps.

| Requirement | Passing test |
|---|---|
| Row retained when arrival follows the viewed month | `test/attendance_windows_test.dart:38` T10 checks every date and no dirty edits. |
| Row retained when departure predates the viewed month | Same file line 42, T11, checks the same conditions. |
| Disabled, dashed and untappable outside dates | `test/attendance_save_recovery_test.dart:42` V6 roster-only and snapshot-only rows coexist with dashed disabled cells. It checks the dash and null tap handlers. |
| Inclusive marking inside the window | Windows line 46, T12 both window endpoints still accept marks. Only the two in-window dates enter the patch. |
| Roster-only, snapshot-only and dateless rows | The V6 widget case finds Helper, Future, Past and Undated once each and checks enabled day-one tooltips for Helper and Undated. |
| Episode scope, canonical IDs and deduplication | Windows line 58, a transfer retains one row from the same cycle only. `test/attendance_payment_implementation_test.dart:283,328,391` covers legacy snapshots, alias resolution, distinct IDs and ambiguous pending rows. |

### Workbook

The Patients download at `lib/screens/patients/patients_screen.dart:883–925,928–963,1497–1518` offers all patients for attendance. The existing status-only export keeps `<Status> Patients` and `Attendants`. The attendance export names the all-status information sheet `Patients`. See `lib/screens/patients/utils/patient_workbook.dart:12–18,34–65,102–129,168–177,227–333`.

| Sheet | Columns in order |
|---|---|
| Patients | Sr No, Patient Name, Patient ID, Registration Number, Status, Age, Gender, Date of Birth, Contact Number, Emergency Contact Name, Emergency Contact Number, Medical Condition, Room Number, Floor, Assigned Beds, Admission Date, Aadhaar Number, PAN Card Number, Notes, Total Amount, Paid Amount, Pending Amount, Payment Status, Attendants |
| Attendants | Patient Name, Patient ID, Sr No, Name, Age, Relation, Aadhaar Number |
| Patient Attendance | Registration Number, Patient Name, then one `yyyy-MM-dd` column per day. One row per patient. |
| Attendant Attendance | Registration Number, Patient Name, Attendant Name, then the same dates. One row per patient and attendant. |

- **Ranges.** 1 month, 2 months and 1 year mean trailing 1, 2 and 12 calendar months through today in Kolkata. Start is the day after the corresponding earlier date, clamped to the earlier month's last day before adding one. Custom includes both endpoints. The filename is `attendance_yyyy-MM-dd_to_yyyy-MM-dd.xlsx`.
- **Data.** `getAttendanceRange` fetches both kinds for all patients in contiguous blocks of at most 31 days, with cache fallback disabled. Present is P, Absent is A and Unmarked or missing is a true blank. If neither kind has records, both attendance sheets have headers only.
- **Responsiveness.** The progress indicator spans fetch and build. Flutter `compute` builds and encodes the desktop workbook off the UI isolate. A fixture verifies a complete 365-day range and another checks progress during a pending fetch. Production-scale frame timing was not measured.
- **Passing workbook tests.** T15 line 81 checks the four sheets, 31 columns, identity, marks and blanks. T16 line 127 checks inclusive January 2–4 and excludes extra returned dates. T17 line 145 checks empty results over two months. Lines 159, 179 and 191 check the full year, status-only download and range menu with progress. No export API changes or changes to the Admitted on filter.

## V7 — Suite reconciliation

**PASS for the comparison. The complete suites remain red.** The starting tree was the implementation of Parts 1–6 as found at the start of this follow-up. The final suite used the same dependencies. There were 0 new backend failure names and zero new Flutter failure names. The [evidence file](attendance-verification-tests-2026-12-19.txt) lists the failures, focused test output and reproduction excerpts. Counts below give passed/total.

| Suite | Before | Final |
|---|---:|---:|
| Backend ordinary tests | 273/275 (2 failed) | 273/275 (2 failed) |
| attendant_admission | 18/18 (0 failed) | 18/18 (0 failed) |
| admission_repair | 55/55 (0 failed) | 55/55 (0 failed) |
| placement_edit | 12/12 (0 failed) | 12/12 (0 failed) |
| patient_financial_strip | 7/7 (0 failed) | 7/7 (0 failed) |
| stay_editor_photos | 12/12 (0 failed) | 12/12 (0 failed) |
| attendant_stamp | 30/30 (0 failed) | 41/41 (0 failed) |
| private_room_capacity | 8/8 (0 failed) | 8/8 (0 failed) |
| workflows | 80/88 (8 failed) | 80/88 (8 failed) |
| modules | 41/41 (0 failed) | 41/41 (0 failed) |
| importer | 28/28 (0 failed) | 29/29 (0 failed) |
| payment_financial | 43/46 (3 failed) | 43/46 (3 failed) |
| scalability | 4/4 (0 failed) | 4/4 (0 failed) |
| settlement | 34/81 (47 failed) | 34/81 (47 failed) |
| auth_database | 3/3 (0 failed) | 3/3 (0 failed) |
| migrations | 0/1 (1 failed) | 0/1 (1 failed) |
| persistence | 0/1 (1 failed) | 1/1 (0 failed) |
| **Backend combined** | **648/710 (62 failed)** | **661/722 (61 failed)** |
| **Flutter including end-to-end** | **550/593 (43 failed)** | **553/596 (43 failed)** |

The ordinary 273/275 count excludes all PostgreSQL suites. The full backend matrix adds 16 integration files. It uses a temporary copy of the disposable runner in `backend/scripts/test-postgres.mjs`, with verbose output and continuation after test failures. Five opt-in suites absent from its list were included under their existing workflow database flag. The runner still creates a fresh loopback cluster, checks the server and data directory and shuts it down. No tracked runner changes. The final 12 added backend cases passed. The one fewer backend failure came from the restart test at `backend/tests/persistence.integration.test.ts:19`. The baseline returned `Disposable pg_ctl stop exited null` and the final run passed. This is run-to-run variation, with no persistence change.

An intermediate backend run exposed a notes-only PUT failure in `backend/tests/refund_fix.test.ts:402,493` (HTTP 500 instead of 200). Ownership lookup was unnecessary for that payload. Limiting it to submitted rosters in `backend/src/routes/stays.ts:468–476` restored the unmodified test. The table uses the complete rerun after this correction.

**Unchanged Git comparison.** The 33 backend source files and the billing test matched Git objects after normalizing line endings. The command in the archived backend was

```console
node node_modules/vitest/vitest.mjs run tests/client_billing_rules.test.ts --reporter=verbose -t "post-admission attendee charges|later transfer snapshot cannot"
```

Both named tests failed identically on Git HEAD, at follow-up start and in the final run.

1. `backend/tests/client_billing_rules.test.ts:111` — post-admission attendee charges and Pending requirements start at association, including imported early marks. Line 115 expected 3000 and received 4000.
2. `backend/tests/client_billing_rules.test.ts:124` — a later transfer snapshot cannot make an imported early attendant mark billable in the old room. Line 129 expected 3000 and received 4000.

**Flutter and static checks.** Both Flutter runs used `flutter test --no-pub -r expanded --concurrency=4`. All 43 failure names matched including multiplicity. The three added Flutter tests passed. The 17 focused cases and three additional identity cases passed separately. These reruns are excluded from the full-suite totals.

```text
backend  node_modules/.bin/tsc.cmd --noEmit    exit 0, no diagnostics
root     dart analyze                         exit 0
Analyzing NGO...
No issues found!
```

No tests were changed to suppress existing failures. The two verification files in `docs/` are the only new report artifacts.

**Production data modified?** No.

**Deployment performed?** No.
