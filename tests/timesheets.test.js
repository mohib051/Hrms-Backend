import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";

const databaseUrl = process.env.HRMS_TEST_DATABASE_URL;
test("timesheets can be revised before month-end and reviewers see only submitted versions", {
  skip: !databaseUrl && "Set HRMS_TEST_DATABASE_URL and apply the migrations to the disposable database",
}, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-26T09:00:00Z") });
  process.env.DATABASE_URL = databaseUrl;
  const { createApp } = await import("../index.js");
  const { getDatabase } = await import("../src/database.js");
  const db = await getDatabase();
  t.after(() => db.$disconnect());
  const identities = new Map();
  const prefix = randomUUID().slice(0, 8);
  for (const [name, role] of [["employee", "EMPLOYEE"], ["reviewer", "HR_ADMIN"], ["outsider", "EMPLOYEE"]]) {
    const subject = randomUUID();
    identities.set(name, { subject, aal: "aal2" });
    await db.employee.create({ data: {
      code: `${prefix}-${name}`, name, startDate: new Date("2026-12-01T00:00:00Z"),
      user: { create: { authSubject: subject, email: `${prefix}-${name}@example.test`, roles: { create: { role } } } },
    } });
  }

  const provider = { verify: (token) => identities.get(token) };
  const server = createApp({ provider }).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const root = `http://127.0.0.1:${server.address().port}/api/v1`;
  async function request(path, method = "GET", body, token = "employee", expected = 200) {
    const response = await fetch(`${root}${path}`, {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const result = response.headers.get("Content-Type").includes("application/json")
      ? await response.json() : Buffer.from(await response.arrayBuffer());
    assert.equal(response.status, expected, result?.error?.message);
    return result;
  }

  const month = "2026-12";
  const monthPath = `/timesheets/mine?month=${month}`;
  const rowFor = (sheet, date) => sheet.report.rows.find((row) => row.workDate === date);
  await request("/daily-tasks", "POST", { workDate: "2026-12-24", title: "Imported task", status: "COMPLETED" }, "employee", 201);
  const preview = await request(monthPath);
  assert.equal(preview.id, null);
  assert.equal(rowFor(preview, "2026-12-24").taskText, "Imported task");
  assert.equal(rowFor(preview, "2026-12-28").totalMinutes, 480);
  for (const weekend of ["2026-12-26", "2026-12-27"]) {
    const { taskText, totalMinutes, comments } = rowFor(preview, weekend);
    assert.deepEqual({ taskText, totalMinutes, comments }, { taskText: "Weekend", totalMinutes: 0, comments: "Weekend holiday" });
  }

  const { id } = await request("/timesheets/generate", "POST", { month });
  const path = `/timesheets/${id}`;
  const reviewPath = `${path}?view=submitted`;
  const queuePath = `/timesheets?month=${month}&view=submitted&state=SUBMITTED`;
  await request(path, "GET", undefined, "reviewer", 404);
  await request(reviewPath, "GET", undefined, "employee", 404);
  await request(`${path}/export`, "GET", undefined, "reviewer", 404);
  const draft = {
    expectedVersion: 0, expectedDraftVersion: 0,
    rows: [
      { workDate: "2026-12-28", taskText: "Planned task", totalMinutes: 375, comments: "Confirm in the next sprint" },
      { workDate: "2026-12-27", taskText: "Weekend support", totalMinutes: 150, comments: "Covered the support queue" },
    ],
  };
  await request(`${path}/draft`, "PATCH", draft, "outsider", 404);
  await request(`${path}/draft`, "PATCH", { ...draft, rows: [{ workDate: "2027-01-01", totalMinutes: 0 }] }, "employee", 422);
  const saved = await request(`${path}/draft`, "PATCH", draft);
  assert.equal(saved.draftVersion, 1);
  const reloaded = await request(monthPath);
  assert.equal(rowFor(reloaded, "2026-12-28").comments, draft.rows[0].comments);
  const { workDate, taskText, totalMinutes, comments } = rowFor(reloaded, "2026-12-27");
  assert.deepEqual({ workDate, taskText, totalMinutes, comments }, draft.rows[1]);
  assert.equal((await request(`${path}/draft`, "PATCH", draft, "employee", 409)).error.code, "STALE_TIMESHEET");

  await request("/attendance/punch-in", "POST");
  const submission = { expectedVersion: 0, expectedDraftVersion: 1,
    rows: [{ workDate: "2026-12-31", taskText: "Month-end handoff", totalMinutes: 420 }] };
  const submitted = await request(`${path}/submit`, "POST", submission);
  assert.equal(submitted.state, "SUBMITTED");
  assert.equal(rowFor(submitted, "2026-12-28").totalMinutes, 375);
  assert.equal(rowFor(submitted, "2026-12-31").taskText, "Month-end handoff");
  await request(`${path}/draft`, "PATCH", draft, "employee", 409);
  t.mock.timers.tick(60 * 60_000);
  await request("/attendance/punch-out", "POST");
  assert.deepEqual((await request(path, "GET", undefined, "reviewer")).report, submitted.report);
  assert.ok((await request(queuePath, "GET", undefined, "reviewer")).items.some((sheet) => sheet.id === id));
  await request(`${path}/withdraw`, "POST", { expectedVersion: 1 }, "reviewer", 404);
  const withdrawn = await request(`${path}/withdraw`, "POST", { expectedVersion: 1 });
  assert.equal(withdrawn.state, "DRAFT");
  assert.ok(!(await request(queuePath, "GET", undefined, "reviewer")).items.some((sheet) => sheet.id === id));
  await request(`${path}/review`, "POST", { expectedVersion: 1, decision: "APPROVED" }, "reviewer", 409);
  await request("/daily-tasks", "POST", { workDate: "2026-12-24", title: "Late work update", status: "COMPLETED" }, "employee", 201);
  const revised = await request(`${path}/draft`, "PATCH", { expectedVersion: 1, expectedDraftVersion: 1,
    rows: [{ workDate: "2026-12-31", taskText: "Revised handoff", totalMinutes: 360 }] });
  assert.equal(rowFor(revised, "2026-12-31").taskText, "Revised handoff");
  assert.match(rowFor(await request(monthPath), "2026-12-24").taskText, /Late work update/);
  assert.deepEqual((await request(path, "GET", undefined, "reviewer")).report, submitted.report);
  assert.deepEqual((await request(reviewPath)).report, submitted.report);
  const reviewExport = await request(`${path}/export`, "GET", undefined, "reviewer");
  assert.ok(reviewExport.includes("Month-end handoff"));
  assert.ok(!reviewExport.includes("Revised handoff"));

  const second = await request(`${path}/submit`, "POST", { expectedVersion: 1, expectedDraftVersion: 2 });
  assert.equal(second.version, 2);
  assert.equal(rowFor(await request(reviewPath, "GET", undefined, "reviewer"), "2026-12-31").taskText, "Revised handoff");
  await request(`${path}/review`, "POST", { expectedVersion: 1, decision: "APPROVED" }, "reviewer", 409);
  const returned = await request(`${path}/review`, "POST", { expectedVersion: 2, decision: "RETURNED", reason: "Review hours" }, "reviewer");
  assert.equal(returned.state, "RETURNED");
  const third = await request(`${path}/submit`, "POST", { expectedVersion: 2, expectedDraftVersion: 2 });
  assert.equal(third.version, 3);
  const decision = await request(`${path}/review`, "POST", { expectedVersion: 3, decision: "APPROVED" }, "reviewer");
  assert.equal(decision.state, "APPROVED");
  await request(`${path}/withdraw`, "POST", { expectedVersion: 3 }, "employee", 409);
  await request(`${path}/draft`, "PATCH", { expectedVersion: 3, expectedDraftVersion: 2,
    rows: [{ workDate: "2026-12-31", taskText: "Attempted edit after approval" }] }, "employee", 409);
  await request(`${path}/submit`, "POST", { expectedVersion: 3, expectedDraftVersion: 2 }, "employee", 409);
  assert.equal((await request(monthPath)).state, "APPROVED");
  const excel = await request(`${path}/export`);
  assert.ok(excel.includes("Revised handoff"));
  assert.ok(excel.includes("Confirm in the next sprint"));
});
