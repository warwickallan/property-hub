# Property Hub — project instructions

This repository contains a local-first, single-operator property compliance app for Windows. The current version is **v0.6.0**: the V2 workflow plus safe install, update and rollback. The v0.3 documents below are still the basis of the data model, but the README and CHANGELOG describe how the app works today.

**Read in order:**
1. `README.md`: the current workflow (Admin configuration, then Inspections/Visits, Remedials, evidence and closure) and how to run it.
2. `CHANGELOG.md`: what changed in v0.6.0, including the UAT fixes.
3. `docs/DEPLOYMENT_AND_UPDATES.md`: how machines are installed and updated, and the **rules for database migrations** (§8). Read this before touching `server/migrations.ts` or `server/db.ts`.
4. `docs/PROPERTYHUB_UI_DATA_MODEL_V03.md`: the entity hierarchy, links and screens (the base model; V2 extends it).
5. `docs/uat/`: user-acceptance test reports.
6. Historical only: `docs/OPUS_START_HERE.md` (the original v0.3 build mandate) and `docs/PROPERTYHUB_BUILD_SPEC.md` (v0.2). Use them only where they don't conflict with the above.
7. `data/inspection_template_seed.json`: the 30 inspection questions. Preserve the text exactly.

Core hierarchy: Area -> Site -> Room -> Equipment. A Site is a property, and Equipment must link to a Room. A Compliance Activity links one Compliance Type to one Area OR Site OR Room, uses a Checklist of that type, and may link to many Equipment items. Each Inspection / Visit is one occurrence of an activity; its checklist is frozen, and it may raise Remedials. Closing a visit waits for its remedials and, if the type requires it, for reviewed evidence. Documents are uploaded once into local private storage and linked to records through reusable document links.

Behaviour that must not change without the product owner's agreement:
- Compliance status changes only on a **manual** Recalculate.
- Reminders are previewed, then exported as drafts or sent in demo mode. **Never** send real email.
- There is one operator; other people are email recipients, not account holders.
- The app listens on 127.0.0.1 only.

Data safety:
- Released migrations are immutable and additive (see the deployment guide).
- Operational data lives outside the app folder. Never write code that wipes, overwrites or "resets" an existing database or uploads.

Stack: React + Vite + TypeScript, Express + TypeScript, SQLite (better-sqlite3). Use fictional demo records only in the repo and in tests; never commit real locations, resident data, databases, uploads, backups or ZIPs. No hosting or public deployment. No external GitHub writes, pushes, tags, releases or PRs without explicit instruction from the product owner. Local edits, tests and local commits are fine. Run `npm run check` before proposing a change.
