# HRMS implementation status

## Phase 1 — Foundation

The API has an importable Express entry point, a local server, request IDs, exact-origin CORS, bounded JSON parsing, versioned health and errors, and the legacy root health response. Readiness uses Prisma 7 with the installed PostgreSQL adapter. Prisma CLI configuration uses JavaScript and a separate migration connection. The legacy Prisma generator produces JavaScript runtime files.

Both projects have environment templates, setup instructions, and separate GitHub Actions workflows. The API adds HTTP smoke tests and an opt-in PostgreSQL integration test. The React JSX starter remains in place.

### Verification

- Vite production build and ESLint passed.
- Prisma schema validation and client generation passed.
- All four backend tests passed, including the HTTP readiness check through Prisma against a disposable local PostgreSQL 17 cluster.
- Prisma migration status reached that cluster and reported no migrations or migration history. Phase 1 has no business models or migration files. No migrations were applied and the configured Supabase database was untouched.
- Commands were invoked through installed CLI entry points using Node 26.13.1 because the current shell defaults to Node 18 and Node 24 was unavailable. Node 24 is configured in CI. GitHub Actions and Vercel remain unverified because the directories are not linked local Git checkouts and no deploy was requested.

## Phase 2 — Identity and employee administration

- Added a private `hrms` schema for accounts, roles, employees, departments, reporting history, clients, projects, assignments, and audit entries. Prisma migration `20261130000000_identity_directory` adds foreign keys, uniqueness, and assignment constraints.
- Added Supabase sign-in, invitation, recovery, profile access, and authenticator MFA in the React JSX portal. The API verifies tokens with Supabase and resolves application roles from PostgreSQL. Current direct reporting lines determine manager access.
- Added employee invitation and retry, profile editing, department and project assignment, manager assignment, system-admin role changes, and offboarding. Offboarding blocks API access immediately and retries a failed provider ban separately. Company SSO remains a configuration decision.
- Added the bootstrap script, private-schema and callback setup instructions, provider claim tests, and identity integration tests backed by isolated PostgreSQL and a stub Auth service.

### Verification

Used Node 26.13.1 to run the installed Prisma, Vite, ESLint, and Node test entry points. Prisma validation, generation, migration deployment, and migration status passed on disposable PostgreSQL 17. Frontend lint and production build passed. All six backend tests passed, including invitation retry, team access, privileged MFA, and deactivation. Hosted Auth configuration was incomplete, and a read-only Prisma probe through the configured pooler returned `EACCES`. Live Auth, pooler connectivity, and GitHub Actions remain unverified. No migration was applied to Supabase.

The npm registry rejected the SDK request in this environment. Phase 2 uses the documented Supabase Auth HTTP endpoints and retains the existing lockfiles.

Hosted identity acceptance requires applying the migration to the authorized development database, configuring Auth email and the callback, bootstrapping the first administrator, and running the invite, recovery, MFA, and offboarding flows with test accounts.

Tailwind CSS 4 is integrated into the frontend through its Vite plugin. The existing portal stylesheet uses Tailwind theme tokens and utilities. Frontend lint and the production build passed after the migration.

## Phases 3–8 — Workflow build for acceptance

- Added calendar and schedule administration, punch and break operations, audited corrections, daily updates, leave policies and ledger transactions, month-end timesheets, review and reopening.
- Added employee, manager, and HR portal navigation, scoped reports and downloads, audit and notifications, and historical XLSX staging, conflict preview, confirmation and reversal.
- Added account reactivation with a fresh password sign-in requirement and a checkpointed scheduler for drafts, reminders, accrual and carry-forward.
- Generated `20261201000000_workflows` against the schema of the isolated Phase 2 database and added PostgreSQL constraints for concurrent workflow invariants. No new migration was applied.

The owner asked to perform functional acceptance. Review [the walkthrough](ACCEPTANCE.md) and [workflow API](API_CONTRACT.md), apply migrations in the authorized test environment, and exercise the workflows with synthetic users and workbooks. Hosted Auth, pooler connectivity, scheduler setup, rollout, and the full pilot remain acceptance or deployment work.

Build checks passed with Node 26.13.1. These included frontend ESLint and Vite production build, Prisma schema validation and client generation, Express module loading, and JavaScript syntax checks for the scheduler and workbook fixture scripts. No functional tests were run in this phase.
