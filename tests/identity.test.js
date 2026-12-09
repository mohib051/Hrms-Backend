import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";

const databaseUrl = process.env.HRMS_TEST_DATABASE_URL;
test("identity, invitations, scoped directory, MFA and offboarding", {
  skip: !databaseUrl && "Set HRMS_TEST_DATABASE_URL and apply the migration to the disposable database",
}, async (t) => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.HRMS_EMAIL_OTP_ONBOARDING = "false";
  const { createApp } = await import("../index.js");
  const { getDatabase } = await import("../src/database.js");
  const { HttpError } = await import("../src/http-error.js");
  const db = await getDatabase();
  t.after(() => db.$disconnect());
  const prefix = randomUUID().slice(0, 8);
  const identities = new Map();
  const invitations = new Map();
  let providerUnavailable = false;
  let banned = null;
  const provider = {
    verify(token) {
      const identity = identities.get(token);
      if (!identity) throw new HttpError(401, "INVALID_TOKEN", "Sign in again");
      return identity;
    },
    invite(email) {
      if (providerUnavailable) throw new HttpError(503, "AUTH_UNAVAILABLE", "Try again");
      const id = randomUUID();
      invitations.set(email, id);
      return { id };
    },
    createPasswordlessEmployee(email) {
      const id = randomUUID();
      invitations.set(email, id);
      return { id };
    },
    ban(subject) { banned = subject; },
  };
  async function person(label, roles) {
    const subject = randomUUID();
    identities.set(label, { subject, aal: "aal2" });
    identities.set(`${label}-aal1`, { subject, aal: "aal1" });
    return db.employee.create({
      data: {
        code: `${prefix}-${label}`, name: label, startDate: new Date("2026-01-01T00:00:00Z"),
        user: { create: {
          authSubject: subject, email: `${prefix}-${label}@example.test`,
          roles: { create: roles.map((role) => ({ role })) },
        } },
      },
    });
  }
  const hr = await person("hr", ["EMPLOYEE", "HR_ADMIN", "SYSTEM_ADMIN"]);
  const manager = await person("manager", ["EMPLOYEE", "MANAGER"]);
  const employee = await person("employee", ["EMPLOYEE"]);
  const outside = await person("outside", ["EMPLOYEE"]);
  identities.set("unlinked", { subject: randomUUID(), aal: "aal1" });
  const server = createApp({ provider }).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const root = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, token, method = "GET", body) {
    return fetch(`${root}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: JSON.stringify(body),
    });
  }
  assert.equal((await request("/auth/me")).status, 401);
  assert.equal((await request("/auth/me", "expired")).status, 401);
  assert.equal((await request("/auth/me", "unlinked")).status, 403);
  const who = await (await request("/auth/me", "employee")).json();
  assert.equal(who.employeeId, employee.id);
  assert.equal((await request(`/employees/${outside.id}`, "employee")).status, 404);
  assert.equal((await request(`/employees/${outside.id}`, "manager")).status, 404);
  assert.equal((await request("/departments", "hr-aal1")).status, 403);
  assert.equal((await request(`/employees/${outside.id}/roles`, "manager", "PUT", { additionalRoles: ["HR_ADMIN"] })).status, 403);
  assert.equal((await request(`/employees/${hr.id}/roles`, "hr", "PUT", { additionalRoles: ["HR_ADMIN"] })).status, 409);

  assert.equal((await request(`/employees/${employee.id}/manager`, "hr", "PUT", { managerId: manager.id })).status, 204);
  assert.equal((await request(`/employees/${employee.id}`, "manager-aal1")).status, 404);
  assert.equal((await request(`/employees/${employee.id}`, "manager")).status, 200);
  assert.equal((await request(`/employees/${manager.id}/manager`, "hr", "PUT", { managerId: manager.id })).status, 409);

  const inviteEmail = `${prefix}-invite@example.test`;
  providerUnavailable = true;
  const response = await request("/employees", "hr", "POST", {
    code: `${prefix}-new`, name: "Invitee", startDate: "2026-02-01", email: inviteEmail, departmentId: null,
  });
  assert.equal(response.status, 201);
  const invite = await response.json();
  assert.equal(invite.invitation, "PENDING");
  providerUnavailable = false;
  assert.equal((await request(`/employees/${invite.id}/invite`, "hr", "POST")).status, 200);
  const subject = invitations.get(inviteEmail);
  identities.set("invitee", { subject, aal: "aal1" });
  assert.equal((await request("/auth/me", "invitee")).status, 200);
  assert.equal((await request(`/employees/${invite.id}/deactivate`, "hr", "POST")).status, 200);
  assert.equal(banned, subject);
  assert.equal((await request("/auth/me", "invitee")).status, 403);
  assert.equal(await db.auditLog.count({ where: { targetId: invite.id } }), 3);

  const department = await db.department.create({ data: { name: `${prefix}-department` } });
  const assigned = await request("/employees", "hr", "POST", {
    code: `${prefix}-assigned`, name: "Assigned invitee", startDate: "2026-02-01",
    email: `${prefix}-assigned@example.test`, departmentId: department.id,
  });
  assert.equal(assigned.status, 201);
  const { id } = await assigned.json();
  const profile = await (await request(`/employees/${id}`, "hr")).json();
  assert.equal(profile.department.id, department.id);

  process.env.HRMS_EMAIL_OTP_ONBOARDING = "true";
  providerUnavailable = true;
  const otpEmail = `${prefix}-otp@example.test`;
  const otp = await request("/employees", "hr", "POST", {
    code: `${prefix}-otp`, name: "Email-code employee", startDate: "2026-02-01", email: otpEmail,
  });
  assert.equal(otp.status, 201);
  assert.equal((await otp.json()).invitation, "CODE_READY");
  identities.set("otp-employee", { subject: invitations.get(otpEmail), aal: "aal1" });
  assert.equal((await request("/auth/me", "otp-employee")).status, 200);
});
