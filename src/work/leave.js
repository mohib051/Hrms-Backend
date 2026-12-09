import { Router } from "express";
import { z } from "zod";
import { employeeScope, requireRole } from "../auth/identity.js";
import { HttpError } from "../http-error.js";
import { ensureAnnualLeave } from "./annualLeave.js";
import { audit, calendar, checkEditable, conflict, date, dateKey, datesBetween, dayOf, invalid, note, notify, own, scopedEmployee, uuid, withEmployee, yearOf } from "./shared.js";

const year = z.coerce.number().int().min(2000).max(2099);
const label = z.string().trim().min(1).max(120);
const reviewFields = z.object({ decision: z.enum(["APPROVED", "REJECTED", "RETURNED"]), reason: note }).strict();

function leaveView(row, identity) {
  const { reason, actions, ...safe } = row;
  const details = identity.employeeId === row.employeeId
    || (identity.privilegedSession && identity.roles.includes("HR_ADMIN"));
  return { ...safe, ...(details ? { reason, actions } : {}) };
}

function countsByYear(days) {
  const counts = new Map();
  for (const { date: day } of days) counts.set(yearOf(day), (counts.get(yearOf(day)) || 0) + 1);
  return counts;
}

async function balance(tx, employeeId, leaveTypeId, year) {
  const result = await tx.leaveLedger.aggregate({ where: { employeeId, leaveTypeId, year }, _sum: { units: true } });
  return result._sum.units || 0;
}

async function recordAction(tx, req, employee, request, decision, reason, adminMessage) {
  const requestId = request.id;
  const action = await tx.leaveAction.create({ data: { requestId, actorId: req.identity.userId, decision, reason } });
  await audit(tx, req, `LEAVE_${decision}`, requestId);
  const admins = await tx.appUser.findMany({
    where: { active: true, roles: { some: { role: "HR_ADMIN" } } }, select: { id: true },
  });
  const from = dateKey(request.from);
  const through = dateKey(request.through);
  const dates = from === through ? from : `${from} to ${through}`;
  if (admins.length) await tx.notification.createMany({
    data: admins.map(({ id }) => ({
      recipientId: id, key: `leave-admin:${action.id}:${id}`, type: "LEAVE_ADMIN",
      message: `${employee.name} (${dates}). ${adminMessage}`,
    })),
  });
  return action;
}

async function applyLeaveChange(tx, row, employee, cancel) {
  const days = row.days;
  const unique = [...new Set(days.map(({ date }) => date.toISOString()))].map((value) => new Date(value));
  for (const day of unique) await checkEditable(tx, employee.id, day);
  if (!cancel) {
    const applicable = await calendar(tx, employee, row.from, row.through);
    const eligible = new Set(applicable.filter(({ scheduledMinutes }) => scheduledMinutes > 0).map(({ workDate }) => workDate));
    if (days.some(({ date }) => !eligible.has(date.toISOString().slice(0, 10)))) {
      throw conflict("CALENDAR_CHANGED", "The schedule changed. Return the request for revision.");
    }
  }
  if (!row.leaveType.balanceRequired) return;

  if (cancel) {
    const debits = await tx.leaveLedger.findMany({ where: { requestId: row.id, units: { lt: 0 } } });
    for (const entry of debits) {
      await tx.leaveLedger.create({ data: { employeeId: employee.id, leaveTypeId: entry.leaveTypeId,
        requestId: row.id, year: entry.year, units: -entry.units, key: `leave:reverse:${entry.id}`, reason: "Approved cancellation" } });
    }
    return;
  }

  for (const [year, units] of countsByYear(days)) {
    await ensureAnnualLeave(tx, employee, year, dayOf());
    if (await balance(tx, employee.id, row.leaveTypeId, year) < units) {
      throw conflict("INSUFFICIENT_LEAVE", "The available balance is lower than the request");
    }
    await tx.leaveLedger.create({ data: { employeeId: employee.id, leaveTypeId: row.leaveTypeId,
      requestId: row.id, year, units: -units, key: `leave:debit:${row.id}:${year}`, reason: "Approved leave" } });
  }
}

export function createLeave() {
  const router = Router();

  router.get("/leaves/types", async (req, res) => {
    res.json({ items: await req.db.leaveType.findMany({ orderBy: { name: "asc" }, take: 100 }) });
  });
  router.post("/leaves/types", async (req, res) => {
    requireRole(req.identity, "HR_ADMIN");
    const data = z.object({
      code: z.string().trim().toUpperCase().regex(/^[A-Z][A-Z0-9_]{0,23}$/),
      name: label, balanceRequired: z.boolean().default(true),
    }).strict().parse(req.body);
    const created = await req.db.$transaction(async (tx) => {
      const saved = await tx.leaveType.create({ data });
      await audit(tx, req, "LEAVE_TYPE_CREATED", saved.id);
      return saved;
    });
    res.status(201).json(created);
  });
  router.get("/leave-policies", async (req, res) => {
    requireRole(req.identity, "HR_ADMIN");
    res.json({ items: await req.db.leavePolicy.findMany({
      include: { leaveType: true }, orderBy: { startsOn: "desc" }, take: 100,
    }) });
  });
  router.post("/leave-policies", async (req, res) => {
    requireRole(req.identity, "HR_ADMIN");
    const data = z.object({
      leaveTypeId: uuid, startsOn: date, annualUnits: z.number().int().min(0).max(732),
      accrual: z.enum(["MANUAL", "ANNUAL", "MONTHLY"]),
      carryCapUnits: z.number().int().min(0).max(732).default(0),
    }).strict().parse(req.body);
    const saved = await req.db.$transaction(async (tx) => {
      const item = await tx.leavePolicy.create({ data });
      await audit(tx, req, "LEAVE_POLICY_CREATED", item.id);
      return item;
    });
    res.status(201).json(saved);
  });
  router.get("/leaves/balance", async (req, res) => {
    const employee = await scopedEmployee(req);
    const today = dayOf();
    const period = year.optional().parse(req.query.year) || yearOf(today);
    const [policies, types, ledger, slots] = await withEmployee(req.db, employee.id, async (tx) => {
      const currentPolicies = await ensureAnnualLeave(tx, employee, period, today);
      const values = await Promise.all([
        tx.leaveType.findMany({ take: 100, orderBy: { name: "asc" } }),
        tx.leaveLedger.groupBy({ by: ["leaveTypeId"], where: { employeeId: employee.id, year: period }, _sum: { units: true } }),
        tx.leaveSlot.findMany({
          where: {
            employeeId: employee.id, date: { gte: new Date(Date.UTC(period, 0, 1)), lt: new Date(Date.UTC(period + 1, 0, 1)) },
            request: { status: "PENDING" },
          },
          select: { request: { select: { leaveTypeId: true } } },
        }),
      ]);
      return [currentPolicies, ...values];
    });
    res.json({ year: period, items: types.map((type) => ({ ...type,
      units: type.balanceRequired ? (ledger.find((row) => row.leaveTypeId === type.id)?._sum.units || 0) : null,
      pendingUnits: slots.filter(({ request }) => request.leaveTypeId === type.id).length,
      annualUnits: type.balanceRequired ? policies.find((policy) => policy.leaveTypeId === type.id)?.annualUnits ?? null : null,
    })) });
  });
  router.get("/leaves/ledger", async (req, res) => {
    const employee = await scopedEmployee(req);
    if (employee.id !== req.identity.employeeId) requireRole(req.identity, "HR_ADMIN");
    const period = year.optional().parse(req.query.year) || yearOf(dayOf());
    const items = await req.db.leaveLedger.findMany({
      where: { employeeId: employee.id, year: period }, include: { leaveType: true },
      orderBy: { createdAt: "desc" }, take: 100,
    });
    res.json({ items });
  });
  router.post("/leaves/ledger/adjust", async (req, res) => {
    requireRole(req.identity, "HR_ADMIN");
    const { employeeId, ...data } = z.object({
      employeeId: uuid, leaveTypeId: uuid, year, units: z.number().int().min(-732).max(732).refine(Boolean),
      reason: note, reference: uuid,
    }).strict().parse(req.body);
    const employee = await scopedEmployee(req, employeeId);
    const { reference, ...entry } = data;
    const saved = await withEmployee(req.db, employee.id, async (tx) => {
      const key = `adjust:${employeeId}:${reference}`;
      const old = await tx.leaveLedger.findUnique({ where: { key } });
      if (old) {
        if (old.units !== entry.units || old.year !== entry.year || old.reason !== entry.reason || old.leaveTypeId !== entry.leaveTypeId) {
          throw conflict("KEY_REUSED", "The adjustment reference is already assigned to a different change");
        }
        return old;
      }
      await ensureAnnualLeave(tx, employee, entry.year, dayOf());
      if (await balance(tx, employeeId, entry.leaveTypeId, entry.year) + entry.units < 0) {
        throw conflict("NEGATIVE_BALANCE", "This adjustment would make the balance negative");
      }
      const row = await tx.leaveLedger.create({ data: { ...entry, employeeId, key } });
      await audit(tx, req, "LEAVE_BALANCE_ADJUSTED", row.id);
      return row;
    });
    res.status(201).json(saved);
  });
  router.get("/leaves/requests", async (req, res) => {
    const employee = req.query.employeeId ? await scopedEmployee(req) : null;
    const status = z.enum(["PENDING", "APPROVED", "REJECTED", "RETURNED", "CANCELED", "CANCEL_REQUESTED"]).optional().parse(req.query.status);
    const cursor = uuid.optional().parse(req.query.cursor);
    const from = date.optional().parse(req.query.from);
    const through = date.optional().parse(req.query.through);
    if (from && through && from > through) throw invalid("End date must be on or after the start date");
    const where = { employee: employee ? { id: employee.id } : employeeScope(req.identity), status,
      ...(from ? { through: { gte: from } } : {}), ...(through ? { from: { lte: through } } : {}) };
    if (cursor && !await req.db.leaveRequest.findFirst({ where: { ...where, id: cursor }, select: { id: true } })) {
      throw new HttpError(404, "NOT_FOUND", "Leave request not found");
    }
    const items = await req.db.leaveRequest.findMany({
      where,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      include: { leaveType: true, days: true, actions: true, employee: { select: { name: true, code: true } } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 101,
    });
    res.json({ items: items.slice(0, 100).map((item) => leaveView(item, req.identity)),
      nextCursor: items.length > 100 ? items[99].id : null });
  });
  router.post("/leaves/requests", async (req, res) => {
    const employee = await scopedEmployee(req, own(req));
    const { portion, ...values } = z.object({
      leaveTypeId: uuid, from: date, through: date, portion: z.enum(["FULL", "FIRST", "SECOND"]), reason: note,
    }).strict().parse(req.body);
    if (values.from < employee.startDate || (employee.endDate && values.through > employee.endDate)) {
      throw invalid("Leave dates must be within employment");
    }
    const days = datesBetween(values.from, values.through, 62);
    if (portion !== "FULL" && days.length !== 1) throw invalid("A half-day request must be for one date");
    const saved = await withEmployee(req.db, employee.id, async (tx) => {
      const eligible = (await calendar(tx, employee, values.from, values.through)).filter(({ scheduledMinutes }) => scheduledMinutes);
      if (!eligible.length) throw invalid("No eligible working days were found");
      const halves = portion === "FULL" ? [1, 2] : [portion === "FIRST" ? 1 : 2];
      const slots = eligible.flatMap(({ workDate }) => halves.map((half) => ({ date: date.parse(workDate), half, employeeId: employee.id })));
      const overlap = await tx.leaveSlot.findFirst({
        where: { employeeId: employee.id, reserved: true, OR: slots.map(({ date, half }) => ({ date, half })) },
      });
      if (overlap) throw conflict("LEAVE_OVERLAP", "A request already covers part of this period");
      const row = await tx.leaveRequest.create({ data: {
        ...values, employeeId: employee.id, days: { createMany: { data: slots } },
      }, include: { days: true } });
      await recordAction(tx, req, employee, row, "PENDING", null, "New leave request awaiting approval.");
      return row;
    });
    res.status(201).json(saved);
  });
  router.post("/leaves/requests/:id/review", async (req, res) => {
    const id = uuid.parse(req.params.id);
    const { decision, reason } = reviewFields.parse(req.body);
    const found = await req.db.leaveRequest.findUnique({ where: { id }, select: { employeeId: true } });
    if (!found) throw new HttpError(404, "NOT_FOUND", "Leave request not found");
    const employee = await scopedEmployee(req, found.employeeId, true);
    const saved = await withEmployee(req.db, employee.id, async (tx) => {
      const row = await tx.leaveRequest.findUniqueOrThrow({ where: { id }, include: { days: true, leaveType: true } });
      if (!["PENDING", "CANCEL_REQUESTED"].includes(row.status)) throw conflict("REQUEST_REVIEWED", "This request was already reviewed");
      const cancel = row.status === "CANCEL_REQUESTED";
      if (decision === "APPROVED") await applyLeaveChange(tx, row, employee, cancel);
      const next = cancel ? (decision === "APPROVED" ? "CANCELED" : "APPROVED") : decision;
      if (!["APPROVED", "PENDING"].includes(next)) {
        await tx.leaveSlot.updateMany({ where: { requestId: id }, data: { reserved: false } });
      }
      const item = await tx.leaveRequest.update({ where: { id }, data: { status: next } });
      const message = cancel ? `Employee leave cancellation ${decision.toLowerCase()}.` : `Employee leave request ${decision.toLowerCase()}.`;
      const action = await recordAction(tx, req, employee, row, cancel && decision === "APPROVED" ? "CANCELED" : decision, reason, message);
      await notify(tx, employee.userId, `leave:${action.id}`,
        "LEAVE", cancel ? `Leave cancellation ${decision.toLowerCase()}.` : `Leave request ${decision.toLowerCase()}.`);
      return item;
    });
    res.json(leaveView(saved, req.identity));
  });
  router.post("/leaves/requests/:id/cancel", async (req, res) => {
    const employee = await scopedEmployee(req, own(req));
    const employeeId = employee.id;
    const id = uuid.parse(req.params.id);
    const { reason } = z.object({ reason: note }).strict().parse(req.body);
    const saved = await withEmployee(req.db, employeeId, async (tx) => {
      const row = await tx.leaveRequest.findFirst({ where: { id, employeeId } });
      if (!row) throw new HttpError(404, "NOT_FOUND", "Leave request not found");
      const status = row.status === "APPROVED" ? "CANCEL_REQUESTED" : "CANCELED";
      if (!["APPROVED", "PENDING"].includes(row.status)) throw conflict("CANCEL_UNAVAILABLE", "This request cannot be canceled");
      if (status === "CANCELED") await tx.leaveSlot.updateMany({ where: { requestId: id }, data: { reserved: false } });
      const item = await tx.leaveRequest.update({ where: { id }, data: { status } });
      await recordAction(tx, req, employee, row, status, reason, status === "CANCELED"
        ? "Pending leave request canceled." : "Leave cancellation awaiting approval.");
      return item;
    });
    res.json(saved);
  });
  return router;
}
