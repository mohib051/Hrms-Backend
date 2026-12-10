# HRMS API

Use Node 24 LTS. Run `npm ci` on a fresh checkout, `npm run build` to generate the Prisma client, and `npm run dev` to start Express on port 5000.

Copy `.env.example` to `.env`. Set `DATABASE_URL` to a development database and `FRONTEND_ORIGINS` to the exact browser origins. Set `DIRECT_URL` to an authorized direct or session-mode connection for migration commands. Keep database URLs server-side.

Run `npm test` for HTTP smoke tests. Set `HRMS_TEST_DATABASE_URL` to a disposable PostgreSQL database to include the real Prisma readiness check.

- `GET /api/v1/health/live` checks the HTTP server.
- `GET /api/v1/health/ready` probes PostgreSQL and returns 503 when unavailable.
- `GET /` retains the original health response.
- Versioned errors contain `error.code`, `error.message`, and `error.requestId`.

`server.js` starts the local listener. `index.js` exports the Express app. Prisma 7 uses the legacy JavaScript generator. Recheck generator availability before upgrading.

Run `npx prisma validate` to check the schema. Apply the reviewed identity migration with `npx prisma migrate deploy` against the authorized database named by `DIRECT_URL`. Use a separate disposable database for integration tests.

## Configure identity

1. In your Supabase project, enable the Email provider and disable public signup. Under **Authentication → Emails → Magic Link**, change the subject to **Your HRMS sign-in code** and use `<p>Your HRMS sign-in code is <strong>{{ .Token }}</strong>.</p>` for the content. Configure custom SMTP if codes must reach addresses outside your Supabase project team.
2. Set `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, and `AUTH_CALLBACK_URL` on the API. Set the corresponding public Supabase URL and publishable key in the frontend.
3. Apply the migration and create or invite the first administrator in Supabase Auth. After that account confirms its work email, run `node scripts/bootstrap-admin.js <auth-user-uuid>` with the development configuration. This one-time command creates the initial HR and system administrator and writes an audit record. The account must enroll and verify an authenticator before using its permissions.
4. Set `HRMS_EMAIL_OTP_ONBOARDING=true` in the backend and restart Express. Use the HR directory to provision employee accounts. Employees then enter their work email in HRMS, click **Send code**, and enter the code from their inbox. A system administrator assigns Manager or HR roles. HR can then assign a manager and projects to employees.

Existing invited users can request a code once their Auth account is linked. Use **Enable email-code sign-in** on the employee profile to prepare a linked account with an outstanding invitation. Keep the old callback URL allowlisted only while you are using legacy invitation or recovery links. Local Vite development also offers password sign-in when you need it to configure or debug email delivery.

For localhost development, set `NODE_ENV=development` and `HRMS_DEV_SKIP_MFA=true` in the backend environment. Restart Express to apply the setting. Privileged accounts can then use password sign-in on loopback connections. Outside that mode, HRMS requires MFA.

### Set up a test employee without email

1. Create the employee record in HRMS. In the development project's **Authentication → Users**, find the account with the same work email. If the account is missing, create it there. Copy its Auth UID and the Auth UID of the HRMS system administrator.
2. Run the following in PowerShell from the backend directory. Replace each example argument with the employee code, employee Auth UID, and administrator Auth UID in that order.

```powershell
$env:HRMS_DEV_EMPLOYEE_PASSWORD = [System.Net.NetworkCredential]::new('', (Read-Host 'Test employee password' -AsSecureString)).Password
try {
    node scripts/setup-dev-employee.js "EMP001" "EMPLOYEE-AUTH-UID" "ADMIN-AUTH-UID"
} finally {
    Remove-Item Env:HRMS_DEV_EMPLOYEE_PASSWORD
}
```

The command sets the password in Supabase Auth, confirms the employee email, and links the existing HRMS employee record. Sign in using that email and password. Use shared passwords only for synthetic test accounts in a development project.

To set a dummy password for the current active Employee-only accounts in a dedicated development project, preview and then apply the bulk command:

```powershell
node scripts/setup-dev-employees.js "DEVELOPMENT-PROJECT-REF" test123
node scripts/setup-dev-employees.js "DEVELOPMENT-PROJECT-REF" test123 --apply
```

Use the reference from your development Supabase project URL. If there is more than one system administrator, append the acting administrator's Auth UID after `--apply`. The command requires an Auth secret key and a development database connection that can read `auth.users`. Supabase applies the project's password rules. The command reports how many accounts were updated.

For an employee created after the bulk setup, run `node scripts/setup-dev-employees.js "DEVELOPMENT-PROJECT-REF" test123 --employee=EMP001 --apply`. Replace `EMP001` with their code. Each new invitation uses the normal Supabase invitation flow, so repeat this development setup for new test employees who need the dummy password.

Run `node scripts/setup-dev-employees.js "DEVELOPMENT-PROJECT-REF" --list` to see the eligible employee codes without changing passwords.

Keep the `hrms` schema outside the Supabase Data API exposed-schema list. Give the runtime role schema usage and only the table privileges needed by the API. Grant insert on `AuditLog` and reserve update and delete for database administration. Use an owner or migration role for DDL.

API deactivation takes effect immediately. The endpoint then asks Supabase to ban the linked account. If the provider step fails, the admin can retry it from the employee record. To handle a confirmed Supabase account created outside HRMS, verify its identity with a system administrator before linking it. HRMS never links a confirmed external account by email alone.

## Workflow setup

Configure `ORG_TIMEZONE`, `ORG_NAME`, and the attendance warning policy in `.env`. Use the admin portal for calendar, schedule, project, and leave setup. Run `npm run jobs:daily` with a configured scheduler URL and secret. The job creates prior-month drafts and deduplicates accrual, carry-forward, and reminder events.

See [the workflow API](docs/API_CONTRACT.md) and [the acceptance walkthrough](docs/ACCEPTANCE.md) for application and deployment checks.

### Salary & Payroll setup

1. Apply the payroll Prisma migration with `npx prisma migrate deploy`, then regenerate the client with `npm run build`. The Express database role needs read, insert, and update access to the new tables.
2. In the same Supabase project as `SUPABASE_URL`, apply [the payroll Storage policy](storage/payroll-policy.sql) in the SQL editor. Keep the `hrms` schema outside the exposed Data API schemas.
3. Run `node scripts/setup-payroll-storage.js` from the backend with the existing server-only `SUPABASE_SECRET_KEY`. The script creates or checks the private, PDF-only `hrms-payslips` bucket with a 5 MiB file limit.
4. Schedule `GET /api/v1/jobs/payroll-cleanup` with `Authorization: Bearer <CRON_SECRET>`. It removes abandoned pending uploads and discarded drafts after their upload URLs expire. If the response contains `more: true`, run another batch.
5. Verify in a development project with synthetic PDFs. Check direct Storage access with an employee token, upload from the deployed frontend, and download from two separate employee accounts. Confirm that only the owner can download and that an unpublished replacement leaves the previous version available.

The Payroll page requires both existing admin roles and the existing privileged-session check. Admins can upload up to 15 PDFs for a month and review the employee mapping before publishing. Name a PDF after an exact employee code for automatic matching, such as `EMP001.pdf`. Validation checks file size and PDF structure. Review the PDF contents before publishing.

If an upload returns HTTP 503, open the request’s **Response** tab for the error code. `DATABASE_SCHEMA_OUTDATED` means the payroll migration needs to run. `PAYROLL_BUCKET_MISSING` means the payroll Storage setup is incomplete. `PAYROLL_STORAGE_NOT_CONFIGURED` or `PAYROLL_STORAGE_ACCESS_DENIED` point to the backend configuration or Storage permissions. `PAYROLL_STORAGE_UNAVAILABLE` means the backend failed to reach Storage or received an unexpected response.
