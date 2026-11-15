<!--
  Author: Jola laptop UAT agent (Claude Code, on Jola's personal laptop), with Jola's approval to publish.
  Source: local commit bde66f6dfabfce1c1c6ba85a0d682c18ea9af912, branch uat/v0.5.0-demo-2026-11-15,
  file docs/UAT_V0.5.0_DEMO_2026-11-15.md. Reproduced verbatim. Scanned before sending: no real
  area/site/room names, people, emails or account paths. Fixes for F1-F9: see CHANGELOG.md (0.6.0).
-->
# Property Hub v0.5.0 - UAT report (demo database)

- **Date:** 2026-11-15
- **Build:** v0.5.0, built from commit `a6be27be861b9440f1df95a870c85b2da95b8856` (branch `feat/p0-property-hub`) on Windows 11 x64, Node 24.19.0
- **Target:** TRY Demo launcher (`demo-data`), http://127.0.0.1:3001, tested through Chrome
- **Data:** fictional activities, visits, remedials and certificates over a 4 Area / 27 Site / 49 Room register. Site and Room names are deliberately **not** reproduced here. No occupancy or resident data was used or loaded.
- **Scope:** demo database only. The real-use database was not touched during UAT.

## Result: PASS for the core workflow; 9 low-severity findings (F1-F4 in Pass 2, F5-F9 in Pass 3)

No data-loss, injection, evidence-bypass or crash defects were found. Pass 1 covers the functional workflow. Pass 2 covers adversarial ("try to break it") testing of the core API, uploads and backup/restore. Pass 3 covers the Admin screens, creating activities, Equipment forms, reminders and the mobile layout. Findings are in the sections near the end of this document.

## Pre-UAT build checks

| Check | Result |
|---|---|
| `npm ci` | 407 packages, exit 0 |
| `npm test` | 54 / 54 passing |
| Portable build | NATIVE_SQLITE_OK, TSX_PORTABLE_OK, BUNDLE_READY |
| Bundled smoke test | 20 checks, 0 failures |
| Clean launcher | No demo records created, HTTP 200 |
| Backup | "Backup complete and verified" |

## Seeded demo data

4 areas, 27 sites, 49 rooms, 140 equipment items, 211 activities, 147 visits, 9 remedials, 136 documents.
After Recalculate: 152 green, 23 amber, 32 red, 3 grey, 1 not applicable.

## UAT scenarios

| # | Scenario | Expected | Result |
|---|---|---|---|
| 1 | Open Dashboard, Inspections/Visits, Remedials, Equipment, Documents, Reminders | Each page renders, counts match the seed | Pass |
| 2 | Browser console during navigation | No errors | Pass |
| 3 | Dashboard search filter (activity ref) | Narrows to the matching record | Pass |
| 4 | Start a routine visit | New visit created with a 7-question checklist snapshot; "Changes pending recalculation" shown | Pass |
| 5 | Mark one question Issue | Row highlights; "Raise remedial" offered | Pass |
| 6 | Raise remedial from the issue | Dialog pre-filled with title and issue note; remedial created and linked to the question | Pass |
| 7 | Complete inspection with an open remedial | Outcome defaults to "Complete with Remedials"; next due proposed as last done + 3 months; schedule updated | Pass |
| 8 | Close while a remedial is open | Close blocked with the blocking remedial named | Pass |
| 9 | Mark remedial Done with no closure details | Rejected: "Closure details are required" | Pass |
| 10 | Mark remedial Done with details | Remedial Done and read-only; routine inspection auto-closes (no paperwork needed) | Pass |
| 11 | Recalculate Compliance | Activity moves to Up to date, with correct last-done and next-due dates | Pass |
| 12 | Statutory (gas) visit awaiting evidence | Close blocked: evidence linked but not verified | Pass |
| 13 | Open the certificate PDF | File opens in a new tab | Pass |
| 14 | Tick "Reviewed / Verified" on the certificate | Visit shows "All closure conditions are met"; Close enabled | Pass |
| 15 | Close the visit and Recalculate | Activity moves from Unknown to Up to date (grey 3 to 2, green 152 to 153) | Pass |
| 16 | CSV export of activities | HTTP 200, text/csv, header plus 211 rows | Pass |
| 17 | Reminders, email log, checklist, users, types, documents endpoints | HTTP 200 each; email mode is demo (nothing is sent) | Pass |

## Observations (not defects)

- Statuses change only at Recalculate, by design. The dashboard shows a "Changes pending recalculation" banner until then.
- A fresh seed has no recalculation run, so the dashboard shows nothing until Recalculate is clicked once.
- npm 11 warns that install scripts for better-sqlite3 and esbuild are not covered by `allowScripts`. The build and tests still passed with no compile step, but this may become a hard failure in a later npm release.
- The bundled smoke test runs 20 checks. A further 5 upgrade checks only run with `--upgrade-from`.
- The browser automation could not run page JavaScript against the app, so API-level checks were done from PowerShell instead.

## Pass 2: adversarial testing (demo database and a sandbox copy only)

About 100 hostile checks, driven through the HTTP API, curl and the bundled data-manager, plus UI checks of the results. Test data was removed afterwards.

### Findings

| # | Severity | Finding | Suggested fix |
|---|---|---|---|
| F1 | Low | Three client errors return HTTP 500 instead of 4xx: malformed JSON body, JSON body over 1 MB, and uploading two files at once ("Too many files"). The response is a clean JSON error with no stack trace, but the status code is wrong. Cause: `errorMiddleware` in `server/http.ts` maps SQLite, HttpError and file-size errors only. Body-parser errors (`err.status` 400/413) and multer errors other than `LIMIT_FILE_SIZE` fall through to the 500 branch. | Map errors carrying a numeric `status` below 500 and multer `LIMIT_*` codes to their 4xx status |
| F2 | Low | No maximum length on names. A 500 KB Area name was accepted and stretched the dashboard "All areas" filter and the Property Details list across the page (layout break, still functional). | Enforce a sensible length (for example 200 characters) on name fields server-side, and truncate or wrap in the UI |
| F3 | Low (accepted risk for a local single-user tool) | No Host or Origin validation. A request with `Host: evil.example` is served normally and a POST with a foreign `Origin` is accepted. No CORS headers are sent, and non-JSON content types are rejected, so ordinary cross-site forms are blocked. A DNS-rebinding attack from a malicious web page while the app is running could still read and write data, as the app has no login. | Allow-list `Host` (127.0.0.1 and localhost on the app port) and reject foreign `Origin` on write requests |
| F4 | Info | npm 11 warns that install scripts for better-sqlite3 and esbuild are not covered by `allowScripts`. Build and tests pass today. | Add an `allowScripts` entry or pin behaviour before a future npm makes it fatal |

### Passed

| Area | Checks | Result |
|---|---|---|
| Input validation | Empty, blank, null, numeric and object names; non-integer, negative, string and SQL-text ids; invalid dates (30 Feb, year 99999, text); bad priority and state values | All rejected with 400/404 |
| Injection | SQL injection text and `<script>`/`<img onerror>` in names | Stored as literal text, tables intact, rendered as plain text, no script ran. No unsafe HTML sinks in the UI source |
| Unicode | Welsh letters (Ŵ ŵ ŷ â ô), emoji, Japanese, right-to-left override | Exact round trip when sent as UTF-8 |
| Referential integrity | Deleting an Area with Sites, a Site with Rooms, linked equipment, linked documents | 409 with a clear message |
| Visit state machine | Complete an already-closed visit, close an in-progress visit, reopen an in-progress visit, answer or edit or delete a closed visit, complete as plain Complete with an open remedial, close with an open remedial | All blocked |
| Evidence integrity | Un-verify evidence of a closed inspection, delete linked evidence | Blocked (409). After a legitimate reopen, un-verify works, close is blocked until re-verified, then succeeds |
| Uploads | .exe, no extension, 21 MB file, traversal filename, bad link target, bad date, empty file, duplicate bytes | Blocked or handled. Random storage keys, no file written outside the uploads folder, no orphan file from a rejected link target, duplicates de-duplicated. Downloads served with `nosniff` and a fixed PDF type, so HTML disguised as a PDF stays inert |
| Path traversal | Encoded `..` paths against static files and API ids | No file disclosed |
| Concurrency | 20 parallel creates with the same code, 20 parallel auto-coded creates, 8 parallel recalculations | Exactly 1 success and 19 clean 409s; 20 unique codes; all recalculations 200; no 500s |
| Double launch | Start the real-data launcher while the demo holds port 3001 | Refuses with "Port 3001 is already in use. Close the existing Property Hub window first."; the running instance is unaffected |
| Backup and restore drill (sandbox copy) | Backup then verify, delete the database and 60 documents, restore, restore over a live database | Restored database passes integrity check with identical record counts and all 138 documents back; a "Before-Restore" safety backup is made automatically |
| Corrupted backup | One flipped byte in a backup | Verify and restore both refuse ("Backup checksum failed"); live data untouched |
| Restore safety | Restore while the app is running; answer anything other than RESTORE | Refused; cancelled with no changes |

### Test-harness notes

- Windows PowerShell 5.1 mangles non-ASCII text unless UTF-8 bytes are sent explicitly. The garbled emoji seen in the first run was the test client, not the app.
- The restore prompt must be answered after it appears. Piping the answer in advance cancels the restore. This is expected behaviour for an interactive prompt, but it means restore cannot be scripted by simple piping.

## Pass 3: Admin, activity creation, Equipment, reminders and mobile

Run against a throwaway second instance (separate port, copy of the demo database) because these tests create records the app cannot delete (people, compliance types, checklists). The sandbox was deleted afterwards and the demo was not modified.

### Findings

| # | Severity | Finding | Suggested fix |
|---|---|---|---|
| F5 | Low (real effect on reminders) | Settings accept blank values and silently turn them into 0, and the UI says "Saved". Clearing "Reminder thresholds" stores `0`; the value ` ,, ` stores `0,0,0`; a null or blank "Default warning days" stores `0`. Effect observed: after clearing the thresholds, the next recalculation produced 36 reminders instead of 77, because the 30, 14 and 7 day warnings were lost. Cause: `Number('')` and `Number(null)` are 0, so they pass the integer check. | Reject blank or non-numeric input; require at least one positive threshold and a non-blank warning-days value |
| F6 | Low | No upper bound on warning days. A compliance type with 1,000,000,000 warning days was accepted and displayed. Reminder thresholds also accept very large values and thousands of entries. (A 99,999,999-month interval is correctly rejected, and no malformed dates were produced.) | Cap warning days (for example 0-365, as the Settings screen already does) and the number and size of thresholds |
| F7 | Low (UX) | On the New Compliance Activity form the validation message appears at the top of the page, but Save is at the bottom, so a user who clicks Save sees nothing happen unless they scroll up. The old error banner also stays visible after the field is fixed. | Scroll to or focus the error, and clear it on change |
| F8 | Info (UX) | On a phone-width screen the dashboard table scrolls sideways inside its container. Ref, Site, Scope and Type are visible, but Status and "Start visit" need a swipe. The main navigation is also a horizontally scrolling tab bar with items cut off at the edge. | Consider a card layout for narrow screens, or pin Status and the action button |
| F9 | Info (docs) | The Settings screen's "Backup guidance" and "Email mode" text refers to `data/propertyhub.db`, `data/uploads` and `data/outbox`. In the portable install the data lives under `%LOCALAPPDATA%\PropertyHub\data`, backups use the BACKUP shortcut, and the demo database (`demo-data`) is outside BACKUP and RESTORE entirely. | Make the guidance describe the portable install and mention the demo folder |

### Passed

| Area | Checks | Result |
|---|---|---|
| Admin screens | People, Property Details, Compliance Types, Checklists, Compliance Activities, Settings all open and render with no console errors | Pass |
| People | Bad email, email containing a line break and a hidden Bcc header, spaces in email, bad role, missing name, nonexistent id; Welsh characters and emoji in a name | Rejected where invalid; characters preserved; list copes with a 5,000-character email (contained scroll) |
| Compliance Types | Missing or duplicate code (case-insensitive), interval 0, negative, fractional, text and 99,999,999; negative warning days; code upper-cased; deactivating a type in use | Invalid input rejected; deactivated types disappear from the Type dropdown; existing activities keep valid dates and recalculation still works |
| Activities (API) | Missing or invalid type, level, location, owner; SQL text in the level field; interval 0; last-done in the future or 30 Feb; override without a date; duplicate reference; non-array, nonexistent and wrong-site equipment; nonexistent checklist; editing level and location; starting a visit on an archived activity | All rejected or handled; archived activities cannot start visits |
| Date arithmetic | Month-end and leap-day cases such as 31 Jan + 1 month, 29 Feb + 12 months, 31 Aug + 6 months, 31 Oct + 4 months, 29 Feb + 48 months | All clamp correctly (28 Feb, 28 Feb, 28 Feb, 28 Feb, 29 Feb). A 31 Dec 2026 last-done is correctly refused as being in the future |
| Activities (UI) | Empty submit; fill type, area, site, name, last-done and interval; live next-due preview; save | Empty submit rejected; preview showed 28/02/2027 for 31/03/2026 + 11 months (correct); activity created with the correct schedule and "Not yet calculated" until Recalculate |
| Equipment (UI and API) | Empty submit; duplicate asset code; valid create with Welsh characters; missing room, nonexistent room, blank description, odd query parameters | Inline errors ("Choose a Room", "That asset code is already in use"); record created with auto-number and characters intact |
| Checklists | Missing name, bad type, duplicate code, blank question, duplicate question code, reorder with foreign or empty ids, nonexistent ids | All rejected. Adding a question to a template bumps its version, while an in-progress visit stays pinned to its original version and question count (8 questions at v1 while the template moved to 9 at v2) |
| Reminders (UI and API) | Preview and edit; blank subject or body; nonexistent id; non-array, text and 3,000 ids; send twice; recipient with no email; export drafts | Blank values rejected; second send suppressed ("skipped_duplicate ... tick Resend to override"); no-email recipient fails safely and is logged; mode is demo and nothing is sent |
| Email header injection | Line breaks and a hidden Bcc header in the subject, the message query parameter, a person's email and operator name | Not exploitable. Subjects containing line breaks are encoded, and email addresses with line breaks are refused. Files are written only inside the outbox folder |
| Mobile (about 387 px wide, rendered in a narrow frame) | Dashboard, a visit, Remedials | No page-level horizontal overflow; header and KPI cards reflow; navigation becomes a scrollable tab bar and Admin links remain reachable; wide tables scroll inside their own container |

## Not covered

- Other browsers (only Chrome was available to automate); the mobile check used a narrow frame in Chrome, not a real phone.
- Bulk reminder export and "send selected" through the UI buttons (covered at API level only).
- Editing an existing person, compliance type or checklist item through the UI (covered through the API).
- Restore was tested only against a sandbox copy, never against real data.
- Printing, accessibility (keyboard and screen reader) and performance with large data volumes.

## Data handling reminders

- Backups are unencrypted and the app has no login. Decide where a second backup copy lives.
- Never commit databases, uploads, backups or ZIPs to git.
