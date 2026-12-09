import { Router } from "express";
import { z } from "zod";
import { HttpError } from "../http-error.js";
import { addDays, audit, checkEditable, date, datesBetween, dayOf, invalid, own, scopedEmployee, uuid, withEmployee } from "./shared.js";

const fields = z.object({
  workDate: date,
  title: z.string().trim().min(1).max(500),
  remarks: z.string().trim().max(2000).nullable().optional(),
  status: z.enum(["IN_PROGRESS", "COMPLETED", "BLOCKED"]),
  projectId: uuid.nullable().optional(),
  projectName: z.string().trim().min(1).max(120).nullable().optional(),
}).strict();

async function prepareTask(tx, employee, data, existing) {
  const workDate = data.workDate ?? existing?.workDate;
  if (workDate > dayOf() || workDate < employee.startDate || (employee.endDate && workDate > employee.endDate)) {
    throw invalid("Choose an eligible work date");
  }
  await checkEditable(tx, employee.id, workDate);

  const resolveName = data.projectName !== undefined && data.projectId === undefined;
  const explicitId = resolveName ? null : data.projectId !== undefined ? data.projectId : existing?.projectId;
  const association = explicitId ? { projectId: explicitId }
    : resolveName && data.projectName ? { project: { name: { equals: data.projectName, mode: "insensitive" } } } : null;
  const matches = new Set();
  if (association) {
    const assignments = await tx.employeeProject.findMany({
      where: { employeeId: employee.id, ...association },
      select: { projectId: true, startsAt: true, endsAt: true },
    });
    for (const { projectId, startsAt, endsAt } of assignments) {
      if (dayOf(startsAt) <= workDate && (!endsAt || dayOf(endsAt) >= workDate)) matches.add(projectId);
    }
  }
  if (explicitId && !matches.has(explicitId)) throw invalid("This project was not assigned on the work date");
  if (!resolveName) return data;
  const projectId = matches.has(existing?.projectId) ? existing.projectId
    : matches.size === 1 ? matches.values().next().value : null;
  return { ...data, projectId };
}

export function createTasks() {
  const router = Router();
  router.get("/daily-tasks", async (req, res) => {
    const employee = await scopedEmployee(req);
    const through = date.optional().parse(req.query.through) || dayOf();
    const from = date.optional().parse(req.query.from) || addDays(through, -30);
    datesBetween(from, through);
    const items = await req.db.dailyTask.findMany({
      where: { employeeId: employee.id, deletedAt: null, workDate: { gte: from, lte: through } },
      include: { project: { select: { name: true } } },
      orderBy: [{ workDate: "desc" }, { updatedAt: "desc" }], take: 201,
    });
    res.json({ items: items.slice(0, 200), truncated: items.length > 200 });
  });
  router.post("/daily-tasks", async (req, res) => {
    const employee = await scopedEmployee(req, own(req));
    const data = fields.parse(req.body);
    const row = await withEmployee(req.db, employee.id, async (tx) => {
      const fields = await prepareTask(tx, employee, data);
      const created = await tx.dailyTask.create({ data: { ...fields, employeeId: employee.id } });
      await audit(tx, req, "TASK_CREATED", created.id);
      return created;
    });
    res.status(201).json(row);
  });
  for (const method of ["patch", "delete"]) router[method]("/daily-tasks/:id", async (req, res) => {
    const employee = await scopedEmployee(req, own(req));
    const id = uuid.parse(req.params.id);
    const data = method === "patch" ? fields.partial().parse(req.body) : { deletedAt: new Date() };
    await withEmployee(req.db, employee.id, async (tx) => {
      const item = await tx.dailyTask.findFirst({ where: { id, employeeId: employee.id, deletedAt: null } });
      if (!item) throw new HttpError(404, "NOT_FOUND", "Daily update not found");
      await checkEditable(tx, employee.id, item.workDate);
      const fields = method === "patch" ? await prepareTask(tx, employee, data, item) : data;
      await tx.dailyTask.update({ where: { id }, data: fields });
      await audit(tx, req, method === "patch" ? "TASK_UPDATED" : "TASK_REMOVED", id);
    });
    res.status(204).end();
  });
  return router;
}
