import { z } from "zod";
import { employeeScope, requireRole } from "../auth/identity.js";
import { addDays, approvedLeave, calendarDay, dateKey, datesBetween, dayOf, timezone, uuid } from "./shared.js";

const attendanceStates = ["working", "recorded", "notRecorded", "onLeave", "off"];
const pageSize = 12;
const filters = z.object({
  search: z.string().trim().max(100).default(""),
  department: z.union([uuid, z.literal("unassigned")]).optional(),
  status: z.enum(attendanceStates).optional(),
  page: z.coerce.number().int().min(1).default(1),
});

const rowKey = (employeeId, date) => `${employeeId}:${dateKey(date)}`;

export async function adminDashboard(req, res) {
  requireRole(req.identity, "HR_ADMIN");
  const { search, department, status, page } = filters.parse(req.query);
  const now = new Date();
  const today = dayOf(now);
  const workDate = dateKey(today);
  const month = workDate.slice(0, 7);
  const from = addDays(today, -6);
  const workDates = datesBetween(from, today);
  const scope = employeeScope(req.identity);
  const active = { AND: [scope, { user: { active: true }, startDate: { lte: today },
    OR: [{ endDate: null }, { endDate: { gte: today } }] }] };
  const daily = { employee: active, workDate: { gte: from, lte: today } };
  const reviewable = { employee: { AND: [scope, { userId: { not: req.identity.userId } }] } };

  const [employees, holidays, sessions, corrections, leaveSlots, tasks, sheets, pendingLeave, pendingCorrections, pendingTimesheets] =
    await Promise.all([
      req.db.employee.findMany({
        where: active, orderBy: [{ name: "asc" }, { id: "asc" }],
        select: { id: true, code: true, name: true, startDate: true, endDate: true, departmentId: true,
          department: { select: { name: true } },
          schedules: { where: { startsOn: { lte: today } }, orderBy: { startsOn: "desc" },
            select: { startsOn: true, schedule: { select: { minutes: true } } } },
        },
      }),
      req.db.holiday.findMany({ where: { date: { gte: from, lte: addDays(today, 29) } }, orderBy: { date: "asc" } }),
      req.db.attendanceSession.findMany({ where: daily, select: { employeeId: true, workDate: true, endedAt: true, resolvedAt: true } }),
      req.db.attendanceCorrection.findMany({ where: { ...daily, status: "APPROVED" }, distinct: ["employeeId", "workDate"],
        select: { employeeId: true, workDate: true } }),
      req.db.leaveSlot.findMany({
        where: { employee: active, date: { gte: from, lte: today }, request: { status: { in: approvedLeave } } },
        select: { employeeId: true, date: true },
      }),
      req.db.dailyTask.findMany({ where: { employee: active, workDate: today, deletedAt: null },
        distinct: ["employeeId"], select: { employeeId: true } }),
      req.db.timesheet.groupBy({ by: ["state"], where: { employee: active, month }, _count: { _all: true } }),
      req.db.leaveRequest.groupBy({ by: ["status"], where: { ...reviewable, status: { in: ["PENDING", "CANCEL_REQUESTED"] } },
        _count: { _all: true } }),
      req.db.attendanceCorrection.count({ where: { ...reviewable, status: "PENDING" } }),
      req.db.timesheet.count({ where: { ...reviewable, state: "SUBMITTED" } }),
    ]);

  const open = new Set();
  const recorded = new Set(corrections.map((row) => rowKey(row.employeeId, row.workDate)));
  for (const row of sessions) {
    const key = rowKey(row.employeeId, row.workDate);
    if (row.endedAt) recorded.add(key);
    else if (!row.resolvedAt) open.add(key);
  }
  const approvedHalves = new Map();
  for (const row of leaveSlots) {
    const key = rowKey(row.employeeId, row.date);
    approvedHalves.set(key, (approvedHalves.get(key) || 0) + 1);
  }
  const holidayNames = new Map(holidays.map((row) => [dateKey(row.date), row.name]));
  const updated = new Set(tasks.map(({ employeeId }) => employeeId));
  const attendance = Object.fromEntries(attendanceStates.map((state) => [state, 0]));
  const trend = workDates.map((date) => ({ workDate: dateKey(date), expected: 0, checkedIn: 0 }));
  const departments = new Map();
  const roster = [];
  let updatesExpected = 0;
  let updatesPosted = 0;

  for (const employee of employees) {
    for (const [index, date] of workDates.entries()) {
      const key = rowKey(employee.id, date);
      const working = open.has(key);
      const checkedIn = working || recorded.has(key);
      const calendar = calendarDay(employee, date, employee.schedules, holidayNames.get(dateKey(date)) ?? null, approvedHalves.get(key) || 0);
      const expected = calendar.requiredMinutes > 0;
      if (expected) {
        trend[index].expected++;
        if (checkedIn) trend[index].checkedIn++;
      }
      if (date < today) continue;

      const attendanceState = working ? "working" : checkedIn ? "recorded" : expected ? "notRecorded"
        : calendar.scheduledMinutes > 0 && calendar.leaveUnits >= 2 ? "onLeave" : "off";
      attendance[attendanceState]++;
      const id = employee.departmentId || "unassigned";
      const name = employee.department?.name || "Unassigned";
      const group = departments.get(id) || { id, name, employees: 0, expected: 0, checkedIn: 0 };
      group.employees++;
      const hasUpdate = updated.has(employee.id);
      if (expected) {
        group.expected++;
        if (checkedIn) group.checkedIn++;
        updatesExpected++;
        if (hasUpdate) updatesPosted++;
      }
      departments.set(id, group);
      roster.push({ employeeId: employee.id, code: employee.code, name: employee.name, departmentId: id, department: name,
        status: attendanceState, leaveUnits: calendar.leaveUnits, hasUpdate });
    }
  }

  const lookup = search.toLocaleLowerCase();
  const matching = roster.filter((row) => (!department || row.departmentId === department) && (!status || row.status === status)
    && (!lookup || row.name.toLocaleLowerCase().includes(lookup) || row.code.toLocaleLowerCase().includes(lookup)));
  const selectedPage = Math.min(page, Math.max(1, Math.ceil(matching.length / pageSize)));
  const start = (selectedPage - 1) * pageSize;
  const sheetCounts = Object.fromEntries(sheets.map(({ state, _count }) => [state, _count._all]));
  const leaveCounts = Object.fromEntries(pendingLeave.map(({ status, _count }) => [status, _count._all]));
  res.set("Cache-Control", "private, no-store");
  res.json({
    workDate, timezone, month, updatedAt: now.toISOString(), activeEmployees: employees.length, attendance, trend,
    workUpdates: { expected: updatesExpected, posted: updatesPosted },
    approvals: { leave: leaveCounts.PENDING || 0, cancellations: leaveCounts.CANCEL_REQUESTED || 0,
      corrections: pendingCorrections, timesheets: pendingTimesheets },
    timesheets: { approved: sheetCounts.APPROVED || 0, submitted: sheetCounts.SUBMITTED || 0,
      returned: sheetCounts.RETURNED || 0, draft: sheetCounts.DRAFT || 0,
      notStarted: employees.length - sheets.reduce((sum, item) => sum + item._count._all, 0) },
    holidays: holidays.filter(({ date }) => date >= today).map(({ date, name }) => ({ date: dateKey(date), name })),
    departments: [...departments.values()].sort((a, b) => a.name.localeCompare(b.name)),
    roster: { items: matching.slice(start, start + pageSize), total: matching.length, page: selectedPage, pageSize },
  });
}
