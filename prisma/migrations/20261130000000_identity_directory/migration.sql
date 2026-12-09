-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "hrms";
REVOKE ALL ON SCHEMA "hrms" FROM PUBLIC;

-- CreateEnum
CREATE TYPE "hrms"."Role" AS ENUM ('EMPLOYEE', 'MANAGER', 'HR_ADMIN', 'SYSTEM_ADMIN');

-- CreateTable
CREATE TABLE "hrms"."AppUser" (
    "id" UUID NOT NULL,
    "authSubject" UUID,
    "email" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "AppUser_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."UserRole" (
    "userId" UUID NOT NULL,
    "role" "hrms"."Role" NOT NULL,

    CONSTRAINT "UserRole_pkey" PRIMARY KEY ("userId","role")
);

-- CreateTable
CREATE TABLE "hrms"."Employee" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "designation" TEXT,
    "startDate" DATE NOT NULL,
    "departmentId" UUID,

    CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."Department" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."ReportingAssignment" (
    "id" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "managerId" UUID NOT NULL,
    "startsAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endsAt" TIMESTAMPTZ,

    CONSTRAINT "ReportingAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."Client" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "Client_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."Project" (
    "id" UUID NOT NULL,
    "clientId" UUID NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "Project_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."EmployeeProject" (
    "id" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "projectId" UUID NOT NULL,
    "startsAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endsAt" TIMESTAMPTZ,

    CONSTRAINT "EmployeeProject_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."AuditLog" (
    "id" UUID NOT NULL,
    "actorId" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "targetId" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "hrms"."ReportingAssignment"
  ADD CONSTRAINT "reporting_assignment_distinct_employees" CHECK ("employeeId" <> "managerId"),
  ADD CONSTRAINT "reporting_assignment_valid_period" CHECK ("endsAt" IS NULL OR "endsAt" >= "startsAt");

ALTER TABLE "hrms"."EmployeeProject"
  ADD CONSTRAINT "employee_project_valid_period" CHECK ("endsAt" IS NULL OR "endsAt" >= "startsAt");

CREATE UNIQUE INDEX "reporting_assignment_one_current"
  ON "hrms"."ReportingAssignment" ("employeeId") WHERE "endsAt" IS NULL;

CREATE UNIQUE INDEX "employee_project_one_current"
  ON "hrms"."EmployeeProject" ("employeeId", "projectId") WHERE "endsAt" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "AppUser_authSubject_key" ON "hrms"."AppUser"("authSubject");

-- CreateIndex
CREATE UNIQUE INDEX "AppUser_email_key" ON "hrms"."AppUser"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Employee_userId_key" ON "hrms"."Employee"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "Employee_code_key" ON "hrms"."Employee"("code");

-- CreateIndex
CREATE INDEX "Employee_departmentId_idx" ON "hrms"."Employee"("departmentId");

-- CreateIndex
CREATE UNIQUE INDEX "Department_name_key" ON "hrms"."Department"("name");

-- CreateIndex
CREATE INDEX "ReportingAssignment_employeeId_endsAt_idx" ON "hrms"."ReportingAssignment"("employeeId", "endsAt");

-- CreateIndex
CREATE INDEX "ReportingAssignment_managerId_endsAt_idx" ON "hrms"."ReportingAssignment"("managerId", "endsAt");

-- CreateIndex
CREATE UNIQUE INDEX "Client_name_key" ON "hrms"."Client"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Project_clientId_name_key" ON "hrms"."Project"("clientId", "name");

-- CreateIndex
CREATE INDEX "EmployeeProject_employeeId_endsAt_idx" ON "hrms"."EmployeeProject"("employeeId", "endsAt");

-- CreateIndex
CREATE INDEX "EmployeeProject_projectId_idx" ON "hrms"."EmployeeProject"("projectId");

-- CreateIndex
CREATE INDEX "AuditLog_targetId_createdAt_idx" ON "hrms"."AuditLog"("targetId", "createdAt");

-- AddForeignKey
ALTER TABLE "hrms"."UserRole" ADD CONSTRAINT "UserRole_userId_fkey" FOREIGN KEY ("userId") REFERENCES "hrms"."AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."Employee" ADD CONSTRAINT "Employee_userId_fkey" FOREIGN KEY ("userId") REFERENCES "hrms"."AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."Employee" ADD CONSTRAINT "Employee_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "hrms"."Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."ReportingAssignment" ADD CONSTRAINT "ReportingAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."ReportingAssignment" ADD CONSTRAINT "ReportingAssignment_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."Project" ADD CONSTRAINT "Project_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "hrms"."Client"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."EmployeeProject" ADD CONSTRAINT "EmployeeProject_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."EmployeeProject" ADD CONSTRAINT "EmployeeProject_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrms"."Project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."AuditLog" ADD CONSTRAINT "AuditLog_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "hrms"."AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
