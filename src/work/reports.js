import { Router } from "express";
import { z } from "zod";
import { employeeScope, requireRole } from "../auth/identity.js";
import { HttpError } from "../http-error.js";
import { adminDashboard } from "./adminDashboard.js";
import { writeWorkbook } from "../spreadsheets/xlsx.js";
import { addDays, audit, dailyRows, date, dateKey, dayOf, invalid, month, monthRange, own, scopedEmployee, summarize, timezone, uuid } from "./shared.js";

function csv(rows) {
  return "\uFEFF" + rows.map((row) => row.map((value) => {
    let safe = String(value ?? "");
    if (typeof value === "string" && /^[\s\u0000-\u001f]*[=+\-@]/.test(safe)) safe = "'" + safe;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(",")).join("\r\n");
}

function periodQuery(req) {
  return month.optional().parse(req.query.month) || dateKey(dayOf()).slice(0, 7);
}

async function employees(req, { paginated = true } = {}) {
  const employeeId = uuid.optional().parse(req.query.employeeId);
  const departmentId = uuid.optional().parse(req.query.departmentId);
  const projectId = uuid.optional().parse(req.query.projectId);
  const clientId = uuid.optional().parse(req.query.clientId);
  const cursor = paginated ? uuid.optional().parse(req.query.cursor) : undefined;
  const items = await req.db.employee.findMany({
    where: { AND: [
      employeeScope(req.identity), ...(employeeId ? [{ id: employeeId }] : []),
      ...(departmentId ? [{ departmentId }] : []),
      ...(projectId || clientId ? [{ projects: { some: { projectId, endsAt: null, project: clientId ? { clientId } : undefined } } }] : []),
      ...(cursor ? [{ id: { gt: cursor } }] : []),
    ] },
    select: { id: true, code: true, name: true, startDate: true, endDate: true, user: { select: { active: true } } },
    orderBy: { id: "asc" }, take: 51,
  });
  return { items: items.slice(0, 50), nextCursor: items.length > 50 ? items[49].id : null };
}

async function aggregate(req, period, selection) {
  const { from, through } = monthRange(period);
  const today = dayOf();
  const source = z.enum(["ALL", "LIVE", "HISTORICAL_IMPORT"]).default("ALL").parse(req.query.source);
  const elapsedThrough = through < today ? through : today;
  const records = [];
  for (const employee of selection.items) {
    const rows = from > elapsedThrough ? [] : await dailyRows(req.db, employee, from, elapsedThrough, { tasks: true });
    const included = source === "ALL" ? rows : rows.filter((row) => row.source === source);
    records.push({
      id: employee.id, code: employee.code, name: employee.name, active: employee.user.active,
      totals: summarize(included),
      eligibilityDays: rows.filter(({ requiredMinutes }) => requiredMinutes > 0).length,
      updateDays: included.filter(({ actualMinutes, tasks, historicalActivity }) =>
        actualMinutes > 0 && (tasks.length > 0 || historicalActivity)).length,
      workedDays: included.filter(({ actualMinutes }) => actualMinutes > 0).length,
    });
  }
  return { items: records, nextCursor: selection.nextCursor, month: period, timezone, source, through: dateKey(elapsedThrough) };
}

function specialAccess(identity) {
  requireRole(identity, "HR_ADMIN", "SYSTEM_ADMIN");
  if (!identity.roles.includes("HR_ADMIN") || !identity.roles.includes("SYSTEM_ADMIN")) {
    throw new HttpError(403, "FORBIDDEN", "This action requires HR and system administration access");
  }
}

function notificationScope(identity) {
  return {
    recipientId: identity.userId,
    ...(!identity.privilegedSession || !identity.roles.includes("HR_ADMIN") ? { type: { not: "LEAVE_ADMIN" } } : {}),
  };
}

export function createReports() {
  const router = Router();
  router.get("/dashboard/admin/overview", adminDashboard);

  router.get("/dashboard/employee", async (req, res) => {
    const employee = await scopedEmployee(req, own(req));
    const today = dayOf();
    const { from } = monthRange(dateKey(today).slice(0, 7));
    const [rows, pending, unread] = await Promise.all([
      dailyRows(req.db, employee, from, today, { tasks: true }),
      req.db.leaveRequest.count({ where: { employeeId: employee.id, status: { in: ["PENDING", "CANCEL_REQUESTED"] } } }),
      req.db.notification.count({ where: { recipientId: req.identity.userId, readAt: null } }),
    ]);
    res.json({ employeeName: employee.name, today: rows.at(-1), totals: summarize(rows), pendingLeave: pending, unread, timezone });
  });

  for (const role of ["manager", "admin"]) router.get(`/dashboard/${role}`, async (req, res) => {
    requireRole(req.identity, role === "admin" ? "HR_ADMIN" : "MANAGER");
    const today = dayOf();
    const range = await employees(req);
    const records = await Promise.all(range.items.map(async (employee) => {
      const [row] = await dailyRows(req.db, employee, today, today);
      return { employeeId: employee.id, name: employee.name, code: employee.code, active: employee.user.active,
        scheduled: row.scheduledMinutes > 0, punched: row.sessions.length > 0,
        open: row.flags.includes("OPEN_ATTENDANCE"), leaveUnits: row.leaveUnits };
    }));
    const reviewed = { employee: employeeScope(req.identity) };
    const [leave, corrections, timesheets, activeEmployees] = await Promise.all([
      req.db.leaveRequest.count({ where: { ...reviewed, status: { in: ["PENDING", "CANCEL_REQUESTED"] } } }),
      req.db.attendanceCorrection.count({ where: { ...reviewed, status: "PENDING" } }),
      req.db.timesheet.count({ where: { ...reviewed, state: "SUBMITTED" } }),
      req.db.employee.count({ where: { AND: [employeeScope(req.identity), { user: { active: true } }] } }),
    ]);
    res.json({ workDate: dateKey(today), timezone, items: records, nextCursor: range.nextCursor,
      pending: { leave, corrections, timesheets }, activeEmployees });
  });

  router.get("/employees/:id/analytics", async (req, res) => {
    const employee = await scopedEmployee(req, req.params.id);
    res.json(await aggregate(req, periodQuery(req), { items: [{ ...employee, user: { active: true } }], nextCursor: null }));
  });
  for (const resource of ["attendance", "leaves", "timesheets"]) router.get(`/reports/${resource}`, async (req, res) => {
    const period = periodQuery(req);
    const format = z.enum(["json", "xlsx", "csv"]).default("json").parse(req.query.format);
    const selection = await employees(req);
    const scope = { employeeId: { in: selection.items.map(({ id }) => id) } };
    const result = resource === "attendance" ? await aggregate(req, period, selection) : {
      month: period, timezone, nextCursor: selection.nextCursor,
      items: resource === "leaves" ? await req.db.leaveRequest.groupBy({
        by: ["employeeId", "status"], where: { ...scope, from: { lte: monthRange(period).through },
          through: { gte: monthRange(period).from } }, _count: true,
      }) : await req.db.timesheet.findMany({ where: { ...scope, month: period },
        select: { employeeId: true, state: true, version: true } }),
    };
    const directory = new Map(selection.items.map(({ id, code, name }) => [id, { code, name }]));
    if (format === "json") {
      if (resource !== "attendance") {
        result.items = result.items.map((item) => ({ ...item, employee: directory.get(item.employeeId) }));
      }
      return res.json(result);
    }
    const rows = resource === "attendance" ? [
      ["Employee code", "Employee", "Actual minutes", "Required minutes", "Known days", "Eligible scheduled days", "Shortfall minutes", "Extra minutes"],
      ...result.items.map((item) => [item.code, item.name, item.totals.actualMinutes, item.totals.requiredMinutes,
        item.totals.knownDays, item.eligibilityDays, item.totals.shortfallMinutes, item.totals.extraMinutes]),
    ] : [
      ["Employee code", "Status", resource === "leaves" ? "Requests" : "Version"],
      ...result.items.map((item) => [directory.get(item.employeeId)?.code, item.status || item.state, item._count ?? item.version]),
    ];
    await audit(req.db, req, `REPORT_${resource.toUpperCase()}_EXPORTED`, req.identity.userId);
    if (selection.nextCursor) res.set("X-Next-Cursor", selection.nextCursor);
    res.set("Cache-Control", "private, no-store");
    res.attachment(`${resource}-${period}.${format}`);
    return res.send(format === "xlsx" ? writeWorkbook(rows) : csv(rows));
  });

  router.get("/notifications", async (req, res) => {
    const cursor = uuid.optional().parse(req.query.cursor);
    const scope = notificationScope(req.identity);
    if (cursor && !await req.db.notification.findFirst({ where: { id: cursor, ...scope }, select: { id: true } })) {
      throw new HttpError(404, "NOT_FOUND", "Notification not found");
    }
    const items = await req.db.notification.findMany({
      where: scope,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 51,
    });
    res.json({ items: items.slice(0, 50), nextCursor: items.length > 50 ? items[49].id : null });
  });
  router.patch("/notifications/:id/read", async (req, res) => {
    const id = uuid.parse(req.params.id);
    const scope = notificationScope(req.identity);
    const item = await req.db.notification.findFirst({ where: { id, ...scope } });
    if (!item) throw new HttpError(404, "NOT_FOUND", "Notification not found");
    if (!item.readAt) await req.db.notification.updateMany({
      where: { id, ...scope, readAt: null }, data: { readAt: new Date() },
    });
    res.status(204).end();
  });
  router.get("/audit-logs", async (req, res) => {
    specialAccess(req.identity);
    const cursor = uuid.optional().parse(req.query.cursor);
    const targetId = uuid.optional().parse(req.query.targetId);
    const search = z.string().trim().max(120).optional().parse(req.query.search);
    const from = date.optional().parse(req.query.from);
    const through = date.optional().parse(req.query.through);
    if (from && through && from > through) throw invalid("End date must be on or after the start date");
    const matchingId = uuid.safeParse(search);
    const items = await req.db.auditLog.findMany({
      where: {
        targetId, createdAt: from || through ? { gte: from, lt: through && addDays(through, 1) } : undefined,
        ...(search ? { OR: [
          { action: { contains: search.replaceAll(/\s+/g, "_"), mode: "insensitive" } },
          { actor: { email: { contains: search, mode: "insensitive" } } },
          { actor: { employee: { name: { contains: search, mode: "insensitive" } } } },
          ...(matchingId.success ? [{ actorId: matchingId.data }, { targetId: matchingId.data }, { requestId: matchingId.data }] : []),
        ] } : {}),
      },
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 51,
      include: { actor: { select: { email: true, employee: { select: { name: true, code: true } } } } },
    });
    res.json({ items: items.slice(0, 50), nextCursor: items.length > 50 ? items[49].id : null });
  });
  return router;
}
