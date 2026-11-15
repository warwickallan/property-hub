# Changelog

## 0.6.0 (unreleased)

### Safe deployment and updates
See [docs/DEPLOYMENT_AND_UPDATES.md](docs/DEPLOYMENT_AND_UPDATES.md).
- Releases are installed side by side in `%LOCALAPPDATA%\PropertyHub\versions\<version>`. Data (SQLite and documents) stays in `...\PropertyHub\data`.
- New shortcuts: `INSTALL or UPGRADE`, `UPDATE` and `ROLLBACK`, using the bundled Node only.
- UPDATE downloads the published GitHub Release and verifies its SHA-256. It then rehearses any database migration on a copy of the data and takes a verified backup before switching versions.
- ROLLBACK restores the pre-update backup only when the update changed the database schema.
- The app refuses to open a database written by a newer build, or one whose migrations differ from this build's. Either way, the database is left unchanged.
- The app takes an automatic, integrity-checked SQLite copy before running any migration. `/api/status` now reports `schemaVersion`.
- CI (`.github/workflows/build.yml`) builds and tests on Windows with Node 22.18.0. A version tag creates a **draft** release, which must be published by hand.

### Fixes from v0.5.0 user-acceptance testing (adversarial pass, 15 Nov 2026)
The acceptance tester ran about 100 hostile checks on fictional and sandbox data. It found no data loss, injection or compliance-rule bypass. The four low-severity findings are handled as follows:
1. **Client errors returned 500.** Malformed JSON now returns 400, an over-1 MB body returns 413, and a multi-file or wrong-field upload returns 400. Unexpected 500s no longer repeat internal error text; the details go to the console window.
2. **No text length limits.** Names, codes and titles are limited to 200 characters, and notes and other free text to 20,000. This covers JSON and multipart fields, plus upload filenames (255). Filter dropdowns are now capped in width and truncate long names.
3. **No Host/Origin checks.** Requests must be addressed to `127.0.0.1` or `localhost`, which blocks DNS rebinding. Writes from another web origin, `Origin: null` or `Sec-Fetch-Site: cross-site` are refused (403), which blocks cross-site forms and uploads.
4. **npm "allowScripts" warning** (npm 11 only, about the `better-sqlite3`/`esbuild` install scripts). Not changed: releases are built in CI with Node 22 / npm 10, and target machines never run npm. We'll review this when the build moves to npm 11.

The third UAT pass (Admin, activity creation, Equipment, reminders, mobile) added F5 to F9:

5. **Blank settings were saved as 0.** Clearing the reminder thresholds used to store `0` and quietly dropped the 30/14/7-day reminders. Blank, non-numeric or out-of-range thresholds and warning days are now refused. Valid thresholds are de-duplicated and sorted, largest first.
6. **Warning days had no upper limit.** Warning days are now capped at 0 to 365 for compliance types and settings, and each reminder threshold at 365.
7. **Activity form error was out of sight.** The validation message now also appears beside "Save activity", and it clears as soon as any field changes.
8. **Phone layout.** On narrow screens, the last column of each register (for example "Start visit") stays pinned while the table scrolls sideways. A card layout for phones remains a possible later improvement.
9. **Settings help text.** It now describes the real folders: `%LOCALAPPDATA%\PropertyHub\data` for installed copies, `demo-data` kept separately and not covered by BACKUP, and the BACKUP/RESTORE shortcuts.

The full UAT report is in [docs/uat/UAT_V0.5.0_2026-11-15.md](docs/uat/UAT_V0.5.0_2026-11-15.md).

Tests: 80 unit/API tests (`tests/hardening.test.ts` and `tests/upgrade-safety.test.ts` are new) and 85 browser checks. F7 and F8 were also checked in headless Chrome at 390 px and 1280 px.
