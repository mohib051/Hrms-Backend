import { Router } from "express";
import { z } from "zod";
import { employeeScope, requireRole } from "../auth/identity.js";
import { HttpError } from "../http-error.js";
import {
  addDays, audit, calendar, checkEditable, conflict, dailyRows, date, dateKey, datesBetween,
  dayOf, instant, invalid, note, notify, own, scopedEmployee, timezone, uuid, withEmployee,
} from "./shared.js";

function span(req) {
  const through = date.optional().parse(req.query.through) || dayOf();
  const from = date.optional().parse(req.query.from) || addDays(through, -30);
  datesBetween(from, through);
  return { from, through };
}

const sessionOpen = (tx, employeeId) => tx.attendanceSession.findFirst({
  where: { employeeId, endedAt: null, resolvedAt: null }, include: { breaks: { where: { endedAt: null } } },
});

async function recordPunch(req, action) {
  const employeeId = own(req);
  const key = z.string().min(8).max(128).optional().parse(req.get("Idempotency-Key"));
  return withEmployee(req.db, employeeId, async (tx) => {
    const scope = { employeeId, action, key };
    if (key) {
      const receipt = await tx.commandReceipt.findUnique({ where: { employeeId_action_key: scope } });
      if (receipt) return receipt.response;
    }
    const now = new Date();
    const today = dayOf(now);
    const open = await sessionOpen(tx, employeeId);
    const workDate = open?.workDate || today;
    await checkEditable(tx, employeeId, workDate);
    let record;
    switch (action) {
      case "punch-in": {
        if (open) throw conflict("SESSION_OPEN", "An attendance session is already open");
        const employee = await tx.employee.findUniqueOrThrow({ where: { id: employeeId } });
        if (employee.startDate > today || (employee.endDate && employee.endDate < today)) {
          throw invalid("Attendance must fall within your employment period");
        }
        record = await tx.attendanceSession.create({ data: { employeeId, workDate, startedAt: now } });
        break;
      }
      case "punch-out":
        if (!open) throw conflict("NO_OPEN_SESSION", "There is no open attendance session");
        if (open.breaks.length) throw conflict("BREAK_OPEN", "End your break before punching out");
        record = await tx.attendanceSession.update({ where: { id: open.id }, data: { endedAt: now } });
        break;
      case "breaks/start":
        if (!open || open.breaks.length) throw conflict("BREAK_UNAVAILABLE", "An open session without a break is required");
        record = await tx.attendanceBreak.create({ data: { sessionId: open.id, startedAt: now } });
        break;
      case "breaks/end":
        if (!open?.breaks.length) throw conflict("NO_OPEN_BREAK", "There is no open break");
        record = await tx.attendanceBreak.update({ where: { id: open.breaks[0].id }, data: { endedAt: now } });
        break;
      default:
        throw new Error("Unknown attendance action");
    }
    const result = {
      id: record.id, sessionId: record.sessionId || record.id, workDate: dateKey(workDate), timestamp: now.toISOString(),
    };
    await audit(tx, req, action.replace("/", "_").toUpperCase().replace("-", "_"), record.id);
    if (key) await tx.commandReceipt.create({ data: { ...scope, response: result } });
    return result;
  });
}

async function validateCorrection(tx, employeeId, data) {
  const { workDate, startedAt, endedAt, sessionId } = data;
  if (endedAt <= startedAt || endedAt > new Date() || dayOf(startedAt).getTime() !== workDate.getTime()
    || endedAt - startedAt > 86_400_000) throw invalid("Use a valid past session of up to 24 hours beginning on the work date");
  const minDay = addDays(workDate, -2);
  const sessions = await tx.attendanceSession.findMany({
    where: { employeeId, workDate: { gte: minDay, lte: addDays(workDate, 2) } }, include: { breaks: true },
  });
  const target = sessions.find((session) => session.id === sessionId);
  if (sessionId && (!target || dateKey(target.workDate) !== dateKey(workDate))) throw invalid("Choose a session on the work date");
  if (target?.breaks.some((item) => !item.endedAt || item.startedAt < startedAt || item.endedAt > endedAt)) {
    throw invalid("The corrected period must contain all completed breaks");
  }
  const approved = await tx.attendanceCorrection.findMany({
    where: { employeeId, workDate: { gte: minDay, lte: addDays(workDate, 2) }, status: "APPROVED" },
    orderBy: { reviewedAt: "desc" },
  });
  const existing = sessions.filter(({ id }) => id !== sessionId)
    .map((session) => approved.find((item) => item.sessionId === session.id) || session)
    .concat(approved.filter((item) => !item.sessionId));
  if (existing.some((other) => startedAt < (other.endedAt || new Date()) && endedAt > other.startedAt)) {
    throw conflict("OVERLAPPING_ATTENDANCE", "The proposed period overlaps other attendance");
  }
}

export function createAttendance() {
  const router = Router();
  router.get("/attendance/today", async (req, res) => {
    const employee = await scopedEmployee(req);
    const now = new Date();
    const [row] = await dailyRows(req.db, employee, dayOf(now), dayOf(now), { tasks: true });
    const rawOpen = await sessionOpen(req.db, employee.id);
    const priorBreaks = rawOpen ? await req.db.attendanceBreak.findMany({
      where: { sessionId: rawOpen.id, endedAt: { not: null } },
    }) : [];
    const elapsedMs = rawOpen ? Math.max(0, (rawOpen.breaks[0]?.startedAt || now) - rawOpen.startedAt
      - priorBreaks.reduce((total, item) => total + (item.endedAt - item.startedAt), 0)) : 0;
    res.json({ ...row, serverTime: now, timezone, open: rawOpen, elapsedMs });
  });
  router.get("/attendance/history", async (req, res) => {
    const employee = await scopedEmployee(req);
    const { from, through } = span(req);
    res.json({ items: await dailyRows(req.db, employee, from, through), timezone });
  });
  for (const action of ["punch-in", "punch-out", "breaks/start", "breaks/end"]) {
    router.post(`/attendance/${action}`, async (req, res) => res.json(await recordPunch(req, action)));
  }

  router.get("/attendance/corrections", async (req, res) => {
    const status = z.enum(["PENDING", "APPROVED", "REJECTED", "RETURNED"]).optional().parse(req.query.status);
    const filterDates = status !== "PENDING" || req.query.from || req.query.through;
    const range = filterDates ? span(req) : null;
    const employee = req.query.employeeId ? await scopedEmployee(req) : null;
    const items = await req.db.attendanceCorrection.findMany({
      where: { employee: employee ? { id: employee.id } : employeeScope(req.identity), status,
        workDate: range ? { gte: range.from, lte: range.through } : undefined },
      include: { employee: { select: { name: true, code: true } } },
      orderBy: { createdAt: "desc" }, take: 100,
    });
    res.json({ items });
  });
  router.post("/attendance/corrections", async (req, res) => {
    const employee = await scopedEmployee(req, own(req));
    const data = z.object({
      workDate: date, sessionId: uuid.optional(), startedAt: instant, endedAt: instant, reason: note,
    }).strict().parse(req.body);
    if (data.workDate < employee.startDate || (employee.endDate && data.workDate > employee.endDate)) {
      throw invalid("Choose a work date within your employment period");
    }
    const request = await withEmployee(req.db, employee.id, async (tx) => {
      await checkEditable(tx, employee.id, data.workDate);
      await validateCorrection(tx, employee.id, data);
      const pending = await tx.attendanceCorrection.findFirst({
        where: { employeeId: employee.id, workDate: data.workDate, sessionId: data.sessionId ?? null, status: "PENDING" },
      });
      if (pending) throw conflict("CORRECTION_PENDING", "A correction is already pending");
      const created = await tx.attendanceCorrection.create({ data: { ...data, employeeId: employee.id } });
      await audit(tx, req, "ATTENDANCE_CORRECTION_REQUESTED", created.id);
      return created;
    });
    res.status(201).json(request);
  });
  router.post("/attendance/corrections/:id/review", async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { decision, reason } = z.object({
      decision: z.enum(["APPROVED", "REJECTED", "RETURNED"]), reason: note,
    }).strict().parse(req.body);
    const row = await req.db.attendanceCorrection.findUnique({ where: { id }, select: { employeeId: true } });
    if (!row) throw new HttpError(404, "NOT_FOUND", "Correction not found");
    const employee = await scopedEmployee(req, row.employeeId, true);
    const result = await withEmployee(req.db, employee.id, async (tx) => {
      const current = await tx.attendanceCorrection.findUniqueOrThrow({ where: { id } });
      if (current.status !== "PENDING") throw conflict("REQUEST_REVIEWED", "This request was already reviewed");
      if (decision === "APPROVED") {
        await checkEditable(tx, employee.id, current.workDate);
        await validateCorrection(tx, employee.id, current);
        if (current.sessionId) await tx.attendanceSession.updateMany({
          where: { id: current.sessionId, endedAt: null, resolvedAt: null },
          data: { resolvedAt: new Date() },
        });
      }
      const updated = await tx.attendanceCorrection.update({
        where: { id }, data: { status: decision, reviewerId: req.identity.userId, reviewNote: reason, reviewedAt: new Date() },
      });
      await audit(tx, req, `ATTENDANCE_CORRECTION_${decision}`, id);
      await notify(tx, employee.userId, `correction:${id}`, "CORRECTION", `Attendance correction ${decision.toLowerCase()}.`);
      return updated;
    });
    res.json(result);
  });

  router.get("/holidays", async (req, res) => {
    const { from, through } = span(req);
    res.json({ items: await req.db.holiday.findMany({ where: { date: { gte: from, lte: through } }, orderBy: { date: "asc" } }) });
  });
  router.post("/holidays", async (req, res) => {
    requireRole(req.identity, "HR_ADMIN");
    const data = z.object({ date, name: z.string().trim().min(1).max(120) }).strict().parse(req.body);
    const row = await req.db.$transaction(async (tx) => {
      const created = await tx.holiday.upsert({ where: { date: data.date }, create: data, update: { name: data.name } });
      await audit(tx, req, "HOLIDAY_SAVED", req.identity.userId);
      return created;
    });
    res.json(row);
  });
  router.delete("/holidays/:date", async (req, res) => {
    requireRole(req.identity, "HR_ADMIN");
    await req.db.$transaction(async (tx) => {
      await tx.holiday.delete({ where: { date: date.parse(req.params.date) } });
      await audit(tx, req, "HOLIDAY_REMOVED", req.identity.userId);
    });
    res.status(204).end();
  });
  router.get("/work-schedules", async (req, res) => {
    requireRole(req.identity, "HR_ADMIN");
    res.json({ items: await req.db.workSchedule.findMany({ orderBy: { name: "asc" }, take: 100 }) });
  });
  router.post("/work-schedules", async (req, res) => {
    requireRole(req.identity, "HR_ADMIN");
    const data = z.object({
      name: z.string().trim().min(1).max(120), minutes: z.array(z.number().int().min(0).max(1440)).length(7),
    }).strict().parse(req.body);
    const row = await req.db.$transaction(async (tx) => {
      const created = await tx.workSchedule.create({ data });
      await audit(tx, req, "SCHEDULE_CREATED", created.id);
      return created;
    });
    res.status(201).json(row);
  });
  router.put("/work-schedules/assignments/:employeeId", async (req, res) => {
    requireRole(req.identity, "HR_ADMIN");
    const employee = await scopedEmployee(req, req.params.employeeId);
    const data = z.object({ scheduleId: uuid, startsOn: date }).strict().parse(req.body);
    const row = await withEmployee(req.db, employee.id, async (tx) => {
      const where = { employeeId_startsOn: { employeeId: employee.id, startsOn: data.startsOn } };
      const saved = await tx.scheduleAssignment.upsert({
        where, create: { ...data, employeeId: employee.id }, update: { scheduleId: data.scheduleId },
      });
      await audit(tx, req, "SCHEDULE_ASSIGNED", saved.id);
      return saved;
    });
    res.json(row);
  });
  router.get("/calendar", async (req, res) => {
    const employee = await scopedEmployee(req);
    const { from, through } = span(req);
    res.json({ items: await calendar(req.db, employee, from, through), timezone });
  });
  return router;
}
