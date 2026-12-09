import { Router } from "express";
import { z } from "zod";
import { employeeScope, requireRole } from "../auth/identity.js";
import { HttpError } from "../http-error.js";
import { audit, conflict, dailyRows, dateKey, dayOf, month, monthRange, note, notify, own, scopedEmployee,
  invalid, summarize, timezone, uuid, withEmployee } from "./shared.js";
import { writeWorkbook } from "../spreadsheets/xlsx.js";

const version = z.number().int().nonnegative();
const editableStates = ["DRAFT", "RETURNED"];
const edits = z.array(z.object({
  workDate: z.iso.date(),
  taskText: z.string().trim().max(2000).optional(),
  totalMinutes: z.number().int().min(0).max(1440).optional(),
  comments: z.string().trim().max(2000).optional(),
}).strict()).max(31);

function mergeEdits(sheet, employee, changes) {
  const rows = { ...sheet.draftRows };
  const seen = new Set();
  for (const { workDate, ...fields } of changes) {
    if (!workDate.startsWith(`${sheet.month}-`) || workDate < dateKey(employee.startDate)
      || (employee.endDate && workDate > dateKey(employee.endDate)) || seen.has(workDate)) {
      throw invalid("Each edited date must be unique and within the timesheet and employment period");
    }
    seen.add(workDate);
    rows[workDate] = { ...rows[workDate], ...fields };
  }
  return rows;
}

async function snapshot(db, employee, period, draftRows = {}) {
  const { from, through } = monthRange(period);
  const rows = await dailyRows(db, employee, from, through, { tasks: true });
  const dates = rows.filter(({ workDate }) => workDate >= dateKey(employee.startDate)
    && (!employee.endDate || workDate <= dateKey(employee.endDate))).map((row) => {
    const { tasks, historicalActivity, historicalComments, requiredMinutes, leaveUnits, source, actualMinutes } = row;
    const weekday = new Date(`${row.workDate}T00:00:00Z`).getUTCDay();
    const taskText = tasks.map(({ title }) => title).join("\n") || historicalActivity || "";
    const comments = [historicalComments, ...tasks.map(({ remarks }) => remarks)].filter(Boolean).join("\n");
    const weekendHoliday = (weekday === 0 || weekday === 6) && row.scheduledMinutes === 0
      && !tasks.length && !historicalActivity && !(actualMinutes > 0);
    return {
      ...row,
      taskText: taskText || (weekendHoliday ? "Weekend" : ""),
      totalMinutes: (source === "HISTORICAL_IMPORT" ? actualMinutes : null)
        ?? (requiredMinutes && !leaveUnits ? 480 : requiredMinutes),
      comments: comments || (weekendHoliday ? "Weekend holiday" : ""),
      ...draftRows[row.workDate],
    };
  });
  const projectIds = [...new Set(dates.flatMap(({ tasks }) => tasks.map(({ projectId }) => projectId).filter(Boolean)))];
  const projects = projectIds.length ? await db.project.findMany({
    where: { id: { in: projectIds } }, select: { client: { select: { name: true } } },
    orderBy: { id: "asc" },
  }) : [];
  return {
    employee: { code: employee.code, name: employee.name, designation: employee.designation },
    month: period, timezone, startDate: dateKey(employee.startDate), company: process.env.ORG_NAME || "",
    clients: [...new Set(projects.map(({ client }) => client.name))],
    rows: JSON.parse(JSON.stringify(dates)),
    totals: { ...summarize(dates), totalMinutes: dates.reduce((sum, row) => sum + row.totalMinutes, 0) },
  };
}

function requireState(sheet, states, expected, expectedDraftVersion) {
  if (!states.includes(sheet.state) || sheet.version !== expected
    || (expectedDraftVersion !== undefined && sheet.draftVersion !== expectedDraftVersion)) {
    throw conflict("STALE_TIMESHEET", "The timesheet changed. Refresh and try again.");
  }
}

function ownPeriod(employee, period) {
  const { from, through } = monthRange(period);
  if (through < employee.startDate || from > dayOf() || (employee.endDate && from > employee.endDate)) {
    throw conflict("INVALID_PERIOD", "Choose a month within employment through the current month");
  }
  return { employeeId_month: { employeeId: employee.id, month: period } };
}

function visibleVersion(sheet, canViewDraft) {
  return canViewDraft && editableStates.includes(sheet.state) ? null : sheet.version;
}

async function detail(db, employee, sheet, canViewDraft = true) {
  const { draftRows, draftVersion, ...metadata } = sheet;
  if (!sheet.id) {
    return { ...metadata, draftVersion, report: await snapshot(db, employee, sheet.month), actions: [], revisions: [] };
  }
  const selected = visibleVersion(sheet, canViewDraft);
  const [revisions, actions, report] = await Promise.all([
    db.timesheetRevision.findMany({
      where: { timesheetId: sheet.id }, select: { version: true, submittedAt: true }, orderBy: { version: "desc" },
    }),
    db.timesheetAction.findMany({ where: { timesheetId: sheet.id }, orderBy: { createdAt: "asc" } }),
    selected
      ? db.timesheetRevision.findUniqueOrThrow({
        where: { timesheetId_version: { timesheetId: sheet.id, version: selected } },
      }).then((revision) => revision.snapshot)
      : snapshot(db, employee, sheet.month, draftRows),
  ]);
  return { ...metadata, ...(canViewDraft ? { draftVersion } : {}), report, actions, revisions };
}

async function findSheet(req, { review = false, ownOnly = false } = {}) {
  const id = uuid.parse(req.params.id);
  const sheet = await req.db.timesheet.findUnique({ where: { id } });
  const isOwner = sheet?.employeeId === req.identity.employeeId;
  if (!sheet || (ownOnly && !isOwner) || (!isOwner && sheet.version === 0)) {
    throw new HttpError(404, "NOT_FOUND", "Timesheet not found");
  }
  return { sheet, isOwner, employee: await scopedEmployee(req, sheet.employeeId, review) };
}

async function action(tx, req, sheet, state, version, reason) {
  await tx.timesheetAction.create({
    data: { timesheetId: sheet.id, actorId: req.identity.userId, version, state, reason },
  });
  await audit(tx, req, `TIMESHEET_${state}`, sheet.id);
}

function buildExport(report, approval) {
  const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "long", timeZone: "UTC" });
  const workspace = [
    ["Monthly Timesheet", report.month], [],
    ["Status", approval ? "Approved" : "Draft / Unapproved"],
    [],
    ["Name", report.employee.name, "", "Start date", report.rows[0]?.workDate || ""],
    ["Company", report.company || "", "", "End date", report.rows.at(-1)?.workDate || ""],
    ["Client", report.clients?.join(", ") || "", "", "Contract Start Date", report.startDate],
    ["Position", report.employee.designation || ""], [],
    ["Day", "Date", "Task/Activity", "Total Hours", "Comments"],
    ...report.rows.map((row) => [
      weekday.format(new Date(`${row.workDate}T00:00:00Z`)), row.workDate,
      (row.taskText ?? (row.tasks.map(({ title }) => title).join("\n") || row.historicalActivity)) || row.holiday || "",
      (row.totalMinutes ?? row.actualMinutes) === null ? null : (row.totalMinutes ?? row.actualMinutes) / 60,
      row.comments ?? [row.historicalComments, ...row.tasks.map(({ remarks }) => remarks), ...row.flags].filter(Boolean).join("; "),
    ]),
  ];
  while (workspace.length < 42) workspace.push([]);
  workspace.push(["Total Hours", "", "", (report.totals.totalMinutes ?? report.totals.actualMinutes) / 60]);
  workspace.push([], [], ["Digital approval", approval?.createdAt?.toISOString() || ""],
    ["Submitted by", report.employee.code], ["Approved by", approval?.actorId || ""]);
  return writeWorkbook(workspace);
}

export function createTimesheets() {
  const router = Router();
  router.get("/timesheets", async (req, res) => {
    const period = month.optional().parse(req.query.month);
    const state = z.enum(["DRAFT", "SUBMITTED", "RETURNED", "APPROVED"]).optional().parse(req.query.state);
    const cursor = uuid.optional().parse(req.query.cursor);
    const submittedView = req.query.view === "submitted";
    const employee = req.query.employeeId ? await scopedEmployee(req) : null;
    const rows = await req.db.timesheet.findMany({
      where: { employee: employee ? { id: employee.id } : employeeScope(req.identity), month: period, state,
        OR: [{ version: { gt: 0 } },
          ...(!submittedView && req.identity.employeeId ? [{ employeeId: req.identity.employeeId }] : [])],
        ...(cursor ? { id: { lt: cursor } } : {}) },
      include: { employee: { select: { name: true, code: true } } },
      omit: { draftRows: true, draftVersion: true },
      orderBy: { id: "desc" }, take: 101,
    });
    res.json({ items: rows.slice(0, 100), nextCursor: rows.length > 100 ? rows[99].id : null });
  });
  router.get("/timesheets/mine", async (req, res) => {
    const period = month.parse(req.query.month);
    const employee = await scopedEmployee(req, own(req));
    const where = ownPeriod(employee, period);
    const sheet = await req.db.timesheet.findUnique({ where });
    res.json(await detail(req.db, employee, sheet || {
      id: null, employeeId: employee.id, month: period, version: 0, draftVersion: 0, state: "DRAFT",
    }));
  });
  router.post("/timesheets/generate", async (req, res) => {
    const { month: period } = z.object({ month }).strict().parse(req.body);
    const employee = await scopedEmployee(req, own(req));
    const where = ownPeriod(employee, period);
    const result = await withEmployee(req.db, employee.id, async (tx) => {
      return tx.timesheet.upsert({ where, create: { employeeId: employee.id, month: period }, update: {} });
    });
    res.json(result);
  });
  router.get("/timesheets/:id", async (req, res) => {
    const { sheet, employee, isOwner } = await findSheet(req);
    const canViewDraft = isOwner && req.query.view !== "submitted";
    if (!canViewDraft && sheet.version === 0) throw new HttpError(404, "NOT_FOUND", "Timesheet not found");
    res.json(await detail(req.db, employee, sheet, canViewDraft));
  });
  router.patch("/timesheets/:id/draft", async (req, res) => {
    const { sheet, employee } = await findSheet(req, { ownOnly: true });
    const { expectedVersion, expectedDraftVersion, rows } = z.object({
      expectedVersion: version, expectedDraftVersion: version, rows: edits.min(1),
    }).strict().parse(req.body);
    const updated = await withEmployee(req.db, employee.id, async (tx) => {
      const current = await tx.timesheet.findUniqueOrThrow({ where: { id: sheet.id } });
      requireState(current, editableStates, expectedVersion, expectedDraftVersion);
      const draftRows = mergeEdits(current, employee, rows);
      const result = await tx.timesheet.update({
        where: { id: sheet.id }, data: { draftRows, draftVersion: { increment: 1 } },
      });
      await audit(tx, req, "TIMESHEET_DRAFT_SAVED", sheet.id);
      return result;
    });
    res.json(await detail(req.db, employee, updated));
  });
  router.get("/timesheets/:id/revisions/:version", async (req, res) => {
    const { sheet } = await findSheet(req);
    const version = z.coerce.number().int().positive().parse(req.params.version);
    const revision = await req.db.timesheetRevision.findUniqueOrThrow({
      where: { timesheetId_version: { timesheetId: sheet.id, version } },
      include: { actions: { orderBy: { createdAt: "asc" } } },
    });
    res.json(revision);
  });
  router.post("/timesheets/:id/submit", async (req, res) => {
    const { sheet, employee } = await findSheet(req, { ownOnly: true });
    const { expectedVersion, expectedDraftVersion, acknowledgment, rows = [] } = z.object({
      expectedVersion: version, expectedDraftVersion: version.optional(), acknowledgment: note.optional(), rows: edits.optional(),
    }).strict().refine((body) => !body.rows?.length || body.expectedDraftVersion !== undefined).parse(req.body);
    const result = await withEmployee(req.db, employee.id, async (tx) => {
      const current = await tx.timesheet.findUniqueOrThrow({ where: { id: sheet.id } });
      requireState(current, editableStates, expectedVersion, expectedDraftVersion);
      const draftRows = mergeEdits(current, employee, rows);
      const report = await snapshot(tx, employee, sheet.month, draftRows);
      const nextVersion = current.version + 1;
      await tx.timesheetRevision.create({
        data: { timesheetId: sheet.id, version: nextVersion, snapshot: report, submittedBy: req.identity.userId },
      });
      const updated = await tx.timesheet.update({
        where: { id: sheet.id }, data: { draftRows, version: nextVersion, state: "SUBMITTED" },
      });
      await action(tx, req, sheet, "SUBMITTED", nextVersion, acknowledgment);
      return updated;
    });
    res.json(await detail(req.db, employee, result));
  });
  router.post("/timesheets/:id/withdraw", async (req, res) => {
    const { sheet, employee } = await findSheet(req, { ownOnly: true });
    const { expectedVersion } = z.object({ expectedVersion: version }).strict().parse(req.body);
    const updated = await withEmployee(req.db, employee.id, async (tx) => {
      const current = await tx.timesheet.findUniqueOrThrow({ where: { id: sheet.id } });
      requireState(current, ["SUBMITTED"], expectedVersion);
      const result = await tx.timesheet.update({ where: { id: sheet.id }, data: { state: "DRAFT" } });
      await action(tx, req, current, "DRAFT", current.version, "Withdrawn by employee for changes.");
      return result;
    });
    res.json(await detail(req.db, employee, updated));
  });
  router.post("/timesheets/:id/review", async (req, res) => {
    const { sheet, employee } = await findSheet(req, { review: true });
    const { expectedVersion, decision, reason } = z.object({
      expectedVersion: version, decision: z.enum(["APPROVED", "RETURNED"]), reason: note.optional(),
    }).strict().parse(req.body);
    if (decision === "RETURNED" && !reason) throw conflict("REASON_REQUIRED", "Explain the changes needed");
    const updated = await withEmployee(req.db, employee.id, async (tx) => {
      const current = await tx.timesheet.findUniqueOrThrow({ where: { id: sheet.id } });
      requireState(current, ["SUBMITTED"], expectedVersion);
      const result = await tx.timesheet.update({ where: { id: sheet.id }, data: { state: decision } });
      await action(tx, req, sheet, decision, expectedVersion, reason);
      await notify(tx, employee.userId, `timesheet:${sheet.id}:${expectedVersion}:${decision}`, "TIMESHEET",
        `Your ${sheet.month} timesheet was ${decision.toLowerCase()}.`);
      return result;
    });
    res.json(updated);
  });
  router.post("/timesheets/:id/reopen", async (req, res) => {
    requireRole(req.identity, "HR_ADMIN", "SYSTEM_ADMIN");
    if (!req.identity.roles.includes("HR_ADMIN") || !req.identity.roles.includes("SYSTEM_ADMIN")) {
      throw new HttpError(403, "FORBIDDEN", "This action requires both HR and system administration access");
    }
    const { sheet, employee } = await findSheet(req, { review: true });
    const { expectedVersion, reason } = z.object({ expectedVersion: version, reason: note }).strict().parse(req.body);
    const updated = await withEmployee(req.db, employee.id, async (tx) => {
      const current = await tx.timesheet.findUniqueOrThrow({ where: { id: sheet.id } });
      requireState(current, ["APPROVED"], expectedVersion);
      const result = await tx.timesheet.update({ where: { id: sheet.id }, data: { state: "DRAFT" } });
      await action(tx, req, sheet, "DRAFT", expectedVersion, reason);
      return result;
    });
    res.json(updated);
  });
  router.get("/timesheets/:id/export", async (req, res) => {
    const { sheet, employee, isOwner } = await findSheet(req);
    const requested = z.coerce.number().int().positive().optional().parse(req.query.version);
    const selected = requested ?? visibleVersion(sheet, isOwner);
    let report;
    let approval;
    if (selected) {
      const revision = await req.db.timesheetRevision.findUniqueOrThrow({
        where: { timesheetId_version: { timesheetId: sheet.id, version: selected } },
      });
      report = revision.snapshot;
      approval = await req.db.timesheetAction.findFirst({
        where: { timesheetId: sheet.id, version: selected, state: "APPROVED" },
      });
    } else {
      report = await snapshot(req.db, employee, sheet.month, sheet.draftRows);
    }
    const data = buildExport(report, approval);
    await audit(req.db, req, "TIMESHEET_EXPORTED", sheet.id);
    res.set("Cache-Control", "private, no-store");
    res.attachment(`timesheet-${sheet.month}-${approval ? "approved" : "draft"}.xlsx`);
    res.send(data);
  });
  return router;
}
