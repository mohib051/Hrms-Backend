import { createHash } from "node:crypto";
import { Router, raw } from "express";
import { z } from "zod";
import { requireRole } from "../auth/identity.js";
import { HttpError } from "../http-error.js";
import { addDays, audit, conflict, date, dateKey, dayOf, invalid, month, monthRange, note,
  scopedEmployee, uuid, withEmployee } from "../work/shared.js";
import { readWorkbook } from "./xlsx.js";

const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const headers = {
  date: /^date$/i, activity: /^(task\s*\/\s*activity|activity|task)$/i,
  hours: /^(total\s+hours|hours)$/i, comments: /^(comments?|remarks?)$/i,
};

function excelDate(value, date1904) {
  if (typeof value === "number") {
    if (!Number.isInteger(value) || value < 0 || value > 100_000 || (!date1904 && value === 60)) return null;
    const origin = new Date(date1904 ? "1904-01-01" : value < 60 ? "1899-12-31" : "1899-12-30");
    return addDays(origin, value);
  }
  if (typeof value !== "string") return null;
  const local = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/.exec(value.trim());
  const safe = local ? `${local[3]}-${local[2].padStart(2, "0")}-${local[1].padStart(2, "0")}` : value.trim();
  const parsed = date.safeParse(safe);
  return parsed.success ? parsed.data : null;
}

function minutes(value) {
  if (value == null || value === "") return null;
  if (typeof value === "string" && !/^\d+(\.\d+)?$/.test(value.trim())) return null;
  const hours = Number(value);
  return Number.isFinite(hours) && hours >= 0 ? Math.round(hours * 60) : null;
}

function stage(buffer, period, requestedSheet) {
  let workbook;
  try { workbook = readWorkbook(buffer, requestedSheet); }
  catch (error) {
    if (error instanceof HttpError) throw error;
    throw invalid("The XLSX workbook could not be read");
  }
  const cell = (column, row) => workbook.cells.get(`${column}${row}`);
  const labels = [...workbook.cells].filter(([, { value }]) => typeof value === "string");
  let header;
  let columns;
  for (const [ref, { value }] of labels) {
    if (!headers.date.test(value.trim())) continue;
    const row = Number(ref.match(/\d+$/)[0]);
    if (row > 40) continue;
    const matches = Object.fromEntries(Object.entries(headers).map(([key, pattern]) => [
      key, labels.find(([address, item]) => Number(address.match(/\d+$/)[0]) === row
        && pattern.test(item.value.trim()))?.[0].replace(/\d+$/, ""),
    ]));
    if (matches.date && matches.activity && matches.hours && matches.comments) {
      header = row;
      columns = matches;
      break;
    }
  }
  if (!header) throw invalid("Could not locate Date, Task/Activity, Total Hours, and Comments columns");
  const { from, through } = monthRange(period);
  const count = through.getUTCDate();
  const warnings = [];
  const rows = [];
  const seen = new Set();
  const footerDates = [...workbook.cells].filter(([address]) => Number(address.match(/\d+$/)[0]) >= 46)
    .filter(([, entry]) => typeof entry.value !== "number" || entry.value >= 20_000)
    .map(([, entry]) => ({ raw: entry.value, parsed: excelDate(entry.value, workbook.date1904) }))
    .filter(({ parsed }) => parsed);
  const signatureDate = footerDates.find(({ parsed }) => dateKey(parsed).slice(0, 7) !== period);
  if (signatureDate) warnings.push("SIGNATURE_DATE_OUTSIDE_PERIOD");
  const reportedTotal = labels.find(([address, { value }]) => Number(address.match(/\d+$/)[0]) > header + count
    && /^total\s+hours$/i.test(value.trim()));
  const lastRow = reportedTotal ? Number(reportedTotal[0].match(/\d+$/)[0]) - 1 : header + count;
  if (lastRow - header > 45) throw invalid("The worksheet has too many daily rows");
  for (let sourceRow = header + 1; sourceRow <= lastRow; sourceRow++) {
    const values = Object.fromEntries(Object.entries(columns).map(([key, column]) => [key, cell(column, sourceRow) ?? null]));
    if (Object.values(values).every((item) => !item || (item.value == null && !item.formula))) continue;
    const flags = [];
    let workDate = excelDate(values.date?.value, workbook.date1904);
    if (!workDate && values.date?.formula && values.date.value == null && sourceRow <= header + count) {
      workDate = addDays(from, sourceRow - header - 1);
      flags.push("DATE_DERIVED_FROM_ROW");
    }
    if (!workDate || workDate < from || workDate > through) throw invalid(`Row ${sourceRow} has a date outside the selected month or an unreadable date`);
    const key = dateKey(workDate);
    if (seen.has(key)) throw invalid(`Row ${sourceRow} duplicates a work date`);
    seen.add(key);
    const reportedMinutes = minutes(values.hours?.value);
    if (reportedMinutes != null && reportedMinutes > 1440) throw invalid(`Row ${sourceRow} exceeds 24 reported hours`);
    if (values.hours?.value != null && reportedMinutes == null) throw invalid(`Row ${sourceRow} has invalid hours`);
    if (values.hours?.formula && reportedMinutes === null) flags.push("HOURS_FORMULA_NOT_CACHED");
    const activity = typeof values.activity?.value === "string" ? values.activity.value : null;
    const comments = typeof values.comments?.value === "string" ? values.comments.value : null;
    if (reportedMinutes > 0 && !activity?.trim()) flags.push("MISSING_ACTIVITY");
    if (reportedMinutes > 0 && ([0, 6].includes(workDate.getUTCDay()) || /weekend|holiday/i.test(`${activity || ""} ${comments || ""}`))) {
      flags.push("NON_WORKING_DAY_HOURS");
    }
    if (/half\s*-?\s*day/i.test(comments || "")) flags.push("HISTORICAL_HALF_DAY_CLAIM");
    rows.push({ workDate, reportedMinutes, activity, comments, sourceRow, raw: values, warnings: flags });
  }
  if (!rows.length) throw invalid("The worksheet contains no usable daily rows");
  const totalCell = reportedTotal ? cell(columns.hours, lastRow + 1) : null;
  const sourceMinutes = minutes(totalCell?.value);
  const computedMinutes = rows.reduce((sum, row) => sum + (row.reportedMinutes ?? 0), 0);
  if (sourceMinutes !== null && sourceMinutes !== computedMinutes) warnings.push("TOTAL_MISMATCH");
  if (totalCell?.formula && sourceMinutes === null) warnings.push("TOTAL_FORMULA_NOT_CACHED");
  return {
    rows, metadata: { sheet: workbook.sheet, sourceMinutes, computedMinutes, warnings, signatureDate: signatureDate?.raw ?? null,
      mapping: columns, parserVersion: 1 },
  };
}

async function batchFor(req) {
  const id = uuid.parse(req.params.id);
  const batch = await req.db.importBatch.findUnique({
    where: { id }, include: { rows: { orderBy: { workDate: "asc" } }, employee: { select: { id: true, name: true, code: true } } },
  });
  if (!batch) throw new HttpError(404, "NOT_FOUND", "Import batch not found");
  return batch;
}

async function blockedDates(db, batch) {
  const { from, through } = monthRange(batch.month);
  const where = { employeeId: batch.employeeId, workDate: { gte: from, lte: through } };
  const [live, corrections, history, locked] = await Promise.all([
    db.attendanceSession.findMany({ where, select: { workDate: true } }),
    db.attendanceCorrection.findMany({ where: { ...where, status: "APPROVED" }, select: { workDate: true } }),
    db.historicalDay.findMany({ where: { ...where, accepted: true, batchId: { not: batch.id } }, select: { workDate: true } }),
    db.timesheetRevision.findFirst({ where: { timesheet: { employeeId: batch.employeeId, month: batch.month } } }),
  ]);
  const dates = new Set([...live, ...corrections, ...history].map(({ workDate }) => dateKey(workDate)));
  if (locked) for (const row of batch.rows) dates.add(dateKey(row.workDate));
  return dates;
}

export function createImports() {
  const router = Router();
  router.use("/imports", (req, _res, next) => {
    requireRole(req.identity, "HR_ADMIN", "SYSTEM_ADMIN");
    if (!req.identity.roles.includes("HR_ADMIN") || !req.identity.roles.includes("SYSTEM_ADMIN")) {
      throw new HttpError(403, "FORBIDDEN", "Historical import requires HR and system administration access");
    }
    next();
  });
  router.get("/imports", async (req, res) => {
    const cursor = uuid.optional().parse(req.query.cursor);
    const items = await req.db.importBatch.findMany({ where: cursor ? { id: { lt: cursor } } : {},
      include: { employee: { select: { code: true, name: true } } }, orderBy: { id: "desc" }, take: 51 });
    res.json({ items: items.slice(0, 50), nextCursor: items.length > 50 ? items[49].id : null });
  });
  router.post("/imports/timesheets", raw({ type: mime, limit: "3mb", inflate: false }), async (req, res) => {
    const { employeeId, month: period, filename, sheet } = z.object({
      employeeId: uuid, month, filename: z.string().min(1).max(180).regex(/^[^/\\\x00-\x1F]+\.xlsx$/i),
      sheet: z.string().min(1).max(31).optional(),
    }).parse(req.query);
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw invalid("Upload an XLSX workbook");
    const employee = await scopedEmployee(req, employeeId);
    if (monthRange(period).from > dayOf()) throw invalid("Historical records cannot be imported for a future month");
    const { rows, metadata } = stage(req.body, period, sheet);
    if (rows.some(({ workDate }) => workDate < employee.startDate || workDate > dayOf()
      || (employee.endDate && workDate > employee.endDate))) {
      throw invalid("The workbook contains dates outside the employee's elapsed employment period");
    }
    const fileHash = createHash("sha256").update(req.body).digest("hex");
    const batch = await withEmployee(req.db, employee.id, async (tx) => {
      const existing = await tx.importBatch.findUnique({
        where: { employeeId_month_fileHash: { employeeId, month: period, fileHash } }, select: { id: true, status: true },
      });
      if (existing) return existing;
      const saved = await tx.importBatch.create({
        data: { employeeId, month: period, actorId: req.identity.userId, fileHash, metadata: { ...metadata, filename },
          rows: { createMany: { data: rows.map((row) => ({ ...row, employeeId })) } } },
        select: { id: true, status: true },
      });
      await audit(tx, req, "IMPORT_STAGED", saved.id);
      return saved;
    });
    res.status(201).json(batch);
  });
  router.get("/imports/:id", async (req, res) => {
    const { rows, ...batch } = await batchFor(req);
    res.json({ ...batch, count: rows.length, accepted: rows.filter(({ accepted }) => accepted).length });
  });
  router.get("/imports/:id/preview", async (req, res) => {
    const batch = await batchFor(req);
    const blocked = await blockedDates(req.db, batch);
    res.json({ ...batch, rows: batch.rows.map((row) => ({ ...row, conflict: blocked.has(dateKey(row.workDate)) })) });
  });
  router.get("/imports/:id/errors", async (req, res) => {
    const batch = await batchFor(req);
    const blocked = await blockedDates(req.db, batch);
    res.json({ warnings: batch.metadata.warnings, items: batch.rows.filter((row) => row.warnings.length || blocked.has(dateKey(row.workDate)))
      .map((row) => ({ sourceRow: row.sourceRow, workDate: row.workDate, warnings: row.warnings,
        conflict: blocked.has(dateKey(row.workDate)) })) });
  });
  router.post("/imports/:id/confirm", async (req, res) => {
    const batch = await batchFor(req);
    const { expectedVersion, excludedDates } = z.object({
      expectedVersion: z.number().int().positive(), excludedDates: z.array(z.iso.date()).max(45).default([]),
    }).strict().parse(req.body);
    const updated = await withEmployee(req.db, batch.employeeId, async (tx) => {
      const current = await tx.importBatch.findUniqueOrThrow({ where: { id: batch.id }, include: { rows: true } });
      if (current.status !== "NEEDS_REVIEW" || current.version !== expectedVersion) {
        throw conflict("STALE_IMPORT", "This import preview changed or has already been handled");
      }
      const blocked = await blockedDates(tx, current);
      const allow = current.rows.filter(({ workDate }) => !blocked.has(dateKey(workDate)) && !excludedDates.includes(dateKey(workDate)));
      if (!allow.length) throw conflict("NO_IMPORT_ROWS", "No eligible rows remain in this batch");
      if (current.rows.some(({ workDate }) => blocked.has(dateKey(workDate)) && !excludedDates.includes(dateKey(workDate)))) {
        throw conflict("IMPORT_CONFLICT_CHANGED", "Refresh the preview and exclude conflicting dates");
      }
      const { count } = await tx.historicalDay.updateMany({ where: { id: { in: allow.map(({ id }) => id) } }, data: { accepted: true } });
      const saved = await tx.importBatch.update({
        where: { id: batch.id }, data: { status: "COMPLETED", version: { increment: 1 } },
      });
      await audit(tx, req, "IMPORT_CONFIRMED", batch.id);
      return { id: saved.id, status: saved.status, accepted: count };
    });
    res.json(updated);
  });
  router.post("/imports/:id/reverse", async (req, res) => {
    const batch = await batchFor(req);
    const { reason } = z.object({ reason: note }).strict().parse(req.body);
    const updated = await withEmployee(req.db, batch.employeeId, async (tx) => {
      const current = await tx.importBatch.findUniqueOrThrow({ where: { id: batch.id } });
      if (current.status !== "COMPLETED") throw conflict("IMPORT_NOT_COMMITTED", "This import cannot be reversed");
      if (await tx.timesheetRevision.findFirst({ where: { timesheet: { employeeId: batch.employeeId, month: batch.month } } })) {
        throw conflict("TIMESHEET_REFERENCES_IMPORT", "A preserved timesheet revision may reference the imported data");
      }
      await tx.historicalDay.updateMany({ where: { batchId: batch.id }, data: { accepted: false } });
      const saved = await tx.importBatch.update({ where: { id: batch.id }, data: {
        status: "REVERSED", version: { increment: 1 }, metadata: { ...current.metadata, reversalReason: reason },
      } });
      await audit(tx, req, "IMPORT_REVERSED", batch.id);
      return { id: saved.id, status: saved.status };
    });
    res.json(updated);
  });
  return router;
}
