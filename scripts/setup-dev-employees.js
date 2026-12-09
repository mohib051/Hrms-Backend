import "dotenv/config";
import { randomUUID } from "node:crypto";
import { createAuthProvider } from "../src/auth/provider.js";
import { getDatabase } from "../src/database.js";
import { HttpError } from "../src/http-error.js";

const [projectRef, password, ...options] = process.argv.slice(2);
const listOnly = password === "--list";
const employeeOptions = options.filter((option) => option.startsWith("--employee="));
const employeeCode = employeeOptions[0]?.slice("--employee=".length).trim().toUpperCase();
const [mode, adminAuthUid, ...extraOptions] = options.filter((option) => !option.startsWith("--employee="));
const deny = (message) => new HttpError(409, "SETUP_BLOCKED", message);
const eligible = { active: true, roles: { some: { role: "EMPLOYEE" }, every: { role: "EMPLOYEE" } } };

function checkTarget() {
  if (process.env.NODE_ENV !== "development" || process.env.VERCEL) {
    throw deny("Use this command from a local development environment.");
  }
  if (!/^[a-z0-9]{20}$/.test(projectRef || "") || (mode && mode !== "--apply") || extraOptions.length
    || (listOnly && options.length)) {
    throw deny("Usage: node scripts/setup-dev-employees.js DEVELOPMENT_PROJECT_REF --list | PASSWORD [--employee=CODE] [--apply [ADMIN_AUTH_UID]]");
  }
  if (employeeOptions.length && (employeeOptions.length !== 1 || !/^[A-Z0-9][A-Z0-9_-]{0,31}$/.test(employeeCode))) {
    throw deny("Provide one valid employee code with --employee=CODE.");
  }
  const auth = URL.parse(process.env.SUPABASE_URL || "");
  const db = URL.parse(process.env.DATABASE_URL || "");
  const direct = db?.hostname === `db.${projectRef}.supabase.co`;
  const pooled = db?.hostname.endsWith(".pooler.supabase.com") && db.username.endsWith(`.${projectRef}`);
  if (auth?.origin !== `https://${projectRef}.supabase.co` || (!direct && !pooled)) {
    throw deny("The project reference must match both the configured Supabase Auth project and database.");
  }
  if (mode === "--apply" && (!password || password.length < 6 || Buffer.byteLength(password, "utf8") > 72)) {
    throw deny("Supply a development password of at least 6 characters and at most 72 UTF-8 bytes.");
  }
}

async function setPassword(db, provider, employeeId, actorId) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(4310202)`;
    const employee = await tx.employee.findFirst({
      where: { id: employeeId, user: eligible }, include: { user: true },
    });
    if (!employee) return false;
    const { user } = employee;
    // Read the provider's user directory without modifying its Auth tables.
    const identities = await tx.$queryRaw`
      SELECT id::text AS id FROM auth.users
      WHERE lower(email) = ${user.email.toLowerCase()} AND is_anonymous = false AND deleted_at IS NULL
      LIMIT 2
    `;
    if (identities.length > 1) throw deny("Multiple Auth users matched this employee.");
    let subject = identities[0]?.id;
    if (user.authSubject && subject !== user.authSubject) throw deny("The linked Auth UID does not match the work email.");
    if (subject) {
      const linked = await tx.appUser.findUnique({ where: { authSubject: subject }, select: { id: true } });
      if (linked && linked.id !== user.id) throw deny("The matching Auth UID is linked to a different HRMS user.");
      const authUser = await provider.getUser(subject);
      if (authUser.id !== subject || authUser.email?.toLowerCase() !== user.email.toLowerCase() || authUser.is_anonymous) {
        throw deny("Supabase Auth returned a different employee identity.");
      }
      await provider.setDevEmployeePassword(subject, password);
    } else {
      const created = await provider.createDevEmployee(user.email, password);
      if (!created.id || created.email?.toLowerCase() !== user.email.toLowerCase()) {
        throw deny("Supabase Auth did not return the newly created employee identity.");
      }
      subject = created.id;
    }
    const result = await tx.appUser.updateMany({
      where: { id: user.id, authSubject: user.authSubject, active: true },
      data: { authSubject: subject },
    });
    if (!result.count) throw deny("The HRMS account changed. Review it before running setup again.");
    await tx.auditLog.create({ data: { actorId, action: "DEV_EMPLOYEE_PASSWORD_SET", targetId: employee.id, requestId: randomUUID() } });
    return true;
  }, { timeout: 20_000 });
}

let db;
try {
  checkTarget();
  db = await getDatabase();
  const targets = await db.employee.findMany({
    where: { code: employeeCode, user: eligible }, select: { id: true, code: true }, orderBy: { code: "asc" },
  });
  if (employeeCode && !targets.length) {
    const record = await db.employee.findUnique({
      where: { code: employeeCode },
      select: { user: { select: { active: true } } },
    });
    if (!record) throw deny(`No employee has code ${employeeCode}. Use --list to see eligible codes.`);
    if (!record.user.active) throw deny(`Employee ${employeeCode} is inactive.`);
    throw deny(`Employee ${employeeCode} must have only the Employee role to use the dummy password.`);
  }
  if (listOnly) {
    if (!targets.length) console.log("No active Employee-only accounts found.");
    else for (const { code } of targets) console.log(code);
  } else if (mode !== "--apply") {
    console.log(`Preview: ${targets.length} active Employee-only account(s) would be updated. No changes made.`);
  } else if (!targets.length) {
    console.log("No active Employee-only accounts found.");
  } else {
    const admins = await db.appUser.findMany({
      where: { active: true, authSubject: adminAuthUid || { not: null }, roles: { some: { role: "SYSTEM_ADMIN" } } },
      select: { id: true }, take: 2,
    });
    if (admins.length !== 1) throw deny("Pass the Auth UID of an active HRMS system administrator after --apply.");
    const provider = createAuthProvider();
    let changed = 0;
    let failed = 0;
    for (const target of targets) {
      try {
        if (await setPassword(db, provider, target.id, admins[0].id)) changed++;
      } catch (error) {
        console.error(`${target.code}: ${error instanceof HttpError ? error.message : "Database operation failed."}`);
        failed++;
        if (["PASSWORD_REJECTED", "AUTH_UNAVAILABLE"].includes(error.code)) break;
      }
    }
    console.log(`Updated ${changed} of ${targets.length} employee account(s). Errors: ${failed}.`);
    if (failed) process.exitCode = 1;
  }
} catch (error) {
  console.error(error instanceof HttpError ? error.message : "Could not reach or query the configured development database.");
  process.exitCode = 1;
} finally {
  if (db) await db.$disconnect();
}
