import "dotenv/config";
import { randomUUID } from "node:crypto";
import cors from "cors";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { ZodError } from "zod";
import { authenticate } from "./src/auth/identity.js";
import { createAuthProvider } from "./src/auth/provider.js";
import { checkDatabase, getDatabase } from "./src/database.js";
import { createDirectory } from "./src/employees/directory.js";
import { HttpError } from "./src/http-error.js";
import { createAttendance } from "./src/work/attendance.js";
import { createTasks } from "./src/work/tasks.js";
import { createLeave } from "./src/work/leave.js";
import { createTimesheets } from "./src/work/timesheets.js";
import { createReports } from "./src/work/reports.js";
import { createMaintenance } from "./src/work/maintenance.js";
import { createImports } from "./src/spreadsheets/imports.js";
import { createPayroll } from "./src/work/payroll.js";
import { createPayrollStorage } from "./src/work/payrollStorage.js";

export function createApp({
  frontendOrigins = (process.env.FRONTEND_ORIGINS ?? process.env.FRONTEND_URL
    ?? "http://localhost:5173").split(",").map((origin) => origin.trim()),
  probeDatabase = checkDatabase,
  getDb = getDatabase,
  provider = createAuthProvider(),
  payrollStorage = createPayrollStorage(),
} = {}) {
  for (const origin of frontendOrigins) {
    const url = URL.parse(origin);
    if (!url || !["http:", "https:"].includes(url.protocol) || url.origin !== origin) {
      throw new Error("FRONTEND_ORIGINS must contain exact HTTP origins");
    }
  }

  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    req.id = randomUUID();
    res.set("X-Request-Id", req.id);
    next();
  });
  app.use(helmet(), cors({ origin: frontendOrigins }));
  app.use("/api/v1/timesheets", express.json({ limit: "512kb" }));
  app.use(express.json({ limit: "64kb" }));

  app.get("/api/v1/health/live", (_req, res) => res.json({ status: "ok" }));
  app.get("/api/v1/health/ready", async (req, res) => {
    try {
      await probeDatabase();
      res.json({ status: "ready" });
    } catch {
      sendError(req, res, 503, "DATABASE_UNAVAILABLE", "Database unavailable");
    }
  });
  app.get("/", async (_req, res) => {
    try {
      await probeDatabase();
      res.json({
        success: true,
        message: "HRMS Backend is running successfully",
        server: "Running",
        database: "Connected",
        orm: "Prisma configured",
        timestamp: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({ success: false, server: "Running", database: "Disconnected" });
    }
  });

  const auth = authenticate({ getDb, provider });
  app.get("/api/v1/auth/me", auth, (req, res) => res.json(req.identity));
  const directoryPaths = ["employees", "departments", "clients", "projects"];
  const protectedPaths = [...directoryPaths, "attendance", "calendar", "holidays", "work-schedules",
    "daily-tasks", "leaves", "leave-policies", "timesheets", "dashboard", "reports", "imports", "notifications", "audit-logs", "payroll"]
    .map((path) => `/api/v1/${path}`);
  app.use(protectedPaths, auth);
  app.use(protectedPaths,
    rateLimit({
      windowMs: 60_000,
      limit: 60,
      keyGenerator: (req) => req.identity.userId,
      skip: (req) => ["GET", "HEAD", "OPTIONS"].includes(req.method),
      handler: (req, res) => sendError(req, res, 429, "RATE_LIMITED", "Try again shortly"),
    }));
  app.use("/api/v1", createDirectory(provider));
  app.use("/api/v1", createAttendance(), createTasks(), createLeave(), createTimesheets(),
    createReports(), createImports(), createPayroll(payrollStorage), createMaintenance(getDb, payrollStorage));

  app.use((req, res) => sendError(req, res, 404, "NOT_FOUND", "Route not found"));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof HttpError) return sendError(req, res, error.status, error.code, error.message);
    if (error instanceof ZodError) {
      return sendError(req, res, 422, "INVALID_INPUT", "Check the request fields");
    }
    if (error.code === "P2002") return sendError(req, res, 409, "DUPLICATE", "This record already exists");
    if (error.code === "P2003") return sendError(req, res, 422, "INVALID_REFERENCE", "A related record does not exist");
    if (error.code === "P2025") return sendError(req, res, 404, "NOT_FOUND", "Record not found");
    if (["P2021", "P2022"].includes(error.code)) {
      console.error({ requestId: req.id, code: "DATABASE_SCHEMA_OUTDATED", cause: error.code });
      const message = req.path.startsWith("/api/v1/payroll")
        ? "Apply the pending payroll migration from hrms-backend with npx prisma migrate deploy, then rebuild and restart the backend."
        : "Apply the pending HRMS database migrations";
      return sendError(req, res, 503, "DATABASE_SCHEMA_OUTDATED", message);
    }
    if (error.type === "entity.parse.failed") {
      return sendError(req, res, 400, "INVALID_JSON", "Request body must be valid JSON");
    }
    if (error.type === "entity.too.large") {
      return sendError(req, res, 413, "PAYLOAD_TOO_LARGE", "Request body exceeds the size limit");
    }
    console.error({ requestId: req.id, code: "INTERNAL_ERROR", type: error.name, cause: error.code });
    return sendError(req, res, 500, "INTERNAL_ERROR", "Unexpected server error");
  });
  return app;
}

function sendError(req, res, status, code, message) {
  return res.status(status).json({ error: { code, message, requestId: req.id } });
}

export default createApp();
