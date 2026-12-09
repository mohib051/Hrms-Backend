# HRMS acceptance walkthrough

Use an isolated PostgreSQL database and a Supabase development Auth project. Create synthetic employees and workbooks for the walkthrough. Verify the results in both the browser and API before using real records.

## Start the build

- Use Node 24 LTS in both projects. Run `npm ci` on fresh checkouts.
- Configure the backend and frontend environment files from their examples. Use the migration connection in `DIRECT_URL` and the pooled runtime connection in `DATABASE_URL`.
- On the authorized test database, run `npx prisma migrate deploy` and `npm run build` from the backend. Start Express with `npm run dev` and Vite with `npm run dev` from the frontend. Check `/api/v1/health/ready` on Express.
- Follow the backend README to configure the Auth redirect, bootstrap the first HR/system administrator, and test with separate HR, manager, and employee users. Use test mailboxes. Enroll privileged users in MFA.
- Set the organization time zone, applicable schedules and holidays, leave types, entitlements, and starting balances. Development defaults are Asia/Kolkata, Monday–Friday, and 480 minutes. A session spanning midnight stays with its start date and is flagged.

## Verify the workflows

Create the synthetic April workbook with `node scripts/create-acceptance-workbook.js synthetic-april.xlsx`. Use an employee with a start date on or before April 1, 2026 and register April 14 as a holiday.

| Area | Walkthrough |
|---|---|
| Identity | Test invitations, password recovery, sign-in, TOTP, role changes, direct-report scoping, and denied access to an unrelated employee. Deactivate and restore a synthetic employee. Verify that a pre-deactivation session stays denied after restore and that a fresh password sign-in works. |
| Attendance | Punch in, start and end an unpaid break, add a work update, and punch out. Retry a punch with the same idempotency key and try two simultaneous punch-ins. Verify a short day, a forgotten punch-out, and an overnight session. Approve a correction and check that the raw punch remains intact. |
| Leave | Set a starting balance, request full- and half-day leave, and approve from a reviewer account. Verify target minutes, no overlap, no concurrent overdraft, and one reversal on approved cancellation. Exercise a range spanning December and January. |
| Timesheets | Submit before month-end, withdraw the pending submission, edit the draft, and confirm the reviewer still sees the previous submission. Resubmit and verify the revised version enters the approval queue. Verify stale approvals fail and prior versions retain their tasks, hours, and comments in Excel. |
| Reports | Reconcile attendance totals to work dates. Verify the coverage denominator, current team boundaries, and scope of Excel and CSV downloads. Simulate a dataset containing live and historical attendance on adjacent days. |
| Historical XLSX | Stage the synthetic April scenario. Check 172 source hours, the weekend work, half-day claim, four omitted activities, and invalid signature period. Try a variant with a blank hour cell and confirm blank versus zero. Exclude conflicts, confirm, retry the file, and reverse an eligible batch. Verify that imports do not create punch timestamps or leave debits. |
| Operations | Set a scheduler secret and run `npm run jobs:daily`. Check that repeat runs do not duplicate leave credits, drafts, or reminders. Rehearse backups and restoration, and repeat the workflow for desktop and mobile layouts. |

## Deployment settings and design limits

- Deploy the Vite SPA and Express API independently. Keep the private `hrms` schema out of the Supabase Data API. Use restricted runtime grants, a separate migration role, explicit API CORS origins, HTTPS, and production secrets held by the backend.
- Set `HRMS_JOB_URL` to the HTTPS `/api/v1/jobs/daily` endpoint. The daily runner advances a database checkpoint in batches. Schedule the runner externally and retry failed attempts on the same organization-local day. No scheduler or cloud resources are provisioned by the build.
- Schedules are employee-effective-dated and holidays apply across the organization. Leave supports manual, annual, and monthly credits, capped carry-forward, and HR ledger adjustments. Confirm policy values, choose year boundaries for accrual-mode changes, and use audited adjustments for retroactive entitlement changes.
- Import stages one bounded, single-employee/month XLSX at a time. Columns are recognized by their headers. The original file hash, filename, and row provenance are retained. The source workbook bytes are discarded after parsing. Unsupported layouts, macro workbooks, and ambiguous input require a reviewed conversion before staging.
- Exports use a template-compatible five-column layout, with digital approval metadata and stored snapshot values. Compare the layout with the sanitized reference workbook before rollout.
- Privileged MFA, live email delivery, pooler connectivity, the new migration on the target database, the reference workbook, and the full pilot are acceptance work. Keep production migration and deployment separate from the walkthrough.
