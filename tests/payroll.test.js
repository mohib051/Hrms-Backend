import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import { createPayrollStorage } from "../src/work/payrollStorage.js";

function pdf(marker) {
  const contents = `%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n% ${marker}\n`;
  return Buffer.from(`${contents}xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \ntrailer\n<< /Root 1 0 R /Size 2 >>\nstartxref\n${contents.length}\n%%EOF\n`);
}

test("Supabase payroll upload signs an immutable, bucket-scoped path", async () => {
  const id = "sheet/revision.pdf";
  const path = `/object/upload/sign/hrms-payslips/${id}`;
  const storage = createPayrollStorage({ SUPABASE_URL: "https://example.test", SUPABASE_SECRET_KEY: "sb_secret_fixture" },
    async (url, options) => {
      assert.equal(url, `https://example.test/storage/v1${path}`);
      assert.equal(options.method, "POST");
      assert.equal(options.headers.apikey, "sb_secret_fixture");
      assert.equal(options.headers["x-upsert"], undefined);
      return Response.json({ url: `${path}?token=fixture` });
    });
  assert.equal(await storage.createUpload(id), `https://example.test/storage/v1${path}?token=fixture`);
});

test("payroll storage distinguishes setup errors from a network failure", async () => {
  const settings = { SUPABASE_URL: "https://example.test", SUPABASE_SECRET_KEY: "sb_secret_fixture" };
  const key = "sheet/revision.pdf";
  for (const [response, code] of [
    [Response.json({ statusCode: "404", message: "Bucket not found" }, { status: 400 }), "PAYROLL_BUCKET_MISSING"],
    [Response.json({ code: "AccessDenied" }, { status: 403 }), "PAYROLL_STORAGE_ACCESS_DENIED"],
    [Response.json({ url: "unexpected response" }), "PAYROLL_STORAGE_UNAVAILABLE"],
  ]) {
    const storage = createPayrollStorage(settings, async () => response);
    await assert.rejects(storage.createUpload(key), { status: 503, code });
  }
  const misconfigured = createPayrollStorage({ ...settings, SUPABASE_SECRET_KEY: "" });
  await assert.rejects(misconfigured.createUpload(key), { status: 503, code: "PAYROLL_STORAGE_NOT_CONFIGURED" });
  const offline = createPayrollStorage(settings, async () => { throw new Error("offline"); });
  await assert.rejects(offline.createUpload(key), { status: 503, code: "PAYROLL_STORAGE_UNAVAILABLE" });
});

const databaseUrl = process.env.HRMS_TEST_DATABASE_URL;
test("payroll publishes reviewed PDFs privately and retains the previous file until replacement", {
  skip: !databaseUrl && "Set HRMS_TEST_DATABASE_URL and apply migrations to the disposable database",
}, async (t) => {
  process.env.DATABASE_URL = databaseUrl;
  const { createApp } = await import("../index.js");
  const { getDatabase } = await import("../src/database.js");
  const { cleanupPayroll } = await import("../src/work/payroll.js");
  const { HttpError } = await import("../src/http-error.js");
  const db = await getDatabase();
  t.after(() => db.$disconnect());
  const prefix = randomUUID().slice(0, 8);
  const identities = new Map();
  for (const [name, roles, aal] of [
    ["admin", ["HR_ADMIN", "SYSTEM_ADMIN"], "aal2"], ["limited", ["HR_ADMIN"], "aal2"],
    ["manager", ["MANAGER"], "aal2"], ["low", ["HR_ADMIN", "SYSTEM_ADMIN"], "aal1"],
    ["first", ["EMPLOYEE"], "aal1"], ["second", ["EMPLOYEE"], "aal1"],
  ]) {
    const user = await db.appUser.create({ data: { email: `${prefix}-${name}@example.test`, authSubject: randomUUID(),
      roles: { create: roles.map((role) => ({ role })) } } });
    identities.set(name, { subject: user.authSubject, aal, userId: user.id });
    if (roles.includes("EMPLOYEE")) {
      const employee = await db.employee.create({ data: { userId: user.id, code: `${prefix}-${name}`.toUpperCase(), name,
        startDate: new Date("2020-01-01") } });
      identities.get(name).employee = employee;
    }
  }
  const objects = new Map();
  const storage = {
    createUpload: async (key) => `https://storage.example.test/${key}`,
    read: async (key) => {
      if (!objects.has(key)) throw new HttpError(409, "PAYSLIP_FILE_MISSING", "Upload is missing");
      return new Response(objects.get(key)).body;
    },
    remove: async (key) => objects.delete(key),
  };
  const app = createApp({ payrollStorage: storage, provider: { verify: (token) => identities.get(token) } });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const root = `http://127.0.0.1:${server.address().port}/api/v1/payroll`;
  const request = (path, { user = "admin", method = "GET", body } = {}) => fetch(root + path, {
    method, headers: { Authorization: `Bearer ${user}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const employee = identities.get("first").employee;
  const adminId = identities.get("admin").userId;
  const match = await request("/admin/matches", { method: "POST", body: { codes: [employee.code] } });
  assert.deepEqual((await match.json()).items.map(({ id }) => id), [employee.id]);
  for (const user of ["first", "manager", "limited", "low"]) assert.equal((await request("/admin", { user })).status, 403);

  async function start(content, { payMonth = "2026-01", replacesRevision = null, idempotencyKey = randomUUID() } = {}) {
    const body = { idempotencyKey, employeeId: employee.id, payMonth, byteSize: content.length, replacesRevision };
    const response = await request("/admin/uploads", { method: "POST", body });
    const data = await response.json();
    assert.equal(response.status, 201, data?.error?.message);
    return { ...data, body, key: new URL(data.uploadUrl).pathname.slice(1) };
  }
  const action = (id, verb) => request(`/admin/revisions/${id}/${verb}`, { method: "POST" });
  const read = (id, user = "first") => request(`/me/payslips/${id}/download`, { user });
  const original = pdf("original");
  const first = await start(original);
  assert.equal((await start(original, { idempotencyKey: first.id })).id, first.id);
  assert.equal((await request("/admin/uploads", { method: "POST", body: { ...first.body, idempotencyKey: randomUUID() } })).status, 409);
  assert.equal((await action(first.id, "publish")).status, 409);
  assert.deepEqual((await (await request("/me", { user: "first" })).json()).items, []);
  objects.set(first.key, original);
  assert.equal((await (await action(first.id, "verify")).json()).status, "READY");
  assert.equal((await read(first.payslipId)).status, 404);
  assert.equal((await action(first.id, "publish")).status, 200);
  assert.equal((await read(first.payslipId, "second")).status, 404);
  const downloaded = await read(first.payslipId);
  assert.equal(downloaded.headers.get("cache-control"), "private, no-store");
  assert.match(downloaded.headers.get("content-disposition"), /attachment/);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), original);

  const invalid = Buffer.from("not a PDF");
  const bad = await start(invalid, { replacesRevision: 1 });
  objects.set(bad.key, invalid);
  assert.equal((await action(bad.id, "verify")).status, 422);
  assert.equal((await action(bad.id, "discard")).status, 200);
  const replacement = pdf("corrected");
  const next = await start(replacement, { replacesRevision: 1 });
  objects.set(next.key, replacement);
  assert.equal((await action(next.id, "verify")).status, 200);
  assert.deepEqual(Buffer.from(await (await read(first.payslipId)).arrayBuffer()), original);
  assert.equal((await action(next.id, "publish")).status, 200);
  assert.equal((await action(next.id, "publish")).status, 200);
  assert.deepEqual(Buffer.from(await (await read(first.payslipId)).arrayBuffer()), replacement);
  const oldMonth = await start(original, { payMonth: "2025-12" });
  objects.set(oldMonth.key, original);
  assert.equal((await action(oldMonth.id, "verify")).status, 200);
  assert.equal((await action(oldMonth.id, "publish")).status, 200);
  const list = await (await request("/me?year=2025", { user: "first" })).json();
  assert.deepEqual(list.items.map(({ payMonth }) => payMonth), ["2025-12"]);
  assert.deepEqual(list.years, ["2026", "2025"]);
  await cleanupPayroll(db, storage, new Date(Date.now() + 4 * 60 * 60_000));
  assert.equal(objects.has(bad.key), false);
  assert.equal(objects.has(first.key), true);
  const audit = await db.auditLog.findMany({ where: { actorId: adminId, targetId: next.id } });
  assert.ok(audit.some(({ action }) => action === "PAYSLIP_REPLACED"));
});
