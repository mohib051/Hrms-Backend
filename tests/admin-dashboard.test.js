import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";

const databaseUrl = process.env.HRMS_TEST_DATABASE_URL;
test("admin overview uses organization totals across roster pages and updates with attendance", {
  skip: !databaseUrl && "Set HRMS_TEST_DATABASE_URL and apply the migrations to the disposable database",
}, async (t) => {
  const now = new Date("2030-03-11T08:00:00Z");
  const workDate = new Date("2030-03-11T00:00:00Z");
  const nextDay = new Date("2030-03-12T00:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  process.env.DATABASE_URL = databaseUrl;
  const { createApp } = await import("../index.js");
  const { getDatabase } = await import("../src/database.js");
  const db = await getDatabase();
  t.after(() => db.$disconnect());
  const tag = randomUUID().slice(0, 8);
  const subjects = { admin: randomUUID(), employee: randomUUID() };
  const admin = await db.appUser.create({ data: {
    email: `${tag}-hr@example.test`, authSubject: subjects.admin,
    roles: { create: [{ role: "HR_ADMIN" }, { role: "SYSTEM_ADMIN" }] },
  } });
  const server = createApp({ provider: { verify: (token) => ({ subject: subjects[token], aal: "aal2" }) } }).listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  const root = `http://127.0.0.1:${server.address().port}/api/v1`;
  const api = (path, token = "admin") => fetch(`${root}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  const get = (query = "", token = "admin") => api(`/dashboard/admin/overview${query}`, token);
  const baselineResponse = await get();
  const baseline = await baselineResponse.json();
  assert.equal(baselineResponse.status, 200, baseline.error?.message);
  const department = await db.department.create({ data: { name: `${tag} Operations` } });
  const employees = [];
  for (let index = 0; index < 15; index++) {
    const code = `${tag}-${String(index).padStart(2, "0")}`;
    employees.push(await db.employee.create({ data: {
      code, name: `${code} Employee`, startDate: new Date("2030-03-01T00:00:00Z"), department: { connect: { id: department.id } },
      user: { create: { email: `${code}@example.test`, active: index < 14, authSubject: index === 0 ? subjects.employee : randomUUID(),
        roles: { create: { role: "EMPLOYEE" } } } },
    } }));
  }
  const [working, recorded, onLeave, offSchedule] = employees;
  const shift = await db.attendanceSession.create({ data: { employeeId: working.id, workDate, startedAt: now } });
  await db.attendanceCorrection.create({ data: { employeeId: recorded.id, workDate, startedAt: now,
    endedAt: new Date("2030-03-11T09:00:00Z"), status: "APPROVED", reason: "Verified shift" } });
  const type = await db.leaveType.create({ data: { code: tag, name: `${tag} leave`, balanceRequired: false } });
  await db.leaveRequest.create({ data: { employeeId: onLeave.id, leaveTypeId: type.id, from: workDate, through: workDate,
    status: "APPROVED", reason: "Scheduled leave",
    days: { createMany: { data: [1, 2].map((half) => ({ employeeId: onLeave.id, date: workDate, half })) } } } });
  await db.leaveRequest.create({ data: { employeeId: working.id, leaveTypeId: type.id, from: nextDay, through: nextDay, reason: "Pending leave" } });
  const schedule = await db.workSchedule.create({ data: { name: `${tag} Flexible`, minutes: [0, 0, 480, 480, 480, 480, 0] } });
  await db.scheduleAssignment.create({ data: { employeeId: offSchedule.id, startsOn: workDate, scheduleId: schedule.id } });
  await db.dailyTask.create({ data: { employeeId: working.id, workDate, title: "Completed update", status: "COMPLETED" } });
  await db.timesheet.create({ data: { employeeId: working.id, month: "2030-03", state: "SUBMITTED", version: 1 } });
  await db.holiday.upsert({ where: { date: nextDay }, create: { date: nextDay, name: "Test holiday" }, update: {} });

  assert.equal((await get("", "employee")).status, 403);
  const response = await get(`?department=${department.id}`);
  const report = await response.json();
  assert.equal(response.status, 200, report.error?.message);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(report.activeEmployees, baseline.activeEmployees + 14);
  assert.equal(report.attendance.working, baseline.attendance.working + 1);
  assert.equal(report.attendance.recorded, baseline.attendance.recorded + 1);
  assert.equal(report.attendance.onLeave, baseline.attendance.onLeave + 1);
  assert.equal(report.attendance.off, baseline.attendance.off + 1);
  assert.deepEqual(report.departments.find(({ id }) => id === department.id),
    { id: department.id, name: department.name, employees: 14, expected: 12, checkedIn: 2 });
  assert.equal(report.trend.at(-1).expected, baseline.trend.at(-1).expected + 12);
  assert.equal(report.trend.at(-1).checkedIn, baseline.trend.at(-1).checkedIn + 2);
  assert.equal(report.workUpdates.posted, baseline.workUpdates.posted + 1);
  assert.equal(report.approvals.leave, baseline.approvals.leave + 1);
  assert.equal(report.approvals.timesheets, baseline.approvals.timesheets + 1);
  assert.equal(report.timesheets.notStarted, baseline.timesheets.notStarted + 13);
  assert.ok(report.holidays.some(({ date }) => date === "2030-03-12"));
  assert.equal(report.roster.total, 14);
  assert.equal(report.roster.items.length, 12);
  const pageTwo = await (await get(`?department=${department.id}&page=2`)).json();
  assert.equal(pageTwo.roster.items.length, 2);
  assert.deepEqual(pageTwo.attendance, report.attendance);
  const search = await (await get(`?search=${working.code}&status=working`)).json();
  assert.deepEqual(search.roster.items.map(({ employeeId }) => employeeId), [working.id]);

  await db.attendanceSession.update({ where: { id: shift.id }, data: { endedAt: new Date("2030-03-11T09:00:00Z") } });
  const refreshed = await (await get(`?search=${working.code}&status=recorded`)).json();
  assert.deepEqual(refreshed.roster.items.map(({ employeeId }) => employeeId), [working.id]);
  assert.equal(refreshed.attendance.working, baseline.attendance.working);

  const filteredDirectory = await (await api(`/employees?departmentId=${department.id}&active=false&search=example.test`)).json();
  assert.deepEqual(filteredDirectory.items.map(({ id }) => id), [employees.at(-1).id]);
  const leave = await (await api(`/leaves/requests?employeeId=${onLeave.id}&from=2030-03-11&through=2030-03-11`)).json();
  assert.equal(leave.items.length, 1);
  const nextMonth = await (await api(`/leaves/requests?employeeId=${onLeave.id}&from=2030-04-01&through=2030-04-30`)).json();
  assert.equal(nextMonth.items.length, 0);
  const timesheets = await (await api(`/reports/timesheets?employeeId=${working.id}&month=2030-03`)).json();
  assert.deepEqual(timesheets.items[0].employee, { code: working.code, name: working.name });

  const ignored = new Date("2030-03-10T08:00:00Z");
  await db.auditLog.createMany({ data: Array.from({ length: 52 }, (_, index) => ({
    actorId: admin.id, action: `ADMIN_REVIEW_${tag}`, targetId: working.id, requestId: randomUUID(),
    createdAt: index === 51 ? ignored : now,
  })) });
  assert.equal((await api("/audit-logs", "employee")).status, 403);
  const filters = new URLSearchParams({ search: `admin review ${tag}`, from: "2030-03-11", through: "2030-03-11" });
  const events = await (await api(`/audit-logs?${filters}`)).json();
  assert.equal(events.items.length, 50);
  assert.equal(events.items[0].actor.email, admin.email);
  filters.set("cursor", events.nextCursor);
  const later = await (await api(`/audit-logs?${filters}`)).json();
  assert.equal(later.items.length, 1);
  assert.ok(events.items.every(({ id }) => id !== later.items[0].id));
});
