import { z } from "zod";
import { employeeScope } from "../auth/identity.js";
import { HttpError } from "../http-error.js";

export const uuid = z.uuid();
export const date = z.iso.date().transform((value) => new Date(`${value}T00:00:00Z`));
export const month = z.string().regex(/^20\d{2}-(0[1-9]|1[0-2])$/);
export const instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value));
export const note = z.string().trim().min(1).max(2000);
export const timezone = process.env.ORG_TIMEZONE || "Asia/Kolkata";
const formatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
});

export function dayOf(time = new Date()) {
  const fields = Object.fromEntries(formatter.formatToParts(time).map(({ type, value }) => [type, value]));
  return date.parse(`${fields.year}-${fields.month}-${fields.day}`);
}

export const dateKey = (value) => value.toISOString().slice(0, 10);
export const yearOf = (value) => value.getUTCFullYear();
export const addDays = (value, days) => new Date(value.getTime() + days * 86_400_000);
export const conflict = (code, message) => new HttpError(409, code, message);
export const invalid = (message) => new HttpError(422, "INVALID_INPUT", message);

export function datesBetween(from, through, limit = 93) {
  const count = Math.round((through - from) / 86_400_000) + 1;
  if (count < 1 || count > limit) throw invalid(`Choose a range of up to ${limit} days`);
  return Array.from({ length: count }, (_, index) => addDays(from, index));
}

export function monthRange(value) {
  const from = date.parse(`${value}-01`);
  return { from, through: new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 0)) };
}

export function own(req) {
  if (!req.identity.employeeId) throw new HttpError(403, "EMPLOYEE_REQUIRED", "An employee profile is required");
  return req.identity.employeeId;
}

export async function scopedEmployee(req, raw = req.query.employeeId, reviewer = false) {
  const id = raw == null ? own(req) : uuid.parse(raw);
  const employee = await req.db.employee.findFirst({
    where: { AND: [{ id }, employeeScope(req.identity)] },
    select: { id: true, userId: true, startDate: true, endDate: true, code: true, name: true, designation: true },
  });
  if (!employee) throw new HttpError(404, "NOT_FOUND", "Employee not found");
  if (reviewer && (employee.userId === req.identity.userId || !req.identity.privilegedSession
    || !req.identity.roles.some((role) => ["MANAGER", "HR_ADMIN"].includes(role)))) {
    throw new HttpError(403, "FORBIDDEN", "An authorized reviewer must complete this action");
  }
  return employee;
}

export function withEmployee(db, employeeId, operation) {
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${employeeId}, 800))`;
    return operation(tx);
  });
}

export async function checkEditable(tx, employeeId, workDate) {
  const sheet = await tx.timesheet.findUnique({
    where: { employeeId_month: { employeeId, month: dateKey(workDate).slice(0, 7) } },
    select: { id: true, state: true, version: true },
  });
  if (["SUBMITTED", "APPROVED"].includes(sheet?.state)) {
    const revision = await tx.timesheetRevision.findUnique({
      where: { timesheetId_version: { timesheetId: sheet.id, version: sheet.version } },
      select: { snapshot: true },
    });
    // The submitted grid is frozen independently of attendance, leave, and work updates.
    if (revision?.snapshot?.totals?.totalMinutes !== undefined) return;
    throw conflict("TIMESHEET_LOCKED", "Return or reopen the timesheet before changing this date");
  }
}

export function audit(tx, req, action, targetId) {
  return tx.auditLog.create({ data: {
    actorId: req.identity.userId, action, targetId, requestId: req.id,
  } });
}

export function notify(tx, recipientId, key, type, message) {
  return tx.notification.upsert({
    where: { key }, update: {}, create: { key, recipientId, type, message },
  });
}

export const approvedLeave = ["APPROVED", "CANCEL_REQUESTED"];
const defaultSchedule = [0, 480, 480, 480, 480, 480, 0];

export function calendarDay(employee, day, assignments, holiday, leaveUnits) {
  const schedule = assignments.find((assignment) => assignment.startsOn <= day)?.schedule;
  const outOfEmployment = day < employee.startDate || (employee.endDate && day > employee.endDate);
  const scheduledMinutes = holiday || outOfEmployment ? 0 : (schedule?.minutes || defaultSchedule)[day.getUTCDay()];
  return {
    workDate: dateKey(day), holiday, scheduledMinutes, leaveUnits,
    requiredMinutes: Math.max(0, scheduledMinutes - Math.floor(scheduledMinutes * leaveUnits / 2)),
  };
}

export async function calendar(db, employee, from, through) {
  const employeeId = employee.id;
  const [assignments, holidays, slots] = await Promise.all([
    db.scheduleAssignment.findMany({
      where: { employeeId, startsOn: { lte: through } },
      orderBy: { startsOn: "desc" }, include: { schedule: true },
    }),
    db.holiday.findMany({ where: { date: { gte: from, lte: through } } }),
    db.leaveSlot.findMany({
      where: { employeeId, date: { gte: from, lte: through }, request: { status: { in: approvedLeave } } },
    }),
  ]);
  const holidayByDate = new Map(holidays.map((row) => [dateKey(row.date), row.name]));
  const approvedHalves = new Map();
  for (const slot of slots) {
    const key = dateKey(slot.date);
    approvedHalves.set(key, (approvedHalves.get(key) || 0) + 1);
  }

  return datesBetween(from, through).map((day) => {
    const workDate = dateKey(day);
    const holiday = holidayByDate.get(workDate) || null;
    return calendarDay(employee, day, assignments, holiday, approvedHalves.get(workDate) || 0);
  });
}

export async function dailyRows(db, employee, from, through, { tasks = false } = {}) {
  const employeeId = employee.id;
  const where = { employeeId, workDate: { gte: from, lte: through } };
  const [days, sessions, corrections, updates, historical] = await Promise.all([
    calendar(db, employee, from, through),
    db.attendanceSession.findMany({ where, orderBy: { startedAt: "asc" }, include: { breaks: true } }),
    db.attendanceCorrection.findMany({
      where: { ...where, status: { in: ["PENDING", "APPROVED"] } },
      orderBy: { reviewedAt: "asc" },
    }),
    tasks ? db.dailyTask.findMany({ where: { ...where, deletedAt: null }, orderBy: { updatedAt: "asc" },
      select: { id: true, workDate: true, title: true, remarks: true, status: true, projectId: true, projectName: true } }) : [],
    db.historicalDay.findMany({ where: { ...where, accepted: true } }),
  ]);

  return days.map((day) => {
    const onDate = (row) => dateKey(row.workDate) === day.workDate;
    const localCorrections = corrections.filter(onDate);
    const replacements = new Map();
    const additions = [];
    for (const correction of localCorrections) {
      if (correction.status !== "APPROVED") continue;
      if (correction.sessionId) replacements.set(correction.sessionId, correction);
      else additions.push({ ...correction, breaks: [] });
    }
    const effective = sessions.filter(onDate).map((session) => {
      const version = replacements.get(session.id);
      return version ? { ...session, startedAt: version.startedAt, endedAt: version.endedAt } : session;
    }).concat(additions);
    const completed = effective.filter(({ endedAt, breaks }) => endedAt && breaks.every((item) => item.endedAt));
    const open = effective.length !== completed.length;
    const historicalDay = historical.find(onDate);
    const reported = effective.length ? null : (historicalDay?.reportedMinutes ?? null);
    const completedMs = completed.reduce((total, session) => {
      const unpaid = session.breaks.reduce((sum, item) => sum + (item.endedAt - item.startedAt), 0);
      return total + (session.endedAt - session.startedAt) - unpaid;
    }, 0);
    const completedMinutes = Math.floor(completedMs / 60_000);
    const actualMinutes = effective.length && !open ? completedMinutes : reported;
    const rowTasks = updates.filter(onDate).map(({ workDate: _date, ...task }) => task);
    const flags = [];
    if (open) flags.push("OPEN_ATTENDANCE");
    if (localCorrections.some(({ status }) => status === "PENDING")) flags.push("PENDING_CORRECTION");
    if (effective.some(({ startedAt, endedAt }) => endedAt && dateKey(dayOf(startedAt)) !== dateKey(dayOf(endedAt)))) {
      flags.push("CROSS_MIDNIGHT");
    }
    if (actualMinutes > 0 && !day.scheduledMinutes) flags.push("NON_WORKING_DAY_HOURS");
    if (actualMinutes > 0 && !day.requiredMinutes && day.leaveUnits) flags.push("WORK_ON_LEAVE");
    if (day.requiredMinutes && actualMinutes === null && !open && day.workDate < dateKey(dayOf())) flags.push("MISSING_ATTENDANCE");
    if (actualMinutes !== null && actualMinutes < day.requiredMinutes) flags.push("SHORT_DAY");
    if (tasks && actualMinutes > 0 && !rowTasks.length && !historicalDay?.activity) flags.push("MISSING_WORK_UPDATE");

    return {
      ...day, actualMinutes, completedMinutes, flags, source: effective.length ? "LIVE" : historicalDay ? "HISTORICAL_IMPORT" : "UNKNOWN",
      historicalActivity: effective.length ? null : historicalDay?.activity ?? null,
      historicalComments: effective.length ? null : historicalDay?.comments ?? null,
      tasks: rowTasks,
      sessions: effective.map(({ id, startedAt, endedAt, breaks }) => ({ id, startedAt, endedAt, breaks })),
    };
  });
}

export function summarize(rows) {
  const known = rows.filter(({ actualMinutes }) => actualMinutes !== null);
  return {
    actualMinutes: known.reduce((sum, row) => sum + row.actualMinutes, 0),
    requiredMinutes: rows.reduce((sum, row) => sum + row.requiredMinutes, 0),
    scheduledDays: rows.filter((row) => row.requiredMinutes > 0).length,
    knownDays: known.length,
    knownScheduledDays: known.filter((row) => row.requiredMinutes > 0).length,
    shortfallMinutes: known.reduce((sum, row) => sum + Math.max(0, row.requiredMinutes - row.actualMinutes), 0),
    extraMinutes: known.reduce((sum, row) => sum + Math.max(0, row.actualMinutes - row.requiredMinutes), 0),
  };
}
