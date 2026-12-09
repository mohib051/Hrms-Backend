import { Router } from "express";
import { z } from "zod";
import { employeeScope, requireRole } from "../auth/identity.js";
import { HttpError } from "../http-error.js";

const id = z.uuid();
const name = z.string().trim().min(1).max(120);
const profile = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{0,31}$/),
  name,
  designation: name.nullable().optional(),
  startDate: z.iso.date().transform((value) => new Date(`${value}T00:00:00.000Z`)),
  endDate: z.iso.date().transform((value) => new Date(`${value}T00:00:00.000Z`)).nullable().optional(),
  departmentId: id.nullable().optional(),
}).strict();
const invite = profile.extend({ email: z.email().max(254).trim().toLowerCase() });
const roles = ["EMPLOYEE", "MANAGER", "HR_ADMIN", "SYSTEM_ADMIN"];

const employeeFields = {
  id: true, code: true, name: true, designation: true, startDate: true, endDate: true,
  department: { select: { id: true, name: true } },
  user: { select: { email: true, active: true, authSubject: true } },
  managers: { where: { endsAt: null }, select: { manager: { select: { id: true, name: true, code: true } } } },
  projects: { where: { endsAt: null }, select: { project: { select: { id: true, name: true } } } },
};

function employeeView({ user, managers, projects, ...employee }) {
  return {
    ...employee,
    startDate: employee.startDate.toISOString().slice(0, 10),
    endDate: employee.endDate?.toISOString().slice(0, 10) ?? null,
    email: user.email, active: user.active, invitationPending: !user.authSubject,
    manager: managers[0]?.manager ?? null,
    projects: projects.map(({ project }) => project),
  };
}

function hr(req) {
  requireRole(req.identity, "HR_ADMIN");
}

function notFound() {
  return new HttpError(404, "NOT_FOUND", "Employee not found");
}

function audit(tx, req, action, targetId) {
  return tx.auditLog.create({
    data: { actorId: req.identity.userId, action, targetId, requestId: req.id },
  });
}

async function getEmployee(db, employeeId) {
  const employee = await db.employee.findUnique({ where: { id: employeeId }, include: { user: true } });
  if (!employee) throw notFound();
  return employee;
}

async function lockAssignments(tx) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(4310202)`;
}

async function prepareSignIn(req, provider, employeeId) {
  const employee = await getEmployee(req.db, employeeId);
  if (!employee.user.active) {
    throw new HttpError(409, "INVITE_NOT_PENDING", "The invitation is no longer pending");
  }
  if (employee.user.authSubject) {
    const existing = await provider.getUser(employee.user.authSubject);
    if (req.identity.emailCodeOnboarding) {
      if (existing.id !== employee.user.authSubject || existing.is_anonymous
        || existing.email?.toLowerCase() !== employee.user.email.toLowerCase()) {
        throw new HttpError(409, "IDENTITY_MISMATCH", "The linked sign-in account does not match the employee work email");
      }
      if (!existing.email_confirmed_at) {
        await provider.confirmPasswordlessEmployee(employee.user.authSubject);
        await audit(req.db, req, "EMAIL_CODE_ACCESS_ENABLED", employeeId);
      }
      return "CODE_READY";
    }
    if (existing.email_confirmed_at) {
      throw new HttpError(409, "INVITE_NOT_PENDING", "The employee has already accepted the invitation");
    }
  }
  const passwordless = req.identity.emailCodeOnboarding;
  const { id: subject } = await (passwordless
    ? provider.createPasswordlessEmployee(employee.user.email)
    : provider.invite(employee.user.email));
  if (!id.safeParse(subject).success || (employee.user.authSubject && employee.user.authSubject !== subject)) {
    throw new HttpError(503, "AUTH_UNAVAILABLE", "The invitation could not be linked");
  }
  await req.db.$transaction(async (tx) => {
    const linked = await tx.appUser.updateMany({
      where: { id: employee.userId, authSubject: employee.user.authSubject, active: true },
      data: { authSubject: subject },
    });
    if (!linked.count) throw new HttpError(409, "INVITE_NOT_PENDING", "The invitation is no longer pending");
    await audit(tx, req, passwordless ? "EMAIL_CODE_ACCESS_ENABLED" : "INVITE_SENT", employeeId);
  });
  return passwordless ? "CODE_READY" : "SENT";
}

export function createDirectory(provider) {
  const router = Router();

  router.get("/employees", async (req, res) => {
    const limit = z.coerce.number().int().min(1).max(100).default(25).parse(req.query.limit);
    const cursor = id.optional().parse(req.query.cursor);
    const search = z.string().trim().max(120).optional().parse(req.query.search);
    const selected = id.optional().parse(req.query.employeeId);
    const departmentId = z.union([id, z.literal("unassigned")]).optional().parse(req.query.departmentId);
    const active = z.enum(["true", "false"]).optional().parse(req.query.active);
    const employees = await req.db.employee.findMany({
      where: {
        AND: [
          employeeScope(req.identity),
          ...(selected ? [{ id: selected }] : []),
          ...(departmentId ? [{ departmentId: departmentId === "unassigned" ? null : departmentId }] : []),
          ...(active ? [{ user: { active: active === "true" } }] : []),
          ...(cursor ? [{ id: { gt: cursor } }] : []),
          ...(search ? [{ OR: [
            { name: { contains: search, mode: "insensitive" } },
            { code: { contains: search, mode: "insensitive" } },
            { user: { email: { contains: search, mode: "insensitive" } } },
          ] }] : []),
        ],
      },
      select: employeeFields, orderBy: { id: "asc" }, take: limit + 1,
    });
    res.json({
      items: employees.slice(0, limit).map(employeeView),
      nextCursor: employees.length > limit ? employees[limit - 1].id : null,
    });
  });

  router.get("/employees/:id", async (req, res) => {
    const employee = await req.db.employee.findFirst({
      where: { AND: [{ id: id.parse(req.params.id) }, employeeScope(req.identity)] },
      select: employeeFields,
    });
    if (!employee) throw notFound();
    res.json(employeeView(employee));
  });

  router.post("/employees", async (req, res) => {
    hr(req);
    const { email, departmentId, ...data } = invite.parse(req.body);
    if (data.endDate && data.endDate < data.startDate) {
      throw new HttpError(422, "INVALID_PERIOD", "Employment end must be on or after its start");
    }
    const employee = await req.db.$transaction(async (tx) => {
      const created = await tx.employee.create({
        data: {
          ...data,
          ...(departmentId ? { department: { connect: { id: departmentId } } } : {}),
          user: { create: { email, roles: { create: { role: "EMPLOYEE" } } } },
        },
      });
      await audit(tx, req, "EMPLOYEE_CREATED", created.id);
      return created;
    });
    try {
      const invitation = await prepareSignIn(req, provider, employee.id);
      res.status(201).json({ id: employee.id, invitation });
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      res.status(201).json({ id: employee.id, invitation: "PENDING", invitationError: error.code });
    }
  });

  router.post("/employees/:id/invite", async (req, res) => {
    hr(req);
    const invitation = await prepareSignIn(req, provider, id.parse(req.params.id));
    res.json({ invitation });
  });

  router.patch("/employees/:id", async (req, res) => {
    hr(req);
    const employeeId = id.parse(req.params.id);
    const data = profile.partial().parse(req.body);
    await req.db.$transaction(async (tx) => {
      const current = await tx.employee.findUniqueOrThrow({ where: { id: employeeId } });
      const end = data.endDate === undefined ? current.endDate : data.endDate;
      if (end && end < (data.startDate || current.startDate)) {
        throw new HttpError(422, "INVALID_PERIOD", "Employment end must be on or after its start");
      }
      await tx.employee.update({ where: { id: employeeId }, data });
      await audit(tx, req, "EMPLOYEE_UPDATED", employeeId);
    });
    res.status(204).end();
  });

  router.post("/employees/:id/deactivate", async (req, res) => {
    hr(req);
    const employeeId = id.parse(req.params.id);
    const subject = await req.db.$transaction(async (tx) => {
      await lockAssignments(tx);
      const employee = await getEmployee(tx, employeeId);
      if (employee.userId === req.identity.userId) {
        throw new HttpError(409, "SELF_DEACTIVATION", "You cannot deactivate your own account");
      }
      const protectedRole = await tx.userRole.findUnique({
        where: { userId_role: { userId: employee.userId, role: "SYSTEM_ADMIN" } },
      });
      if (protectedRole) requireRole(req.identity, "SYSTEM_ADMIN");
      const result = await tx.appUser.updateMany({
        where: { id: employee.userId, active: true }, data: { active: false, providerBanned: false },
      });
      if (result.count) {
        await tx.reportingAssignment.updateMany({
          where: { managerId: employeeId, endsAt: null }, data: { endsAt: new Date() },
        });
        await audit(tx, req, "EMPLOYEE_DEACTIVATED", employeeId);
      }
      return employee.user.authSubject;
    });
    if (subject) {
      try {
        const result = await req.db.$transaction(async (tx) => {
          await lockAssignments(tx);
          const current = await getEmployee(tx, employeeId);
          if (current.user.active || current.user.authSubject !== subject) {
            throw new HttpError(409, "ACCOUNT_CHANGED", "The account changed. Refresh and try again.");
          }
          if (!current.user.providerBanned) {
            await provider.ban(subject);
            await tx.appUser.update({ where: { id: current.userId }, data: { providerBanned: true } });
          }
          return { active: false, provider: "BLOCKED" };
        }, { timeout: 12000 });
        return res.json(result);
      } catch (error) {
        if (!(error instanceof HttpError) || error.code === "ACCOUNT_CHANGED") throw error;
        return res.json({ active: false, provider: "PENDING" });
      }
    }
    res.json({ active: false, provider: subject ? "BLOCKED" : "UNLINKED" });
  });

  router.post("/employees/:id/reactivate", async (req, res) => {
    hr(req);
    const employeeId = id.parse(req.params.id);
    await req.db.$transaction(async (tx) => {
      await lockAssignments(tx);
      const employee = await getEmployee(tx, employeeId);
      if (employee.user.active) return;
      const privileged = await tx.userRole.findUnique({
        where: { userId_role: { userId: employee.userId, role: "SYSTEM_ADMIN" } },
      });
      if (privileged) requireRole(req.identity, "SYSTEM_ADMIN");
      if (employee.user.authSubject) {
        if (!employee.user.providerBanned) {
          throw new HttpError(409, "PROVIDER_UPDATE_PENDING", "Finish provider deactivation before restoring access");
        }
        await provider.unban(employee.user.authSubject);
      }
      await tx.appUser.update({
        where: { id: employee.userId },
        data: { active: true, providerBanned: false,
          loginAfter: employee.user.authSubject ? new Date((Math.floor(Date.now() / 1000) + 1) * 1000) : null },
      });
      await audit(tx, req, "EMPLOYEE_REACTIVATED", employeeId);
    }, { timeout: 12000 });
    res.json({ active: true });
  });

  router.put("/employees/:id/roles", async (req, res) => {
    requireRole(req.identity, "SYSTEM_ADMIN");
    const employeeId = id.parse(req.params.id);
    const { additionalRoles } = z.object({
      additionalRoles: z.array(z.enum(roles.slice(1))).max(3),
    }).strict().parse(req.body);
    await req.db.$transaction(async (tx) => {
      await lockAssignments(tx);
      const employee = await getEmployee(tx, employeeId);
      if (employee.userId === req.identity.userId) {
        throw new HttpError(409, "SELF_ROLE_CHANGE", "You cannot change your own roles");
      }
      await tx.userRole.deleteMany({ where: { userId: employee.userId, role: { not: "EMPLOYEE" } } });
      if (additionalRoles.length) {
        await tx.userRole.createMany({
          data: [...new Set(additionalRoles)].map((role) => ({ userId: employee.userId, role })),
        });
      }
      if (!additionalRoles.includes("MANAGER")) {
        await tx.reportingAssignment.updateMany({
          where: { managerId: employeeId, endsAt: null }, data: { endsAt: new Date() },
        });
      }
      await audit(tx, req, "EMPLOYEE_ROLES_UPDATED", employeeId);
    });
    res.status(204).end();
  });

  router.put("/employees/:id/manager", async (req, res) => {
    hr(req);
    const employeeId = id.parse(req.params.id);
    const { managerId } = z.object({ managerId: id.nullable() }).strict().parse(req.body);
    await req.db.$transaction(async (tx) => {
      await lockAssignments(tx);
      await getEmployee(tx, employeeId);
      if (managerId) {
        const manager = await tx.employee.findFirst({ where: {
          id: managerId, user: { active: true, roles: { some: { role: "MANAGER" } } },
        } });
        if (!manager) throw new HttpError(422, "INVALID_MANAGER", "Select an active manager");
        const seen = new Set([employeeId]);
        let current = managerId;
        while (current) {
          if (seen.has(current)) throw new HttpError(409, "REPORTING_CYCLE", "This assignment creates a reporting cycle");
          seen.add(current);
          const parent = await tx.reportingAssignment.findFirst({ where: { employeeId: current, endsAt: null } });
          current = parent?.managerId;
        }
      }
      const existing = await tx.reportingAssignment.findFirst({ where: { employeeId, endsAt: null } });
      if ((existing?.managerId ?? null) === managerId) return;
      const now = new Date();
      if (existing) await tx.reportingAssignment.update({ where: { id: existing.id }, data: { endsAt: now } });
      if (managerId) await tx.reportingAssignment.create({ data: { employeeId, managerId, startsAt: now } });
      await audit(tx, req, "EMPLOYEE_MANAGER_UPDATED", employeeId);
    });
    res.status(204).end();
  });

  router.put("/employees/:id/projects", async (req, res) => {
    hr(req);
    const employeeId = id.parse(req.params.id);
    const { projectIds } = z.object({ projectIds: z.array(id).max(50) }).strict().parse(req.body);
    await req.db.$transaction(async (tx) => {
      await lockAssignments(tx);
      await getEmployee(tx, employeeId);
      const active = await tx.employeeProject.findMany({ where: { employeeId, endsAt: null } });
      const requested = new Set(projectIds);
      const current = new Set(active.map(({ projectId }) => projectId));
      const removed = active.filter(({ projectId }) => !requested.has(projectId)).map(({ id }) => id);
      const added = [...requested].filter((projectId) => !current.has(projectId));
      if (!removed.length && !added.length) return;
      const now = new Date();
      if (removed.length) await tx.employeeProject.updateMany({ where: { id: { in: removed } }, data: { endsAt: now } });
      if (added.length) await tx.employeeProject.createMany({
        data: added.map((projectId) => ({ employeeId, projectId, startsAt: now })),
      });
      await audit(tx, req, "EMPLOYEE_PROJECTS_UPDATED", employeeId);
    });
    res.status(204).end();
  });

  for (const [path, model] of [["departments", "department"], ["clients", "client"], ["projects", "project"]]) {
    const schema = model === "project" ? z.object({ name, clientId: id }) : z.object({ name });
    router.get(`/${path}`, async (req, res) => {
      hr(req);
      const cursor = id.optional().parse(req.query.cursor);
      const items = await req.db[model].findMany({
        where: cursor ? { id: { gt: cursor } } : {}, orderBy: { id: "asc" }, take: 101,
      });
      res.json({ items: items.slice(0, 100), nextCursor: items.length > 100 ? items[99].id : null });
    });
    router.post(`/${path}`, async (req, res) => {
      hr(req);
      const data = schema.strict().parse(req.body);
      const item = await req.db.$transaction(async (tx) => {
        const created = await tx[model].create({ data });
        await audit(tx, req, `${model.toUpperCase()}_CREATED`, created.id);
        return created;
      });
      res.status(201).json(item);
    });
  }

  return router;
}
