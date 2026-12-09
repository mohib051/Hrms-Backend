import "dotenv/config";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createAuthProvider } from "../src/auth/provider.js";
import { getDatabase } from "../src/database.js";
import { HttpError } from "../src/http-error.js";

const argumentsSchema = z.tuple([
  z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{0,31}$/),
  z.uuid(),
  z.uuid(),
]);

const args = argumentsSchema.safeParse(process.argv.slice(2));
const password = process.env.HRMS_DEV_EMPLOYEE_PASSWORD;
delete process.env.HRMS_DEV_EMPLOYEE_PASSWORD;

let db;
try {
  if (process.env.NODE_ENV !== "development" || process.env.VERCEL) {
    throw new HttpError(400, "DEVELOPMENT_REQUIRED", "Run this command from a local development environment.");
  }
  if (!args.success) {
    throw new HttpError(400, "INVALID_ARGUMENTS", "Usage: node scripts/setup-dev-employee.js EMPLOYEE_CODE EMPLOYEE_AUTH_UID ADMIN_AUTH_UID");
  }
  if (!password || password.length < 12 || Buffer.byteLength(password, "utf8") > 72) {
    throw new HttpError(400, "INVALID_PASSWORD", "Set HRMS_DEV_EMPLOYEE_PASSWORD to a password of at least 12 characters and no more than 72 UTF-8 bytes.");
  }

  const [code, employeeAuthUid, adminAuthUid] = args.data;
  const provider = createAuthProvider();
  db = await getDatabase();
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(4310202)`;
    const admin = await tx.appUser.findFirst({
      where: { authSubject: adminAuthUid, active: true, roles: { some: { role: "SYSTEM_ADMIN" } } },
      select: { id: true },
    });
    if (!admin) throw new HttpError(403, "ADMIN_REQUIRED", "Enter the Auth UID of an active HRMS system administrator.");

    const employee = await tx.employee.findUnique({
      where: { code },
      include: { user: { include: { roles: true } } },
    });
    if (!employee?.user.active || employee.user.roles.length !== 1 || employee.user.roles[0].role !== "EMPLOYEE") {
      throw new HttpError(403, "EMPLOYEE_REQUIRED", "Choose an active HRMS employee with only the Employee role.");
    }

    const { user } = employee;
    if (user.authSubject && user.authSubject !== employeeAuthUid) {
      throw new HttpError(409, "IDENTITY_MISMATCH", "This employee already has a different linked Auth UID.");
    }
    const linked = await tx.appUser.findUnique({ where: { authSubject: employeeAuthUid }, select: { id: true } });
    if (linked && linked.id !== user.id) {
      throw new HttpError(409, "IDENTITY_IN_USE", "That Auth UID is already linked to another HRMS account.");
    }
    const authUser = await provider.getUser(employeeAuthUid);
    if (authUser.id !== employeeAuthUid || authUser.is_anonymous
      || authUser.email?.toLowerCase() !== user.email.toLowerCase()) {
      throw new HttpError(409, "IDENTITY_MISMATCH", "The employee's Auth email must match their HRMS work email.");
    }

    await provider.setDevEmployeePassword(employeeAuthUid, password);
    const updated = await tx.appUser.updateMany({
      where: { id: user.id, authSubject: user.authSubject, active: true },
      data: { authSubject: employeeAuthUid },
    });
    if (!updated.count) {
      throw new HttpError(409, "ACCOUNT_CHANGED", "The HRMS record changed. Check the employee record and repeat setup.");
    }
    await tx.auditLog.create({
      data: {
        actorId: admin.id, action: "DEV_EMPLOYEE_PASSWORD_SET", targetId: employee.id, requestId: randomUUID(),
      },
    });
  }, { timeout: 20_000 });
  console.log("Employee linked. Sign in using the employee email and the password you entered.");
} catch (error) {
  console.error(error instanceof HttpError
    ? error.message
    : "Employee setup failed. Check the backend database connection and migration status.");
  process.exitCode = 1;
} finally {
  if (db) await db.$disconnect();
}
