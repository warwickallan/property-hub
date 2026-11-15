# Deployment and updates (v0.6.0+)

How Property Hub gets onto a Windows machine, how it is updated, and how the operational
database is protected. The design goal: **any number of machines (each running independently)
can be installed and updated from this Git repository without ever risking their data**, and
without passing ZIP files around by hand.

## 1. The principle: code and data are separate

| | Where | Changed by an update? |
|---|---|---|
| **Data**: SQLite database (`propertyhub.db`) and uploaded documents/drafts | `%LOCALAPPDATA%\PropertyHub\data` | **Never replaced.** Only the app's own schema migrations change the database, and only after the safety steps below. |
| Demo data (fictional) | `%LOCALAPPDATA%\PropertyHub\demo-data` | No |
| **Code**: UI, server, bundled Node runtime | `%LOCALAPPDATA%\PropertyHub\versions\<version>` | Yes: each release is installed side by side in its own folder |
| Which version runs | `%LOCALAPPDATA%\PropertyHub\current.txt` | Yes: switched only after checks pass |

All records are in SQLite. Documents are files in `data\uploads`, referenced from SQLite. So
front-end and bug-fix releases replace code only; the database is untouched unless a release
includes a schema migration. Even then the change is checked on a copy first, and backed up
before and during the upgrade.

Each machine has its **own** database. Nothing is shared or synced between machines yet (see §9).

## 2. Build once, install the same bundle everywhere

Target machines do **not** build from source. GitHub Actions (`.github/workflows/build.yml`)
builds every push on Windows with a **pinned Node 22.18.0**, which is also the runtime
bundled in the app. It runs:

1. typecheck and unit/API tests (`npm test`, including `tests/upgrade-safety.test.ts`);
2. the headless-Chrome browser journeys (`npm run e2e`);
3. the portable build (`portable/build-windows.ps1`) and its smoke test with the bundled runtime only;
4. an **upgrade test from the latest published release**, on a throwaway copy of its database;
5. the **installer/updater/rollback test** (`portable/updater-smoke.mjs`), which uses a local
   mock of the GitHub releases API.

For a version tag `vX.Y.Z` it also creates a **draft** GitHub Release with three files:

- `Property-Hub-Portable-Windows-x64-X.Y.Z.zip`: the tested bundle;
- `SHA256SUMS.txt`: the checksum the updater verifies;
- `release.json`: version, source commit, database schema version and migration list.

The repository is public, so downloading a release needs no login. Bundles contain code only,
never data.

## 3. Release procedure (product owner)

1. The developer bumps `package.json` with `npm version X.Y.Z --no-git-tag-version`, and the
   change is merged. Say in the release notes whether it **changes the database**.
2. Tag the exact commit: `git tag vX.Y.Z <commit> && git push origin vX.Y.Z`. CI refuses a tag
   that does not match `package.json`.
3. Wait for the **Build and release** workflow to go green. It creates a **draft** release.
4. Optionally test the draft bundle on one machine with `UPDATE ... --tag vX.Y.Z`. Drafts are
   refused by the updater, so do this test with `--from-zip` (see §5).
5. On GitHub, **Publish** the draft. Machines see it the next time someone runs UPDATE.
   Nothing updates automatically.

Rolling back a bad release: un-publish it (mark it as a draft or delete it), and run ROLLBACK
on any machine that already updated.

## 4. First install on a new machine

Requirements: Windows 10/11 x64, an ordinary user account, and no admin rights, Node or Git.

1. From the GitHub **Releases** page, download `Property-Hub-Portable-Windows-x64-X.Y.Z.zip`
   and `SHA256SUMS.txt`.
2. Check the hash: `Get-FileHash <zip>` must equal the value in `SHA256SUMS.txt`.
3. Extract to any **non-OneDrive** folder, for example `C:\Users\<you>\Downloads\PH`.
4. Double-click **`INSTALL or UPGRADE Property Hub.cmd`**. It:
   - copies the release to `%LOCALAPPDATA%\PropertyHub\versions\X.Y.Z`;
   - if a database already exists, rehearses the upgrade on a copy and takes a verified backup;
   - writes the shortcuts below into `%LOCALAPPDATA%\PropertyHub`.
5. Delete the extracted folder. From now on use the shortcuts in `%LOCALAPPDATA%\PropertyHub`.
   Pin `START Property Hub.cmd` to the taskbar or Start menu if you like.

| Shortcut | Does |
|---|---|
| `START Property Hub.cmd` | Starts the current version (keep the black window open) |
| `TRY Demo (fictional properties).cmd` | Separate fictional demo database |
| `UPDATE Property Hub.cmd` | Checks GitHub for a newer published release and installs it safely |
| `ROLLBACK Property Hub.cmd` | Goes back to the previous version (restoring the pre-update backup if needed) |
| `BACKUP Property Hub.cmd` / `RESTORE Property Hub.cmd` | Verified backup or restore of the database and documents |
| `Property Hub version.cmd` | Installed versions, database schema, update history |

**Machines that ran v0.5.0 or earlier from an extracted folder** keep their data: installing
v0.6.0 as above detects the existing database in `%LOCALAPPDATA%\PropertyHub\data`, rehearses,
backs it up and carries on. Afterwards, stop using the old extracted folder, because builds
older than v0.6.0 lack the "newer database" guard.

**Developer bootstrap without a release** (the git route): clone, check out the commit, run
`npm ci`, then `portable\build-windows.ps1 -OutputFolder <folder>`, then run the INSTALL
shortcut in the built bundle. Use this only for development and acceptance machines: it
builds with that machine's Node, so it is not byte-identical to the CI release.

## 5. Updating

Close Property Hub, then run **`UPDATE Property Hub.cmd`**. It refuses while the app is running
(port 3001). It then:

1. asks GitHub for the latest **published** release (drafts and pre-releases are ignored), and
   stops if it is not newer;
2. shows the release notes and downloads the ZIP and `SHA256SUMS.txt`;
3. **verifies the SHA-256**, refusing a mismatch (damaged or tampered download);
4. extracts the release into `versions\X.Y.Z`, next to the current one;
5. **rehearses the database upgrade** with the new version's own code on a throwaway copy of
   the data (database plus WAL). It checks integrity and foreign keys, and confirms no table
   lost rows. If the rehearsal fails, nothing is switched;
6. reports either *"no change (front-end / application update only)"* or *"WILL BE UPGRADED on
   next start (schema A → B)"*, and asks you to type `INSTALL`;
7. takes a **verified backup** of the data and documents, the same as BACKUP;
8. switches `current.txt`. The real migration happens at the next START, which first saves its
   own SQLite copy in `data\pre-migration-backups\`.

Offline machines (USB): copy the release ZIP and `SHA256SUMS.txt` to the machine, then run
`versions\<current>\runtime\node.exe versions\<current>\portable\updater.mjs update --from-zip <zip>`.
Running INSTALL from the extracted ZIP does the same thing.

The three most recent versions are kept; older version folders are removed.

## 6. Rolling back

Close the app and run **`ROLLBACK Property Hub.cmd`**.

- **Front-end-only update** (no schema change): rollback just switches back. All records are kept.
- **Update that upgraded the database**: the older version cannot open the newer database, and
  refuses to try (§7). Rollback therefore **restores the backup taken just before the update**,
  after you type `ROLLBACK` and then `RESTORE`. Anything entered since that update is removed
  from the live data, but RESTORE saves a copy of the current data first.

Rollback state and backup locations are recorded in `%LOCALAPPDATA%\PropertyHub\install-state.json`.

## 7. Database protections in the app (server/db.ts)

These run on every start, before anything is written:

| Situation | Behaviour |
|---|---|
| Database upgraded by a **newer** build (unknown migration) | Refuses to start, with "Start the newer version, or restore a backup". The file is left byte-for-byte unchanged. |
| A migration recorded under a **different name** (divergent build) | Refuses to start; nothing is changed |
| The unreleased v0.4.0 test build's migration 3 | Refuses, with a specific message (as before) |
| Obsolete v0.2 flat schema | Refuses (as before) |
| Pending migrations on an existing database | Takes a `VACUUM INTO` copy, integrity-checked, in `data\pre-migration-backups\` first, then migrates in one transaction per migration |

`/api/status` reports `schemaVersion` as well as `version`.

## 8. Rules for developers changing the database

1. **Never edit a released migration**: not its SQL, and not its `name`. Names identify migrations
   in existing databases. `tests/upgrade-safety.test.ts` pins them, and CI fails if one changes.
2. Add a new migration with the next `version` number. Migrations must be **additive**: new
   tables or columns with defaults, and data copies. Do not drop or rename tables or columns
   holding user data. If a column is truly obsolete, stop using it and leave it in place.
3. Never use the same version number on two branches that might both be released. The
   v0.4.0/v0.5.0 "migration 3" clash is the reason the name check exists.
4. Every migration needs a test that upgrades a database from the previous released schema
   with representative fictional data (see `tests/v2.test.ts` and `tests/upgrade-safety.test.ts`),
   and a note in the release notes.
5. Front-end and server-logic changes that need no migration are the normal case. They ship as
   "front-end only" updates, with instant, lossless rollback.
6. Never commit databases, uploads, backups or ZIPs (`.gitignore` blocks them). Releases carry
   bundles; Git carries source.

## 9. Known limits and next steps

- **Independent machines.** Each installation has its own database. Sync between machines is
  being explored and is **not** built. These choices keep it possible later: stable record refs
  (`PH-…`), `created_at`/`updated_at` timestamps, and additive migrations. Real sync would also
  need globally unique ids, change tracking and conflict handling. That is a separate design
  decision.
- **Updates need github.com.** Machines that cannot reach it use `--from-zip`.
- **Unsigned executable.** Windows Defender, SmartScreen or corporate AppLocker may block the
  bundled `node.exe` or `.cmd` files. Do not bypass company controls; managed work laptops need
  IT approval, or a signed installer later.
- **No authentication.** The app listens on 127.0.0.1 only. Backups are **not encrypted**.
  Machines holding real property information need the owner's approval for where data and
  backups are kept.
- **Old v0.4.0 test databases** cannot be upgraded automatically; restore a v0.3 backup.
  A manual conversion would be a separate, explicitly approved task.
- The updater is a command-line console, not a GUI. Every destructive step needs a typed
  confirmation (`INSTALL`, `ROLLBACK`, `RESTORE`).
