import { timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { HttpError } from "../http-error.js";
import { creditAnnualLeave } from "./annualLeave.js";
import { cleanupPayroll } from "./payroll.js";
import { addDays, calendar, dateKey, dayOf, notify, withEmployee, yearOf } from "./shared.js";

function cronAuthorized(value) {
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 24 || !value) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(value);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function createMaintenance(getDb, payrollStorage) {
  const router = Router();
  router.get("/jobs/payroll-cleanup", async (req, res) => {
    if (!cronAuthorized(req.get("Authorization"))) throw new HttpError(401, "AUTH_REQUIRED", "Job credentials required");
    res.json(await cleanupPayroll(await getDb(), payrollStorage));
  });
  router.get("/jobs/daily", async (req, res) => {
    if (!cronAuthorized(req.get("Authorization"))) throw new HttpError(401, "AUTH_REQUIRED", "Job credentials required");
    const db = await getDb();
    const now = new Date();
    const today = dayOf(now);
    const yesterday = addDays(today, -1);
    const previousMonth = dateKey(addDays(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)), -1)).slice(0, 7);
    const year = yearOf(today);
    const monthIndex = today.getUTCMonth();
    const key = `daily:${dateKey(today)}`;
    const state = await db.jobCheckpoint.upsert({ where: { id: key }, update: {}, create: { id: key } });
    if (state.completed) return res.json({ completed: true });
    const due = await db.employee.findMany({
      where: { user: { active: true }, startDate: { lte: today }, ...(state.cursor ? { id: { gt: state.cursor } } : {}) },
      orderBy: { id: "asc" }, take: 21,
    });
    const policies = await db.leavePolicy.findMany({
      where: { startsOn: { lte: today } }, orderBy: { startsOn: "desc" }, include: { leaveType: true },
    });
    const latest = new Map();
    for (const policy of policies) if (!latest.has(policy.leaveTypeId)) latest.set(policy.leaveTypeId, policy);
    for (const employee of due.slice(0, 20)) {
      await withEmployee(db, employee.id, async (tx) => {
        for (const policy of latest.values()) {
          if (!policy.leaveType.balanceRequired || (employee.endDate && employee.endDate < today)) continue;
          const { leaveTypeId, annualUnits, carryCapUnits, accrual } = policy;
          const scope = { employeeId: employee.id, leaveTypeId };
          const carryKey = `carry:${employee.id}:${leaveTypeId}:${year}`;
          if (carryCapUnits && !await tx.leaveLedger.findUnique({ where: { key: carryKey } })) {
            const previous = await tx.leaveLedger.aggregate({ where: { ...scope, year: year - 1 }, _sum: { units: true } });
            const units = Math.max(0, Math.min(carryCapUnits, previous._sum.units || 0));
            if (units) {
              await tx.leaveLedger.createMany({ data: [
                { ...scope, key: carryKey, year, units, reason: "Carry-forward credit" },
                { ...scope, key: `${carryKey}:transfer`, year: year - 1, units: -units, reason: "Carry-forward transfer" },
              ] });
            }
          }
          if (accrual === "ANNUAL") await creditAnnualLeave(tx, employee.id, policy, year);
          if (accrual === "MONTHLY") {
            const period = dateKey(today).slice(0, 7);
            const units = Math.floor(annualUnits / 12) + (monthIndex < annualUnits % 12 ? 1 : 0);
            if (!units) continue;
            const key = `accrual:${employee.id}:${leaveTypeId}:${period}`;
            await tx.leaveLedger.upsert({ where: { key }, update: {}, create: {
              ...scope, key, year, units, reason: "Monthly policy credit",
            } });
          }
        }
        const [open, session, task, sheet, pending, correction, recordedCorrection, manager, schedule] = await Promise.all([
          tx.attendanceSession.findFirst({ where: { employeeId: employee.id, endedAt: null, resolvedAt: null, workDate: { lt: today } } }),
          tx.attendanceSession.findFirst({ where: { employeeId: employee.id, workDate: yesterday } }),
          tx.dailyTask.findFirst({ where: { employeeId: employee.id, workDate: yesterday, deletedAt: null } }),
          tx.timesheet.findUnique({ where: { employeeId_month: { employeeId: employee.id, month: previousMonth } } }),
          tx.leaveRequest.findFirst({ where: { employeeId: employee.id, status: { in: ["PENDING", "CANCEL_REQUESTED"] } } }),
          tx.attendanceCorrection.findFirst({ where: { employeeId: employee.id, status: "PENDING" } }),
          tx.attendanceCorrection.findFirst({ where: { employeeId: employee.id, workDate: yesterday, status: "APPROVED" } }),
          tx.reportingAssignment.findFirst({ where: { employeeId: employee.id, endsAt: null }, include: { manager: true } }),
          calendar(tx, employee, yesterday, yesterday),
        ]);
        if (open) await notify(tx, employee.userId, `missed-punch:${open.id}`, "ATTENDANCE", "An earlier attendance session is still open.");
        if (!session && !recordedCorrection && schedule[0].requiredMinutes > 0) {
          await notify(tx, employee.userId, `missed-start:${employee.id}:${dateKey(yesterday)}`, "ATTENDANCE",
            `No attendance was recorded for ${dateKey(yesterday)}.`);
        }
        if ((session?.endedAt || recordedCorrection) && !task) await notify(tx, employee.userId, `missing-update:${employee.id}:${dateKey(yesterday)}`, "TASK",
          `Add a daily work update for ${dateKey(yesterday)}.`);
        if (dateKey(employee.startDate).slice(0, 7) <= previousMonth
          && (!employee.endDate || dateKey(employee.endDate).slice(0, 7) >= previousMonth)
          && (!sheet || ["DRAFT", "RETURNED"].includes(sheet.state))) {
          if (!sheet) await tx.timesheet.upsert({
            where: { employeeId_month: { employeeId: employee.id, month: previousMonth } },
            update: {}, create: { employeeId: employee.id, month: previousMonth },
          });
          await notify(tx, employee.userId, `timesheet-due:${employee.id}:${previousMonth}`, "TIMESHEET",
            `Your ${previousMonth} timesheet is ready to review.`);
        }
        if (manager && (pending || correction || sheet?.state === "SUBMITTED")) await notify(tx, manager.manager.userId,
          `review-reminder:${manager.manager.userId}:${dateKey(today)}`, "APPROVAL", "You have pending approvals to review.");
      });
    }
    const cursor = due.slice(0, 20).at(-1)?.id || state.cursor;
    await db.jobCheckpoint.updateMany({ where: { id: key, cursor: state.cursor, completed: false },
      data: { completed: due.length <= 20, cursor } });
    res.json({ completed: due.length <= 20, processed: Math.min(20, due.length) });
  });
  return router;
}
