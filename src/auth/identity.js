import { HttpError } from "../http-error.js";

const privileged = new Set(["MANAGER", "HR_ADMIN", "SYSTEM_ADMIN"]);
const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function hasPrivilegedSession(req, aal) {
  return aal === "aal2" || (
    process.env.NODE_ENV === "development"
    && process.env.HRMS_DEV_SKIP_MFA === "true"
    && !process.env.VERCEL
    && loopback.has(req.socket.remoteAddress)
    && loopback.has(req.socket.localAddress)
  );
}

export function authenticate({ getDb, provider }) {
  return async function loadIdentity(req, _res, next) {
    const token = /^Bearer ([^\s]+)$/i.exec(req.get("Authorization") || "")?.[1];
    if (!token) throw new HttpError(401, "AUTH_REQUIRED", "Sign in to continue");

    const identity = await provider.verify(token);
    const db = await getDb();
    const account = await db.appUser.findUnique({
      where: { authSubject: identity.subject },
      include: { roles: true, employee: true },
    });
    if (!account?.active) throw new HttpError(403, "ACCOUNT_DISABLED", "HRMS access is unavailable");
    if (account.loginAfter && (identity.signInAt || 0) * 1000 < account.loginAfter.getTime()) {
      throw new HttpError(401, "FRESH_LOGIN_REQUIRED", "Sign in again to continue");
    }

    const roles = account.roles.map(({ role }) => role);
    const privilegedSession = hasPrivilegedSession(req, identity.aal);
    req.db = db;
    req.identity = {
      userId: account.id,
      employeeId: account.employee?.id ?? null,
      email: account.email,
      roles,
      aal: identity.aal,
      privilegedSession,
      mfaRequired: !privilegedSession && roles.some((role) => privileged.has(role)),
      emailCodeOnboarding: process.env.HRMS_EMAIL_OTP_ONBOARDING === "true",
    };
    next();
  };
}

export function requireRole(identity, ...roles) {
  if (!roles.some((role) => identity.roles.includes(role))) {
    throw new HttpError(403, "FORBIDDEN", "You do not have permission for this action");
  }
  if (roles.some((role) => privileged.has(role) && identity.roles.includes(role))
    && !identity.privilegedSession) {
    throw new HttpError(403, "MFA_REQUIRED", "Complete multifactor authentication to continue");
  }
}

export function employeeScope(identity) {
  if (identity.privilegedSession && identity.roles.includes("HR_ADMIN")) return {};
  if (!identity.employeeId) return { userId: identity.userId };
  const own = { id: identity.employeeId };
  if (identity.privilegedSession && identity.roles.includes("MANAGER")) {
    return {
      OR: [own, { managers: { some: { managerId: identity.employeeId, endsAt: null } } }],
    };
  }
  return own;
}
