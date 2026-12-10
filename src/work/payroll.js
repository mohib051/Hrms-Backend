import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Router } from "express";
import { z } from "zod";
import { requireRole } from "../auth/identity.js";
import { HttpError } from "../http-error.js";
import { audit, conflict, dateKey, dayOf, invalid, month, own, scopedEmployee, uuid, withEmployee } from "./shared.js";
import { maxPayslipBytes, pdfType, verifyPayslipPdf } from "./payrollStorage.js";

const draftStatuses = ["UPLOAD_PENDING", "READY"];
const readableStatuses = ["READY", "PUBLISHED", "SUPERSEDED"];
const signWindow = 30 * 60_000;
const cleanupAge = 3 * 60 * 60_000;
const revisionFields = { id: true, revision: true, status: true, byteSize: true, createdAt: true, publishedAt: true, replacesRevision: true };
const orderedRevisions = { select: revisionFields, orderBy: { revision: "desc" } };
const employeeFields = { select: { id: true, code: true, name: true } };
const revisionInput = z.number().int().positive().nullable();
const uploadInput = z.object({
  idempotencyKey: uuid, employeeId: uuid, payMonth: month, byteSize: z.number().int().min(1).max(maxPayslipBytes),
  replacesRevision: revisionInput,
}).strict();
const notFound = () => new HttpError(404, "NOT_FOUND", "Payslip not found");
const changed = () => conflict("PAYSLIP_CHANGED", "The published payslip changed. Reload payroll before continuing.");

function requirePayrollAdmin(req) {
  requireRole(req.identity, "HR_ADMIN", "SYSTEM_ADMIN");
  if (!["HR_ADMIN", "SYSTEM_ADMIN"].every((role) => req.identity.roles.includes(role))) {
    throw new HttpError(403, "FORBIDDEN", "Payroll requires HR and system administration access");
  }
}

function formatRevision(row) {
  const { id, payslipId, revision, status } = row;
  return { id, payslipId, revision, status };
}

async function findRevision(req) {
  const row = await req.db.payslipRevision.findUnique({
    where: { id: uuid.parse(req.params.id) }, include: { payslip: true },
  });
  if (!row) throw notFound();
  return row;
}

async function sendPdf(req, res, storage, row, payMonth) {
  const file = await storage.read(row.objectKey);
  try {
    await audit(req.db, req, "PAYSLIP_DOWNLOAD_AUTHORIZED", row.id);
  } catch (error) {
    await file.cancel();
    throw error;
  }
  res.type(pdfType);
  res.attachment(`payslip-${payMonth}.pdf`);
  await pipeline(Readable.fromWeb(file), res);
}

export function createPayroll(storage) {
  const router = Router();
  router.use("/payroll", (_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    next();
  });
  router.use("/payroll/admin", (req, _res, next) => {
    requirePayrollAdmin(req);
    next();
  });

  router.get("/payroll/me", async (req, res) => {
    const employeeId = own(req);
    const year = z.string().regex(/^20\d{2}$/).optional().parse(req.query.year);
    const cursor = month.optional().parse(req.query.cursor);
    const filter = { employeeId, revisions: { some: { status: "PUBLISHED" } } };
    const [rows, periods] = await Promise.all([
      req.db.payslip.findMany({
        where: { ...filter, payMonth: { startsWith: year, lt: cursor } }, orderBy: { payMonth: "desc" }, take: 25,
        select: { id: true, payMonth: true, revisions: { where: { status: "PUBLISHED" }, select: { publishedAt: true } } },
      }),
      req.db.payslip.findMany({ where: filter, select: { payMonth: true }, orderBy: { payMonth: "desc" } }),
    ]);
    const currentMonth = dateKey(dayOf()).slice(0, 7);
    res.json({
      items: rows.slice(0, 24).map(({ id, payMonth, revisions }) => ({ id, payMonth, publishedAt: revisions[0].publishedAt })),
      years: [...new Set(periods.map(({ payMonth }) => payMonth.slice(0, 4)))],
      currentMonth,
      currentPublished: periods.some(({ payMonth }) => payMonth === currentMonth),
      nextCursor: rows.length > 24 ? rows[23].payMonth : null,
    });
  });

  router.get("/payroll/me/payslips/:id/download", async (req, res) => {
    const employeeId = own(req);
    const row = await req.db.payslipRevision.findFirst({
      where: { payslip: { id: uuid.parse(req.params.id), employeeId }, status: "PUBLISHED" },
      select: { id: true, objectKey: true, payslip: { select: { payMonth: true } } },
    });
    if (!row) throw notFound();
    await sendPdf(req, res, storage, row, row.payslip.payMonth);
  });

  router.get("/payroll/admin", async (req, res) => {
    const employeeId = uuid.optional().parse(req.query.employeeId);
    const payMonth = month.optional().parse(req.query.month);
    const cursor = uuid.optional().parse(req.query.cursor);
    const rows = await req.db.payslip.findMany({
      where: { employeeId, payMonth, id: cursor ? { lt: cursor } : undefined,
        revisions: { some: { status: { not: "DISCARDED" } } } },
      orderBy: { id: "desc" }, take: 26,
      include: { employee: employeeFields, revisions: { ...orderedRevisions, where: { status: { in: [...draftStatuses, "PUBLISHED"] } } } },
    });
    res.json({ items: rows.slice(0, 25), nextCursor: rows.length > 25 ? rows[24].id : null });
  });

  // Match only exact employee codes. The admin still reviews the proposed mapping.
  router.post("/payroll/admin/matches", async (req, res) => {
    const { codes } = z.object({ codes: z.array(z.string().regex(/^[A-Z0-9][A-Z0-9_-]{0,31}$/)).max(50) }).strict().parse(req.body);
    res.json({ items: await req.db.employee.findMany({ where: { code: { in: codes } }, select: employeeFields.select }) });
  });

  router.get("/payroll/admin/payslips/:id", async (req, res) => {
    const before = z.coerce.number().int().positive().optional().parse(req.query.before);
    const row = await req.db.payslip.findUnique({
      where: { id: uuid.parse(req.params.id) },
      include: { employee: employeeFields, revisions: { ...orderedRevisions, where: { revision: { lt: before } }, take: 51 } },
    });
    if (!row) throw notFound();
    res.json({ ...row, revisions: row.revisions.slice(0, 50), nextBefore: row.revisions[50] ? row.revisions[49].revision : null });
  });

  router.post("/payroll/admin/uploads", async (req, res) => {
    const { employeeId, payMonth, byteSize, idempotencyKey, replacesRevision } = uploadInput.parse(req.body);
    if (payMonth > dateKey(dayOf()).slice(0, 7)) throw invalid("Choose the current month or an earlier pay month");
    const employee = await scopedEmployee(req, employeeId);
    const row = await withEmployee(req.db, employee.id, async (tx) => {
      const where = { employeeId_payMonth: { employeeId, payMonth } };
      const sheet = await tx.payslip.upsert({ where, update: {}, create: { employeeId, payMonth } });
      const existing = await tx.payslipRevision.findUnique({ where: { id: idempotencyKey } });
      if (existing) {
        if (existing.payslipId !== sheet.id || existing.byteSize !== byteSize || existing.replacesRevision !== replacesRevision
          || existing.uploadedById !== req.identity.userId) throw conflict("UPLOAD_KEY_USED", "Start a new upload for this file");
        return existing;
      }
      const published = await tx.payslipRevision.findFirst({ where: { payslipId: sheet.id, status: "PUBLISHED" } });
      if ((published?.revision ?? null) !== replacesRevision) throw changed();
      const draft = await tx.payslipRevision.findFirst({ where: { payslipId: sheet.id, status: { in: draftStatuses } } });
      if (draft) throw conflict("PAYSLIP_DRAFT_EXISTS", "Review or discard the existing draft for this employee and month");
      const latest = await tx.payslipRevision.findFirst({ where: { payslipId: sheet.id }, orderBy: { revision: "desc" } });
      const saved = await tx.payslipRevision.create({ data: {
        id: idempotencyKey, payslipId: sheet.id, revision: (latest?.revision ?? 0) + 1, replacesRevision, byteSize,
        uploadedById: req.identity.userId, objectKey: `${sheet.id}/${idempotencyKey}.pdf`,
      } });
      await audit(tx, req, "PAYSLIP_UPLOAD_STARTED", saved.id);
      return saved;
    });
    if (!draftStatuses.includes(row.status)) throw changed();
    const uploadUrl = row.status === "UPLOAD_PENDING" && Date.now() - row.createdAt.getTime() < signWindow
      ? await storage.createUpload(row.objectKey) : null;
    res.status(201).json({ ...formatRevision(row), uploadUrl });
  });

  router.post("/payroll/admin/revisions/:id/verify", async (req, res) => {
    const row = await findRevision(req);
    if (row.status === "READY") return res.json(formatRevision(row));
    if (row.status !== "UPLOAD_PENDING") throw changed();
    const hash = await verifyPayslipPdf(await storage.read(row.objectKey), row.byteSize);
    const updated = await withEmployee(req.db, row.payslip.employeeId, async (tx) => {
      const current = await tx.payslipRevision.findUniqueOrThrow({ where: { id: row.id } });
      if (current.status === "READY") return current;
      if (current.status !== "UPLOAD_PENDING") throw changed();
      const saved = await tx.payslipRevision.update({ where: { id: row.id }, data: { status: "READY", sha256: hash } });
      await audit(tx, req, "PAYSLIP_UPLOAD_VERIFIED", row.id);
      return saved;
    });
    res.json(formatRevision(updated));
  });

  router.post("/payroll/admin/revisions/:id/publish", async (req, res) => {
    const row = await findRevision(req);
    const updated = await withEmployee(req.db, row.payslip.employeeId, async (tx) => {
      const current = await tx.payslipRevision.findUniqueOrThrow({ where: { id: row.id } });
      if (current.status === "PUBLISHED") return current;
      if (current.status !== "READY") throw conflict("PAYSLIP_NOT_READY", "Verify the PDF before publishing");
      const prior = await tx.payslipRevision.findFirst({ where: { payslipId: current.payslipId, status: "PUBLISHED" } });
      if ((prior?.revision ?? null) !== current.replacesRevision) throw changed();
      if (prior) await tx.payslipRevision.update({ where: { id: prior.id }, data: { status: "SUPERSEDED" } });
      const saved = await tx.payslipRevision.update({ where: { id: row.id }, data: { status: "PUBLISHED", publishedAt: new Date() } });
      await audit(tx, req, prior ? "PAYSLIP_REPLACED" : "PAYSLIP_PUBLISHED", row.id);
      return saved;
    });
    res.json(formatRevision(updated));
  });

  router.post("/payroll/admin/revisions/:id/discard", async (req, res) => {
    const row = await findRevision(req);
    const updated = await withEmployee(req.db, row.payslip.employeeId, async (tx) => {
      const current = await tx.payslipRevision.findUniqueOrThrow({ where: { id: row.id } });
      if (current.status === "DISCARDED") return current;
      if (!draftStatuses.includes(current.status)) throw changed();
      const saved = await tx.payslipRevision.update({ where: { id: row.id }, data: { status: "DISCARDED" } });
      await audit(tx, req, "PAYSLIP_DRAFT_DISCARDED", row.id);
      return saved;
    });
    res.json(formatRevision(updated));
  });

  router.get("/payroll/admin/revisions/:id/download", async (req, res) => {
    const row = await findRevision(req);
    if (!readableStatuses.includes(row.status)) throw notFound();
    await sendPdf(req, res, storage, row, row.payslip.payMonth);
  });
  return router;
}

export async function cleanupPayroll(db, storage, now = new Date()) {
  const createdAt = { lt: new Date(now.getTime() - cleanupAge) };
  const where = { status: { in: ["UPLOAD_PENDING", "DISCARDED"] }, cleanedAt: null, createdAt };
  const rows = await db.payslipRevision.findMany({ where, orderBy: { createdAt: "asc" }, take: 8,
    select: { id: true, objectKey: true } });
  for (const row of rows) {
    // Claim only unfinished uploads. This state transition prevents a concurrent verification or publication.
    const claimed = await db.payslipRevision.updateMany({ where: { ...where, id: row.id }, data: { status: "DISCARDED" } });
    if (!claimed.count) continue;
    await storage.remove(row.objectKey);
    await db.payslipRevision.update({ where: { id: row.id }, data: { cleanedAt: now } });
  }
  return { checked: rows.length, more: rows.length === 8 };
}
