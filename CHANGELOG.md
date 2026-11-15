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

Tests: 76 unit/API tests (`tests/hardening.test.ts` and `tests/upgrade-safety.test.ts` are new) and 85 browser checks.
