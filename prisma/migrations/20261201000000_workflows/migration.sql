-- CreateEnum
CREATE TYPE "hrms"."RequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'RETURNED', 'CANCELED', 'CANCEL_REQUESTED');

-- CreateEnum
CREATE TYPE "hrms"."TaskStatus" AS ENUM ('IN_PROGRESS', 'COMPLETED', 'BLOCKED');

-- CreateEnum
CREATE TYPE "hrms"."TimesheetState" AS ENUM ('DRAFT', 'SUBMITTED', 'RETURNED', 'APPROVED');

-- CreateTable
CREATE TABLE "hrms"."WorkSchedule" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "minutes" INTEGER[],

    CONSTRAINT "WorkSchedule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."ScheduleAssignment" (
    "id" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "scheduleId" UUID NOT NULL,
    "startsOn" DATE NOT NULL,

    CONSTRAINT "ScheduleAssignment_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."Holiday" (
    "date" DATE NOT NULL,
    "name" TEXT NOT NULL,

    CONSTRAINT "Holiday_pkey" PRIMARY KEY ("date")
);

-- CreateTable
CREATE TABLE "hrms"."AttendanceSession" (
    "id" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "workDate" DATE NOT NULL,
    "startedAt" TIMESTAMPTZ NOT NULL,
    "endedAt" TIMESTAMPTZ,
    "resolvedAt" TIMESTAMPTZ,

    CONSTRAINT "AttendanceSession_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."AttendanceBreak" (
    "id" UUID NOT NULL,
    "sessionId" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ NOT NULL,
    "endedAt" TIMESTAMPTZ,

    CONSTRAINT "AttendanceBreak_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."AttendanceCorrection" (
    "id" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "sessionId" UUID,
    "workDate" DATE NOT NULL,
    "startedAt" TIMESTAMPTZ NOT NULL,
    "endedAt" TIMESTAMPTZ NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "hrms"."RequestStatus" NOT NULL DEFAULT 'PENDING',
    "reviewerId" UUID,
    "reviewedAt" TIMESTAMPTZ,
    "reviewNote" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AttendanceCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."CommandReceipt" (
    "employeeId" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "response" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CommandReceipt_pkey" PRIMARY KEY ("employeeId","action","key")
);

-- CreateTable
CREATE TABLE "hrms"."DailyTask" (
    "id" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "projectId" UUID,
    "workDate" DATE NOT NULL,
    "title" TEXT NOT NULL,
    "remarks" TEXT,
    "status" "hrms"."TaskStatus" NOT NULL,
    "deletedAt" TIMESTAMPTZ,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "DailyTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."LeaveType" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "balanceRequired" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "LeaveType_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."LeavePolicy" (
    "id" UUID NOT NULL,
    "leaveTypeId" UUID NOT NULL,
    "startsOn" DATE NOT NULL,
    "annualUnits" INTEGER NOT NULL,
    "carryCapUnits" INTEGER NOT NULL DEFAULT 0,
    "accrual" TEXT NOT NULL DEFAULT 'MANUAL',

    CONSTRAINT "LeavePolicy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."LeaveRequest" (
    "id" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "leaveTypeId" UUID NOT NULL,
    "from" DATE NOT NULL,
    "through" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "status" "hrms"."RequestStatus" NOT NULL DEFAULT 'PENDING',
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeaveRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."LeaveSlot" (
    "requestId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "date" DATE NOT NULL,
    "half" INTEGER NOT NULL,
    "reserved" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "LeaveSlot_pkey" PRIMARY KEY ("requestId","date","half")
);

-- CreateTable
CREATE TABLE "hrms"."LeaveLedger" (
    "id" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "leaveTypeId" UUID NOT NULL,
    "requestId" UUID,
    "year" INTEGER NOT NULL,
    "units" INTEGER NOT NULL,
    "key" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeaveLedger_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."LeaveAction" (
    "id" UUID NOT NULL,
    "requestId" UUID NOT NULL,
    "actorId" UUID NOT NULL,
    "decision" "hrms"."RequestStatus" NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LeaveAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."Timesheet" (
    "id" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "month" TEXT NOT NULL,
    "state" "hrms"."TimesheetState" NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "Timesheet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."TimesheetRevision" (
    "timesheetId" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "snapshot" JSONB NOT NULL,
    "submittedAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submittedBy" UUID NOT NULL,

    CONSTRAINT "TimesheetRevision_pkey" PRIMARY KEY ("timesheetId","version")
);

-- CreateTable
CREATE TABLE "hrms"."TimesheetAction" (
    "id" UUID NOT NULL,
    "timesheetId" UUID NOT NULL,
    "version" INTEGER,
    "actorId" UUID NOT NULL,
    "state" "hrms"."TimesheetState" NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TimesheetAction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."ImportBatch" (
    "id" UUID NOT NULL,
    "fileHash" TEXT NOT NULL,
    "employeeId" UUID NOT NULL,
    "actorId" UUID NOT NULL,
    "month" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NEEDS_REVIEW',
    "version" INTEGER NOT NULL DEFAULT 1,
    "metadata" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ImportBatch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."HistoricalDay" (
    "id" UUID NOT NULL,
    "batchId" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "workDate" DATE NOT NULL,
    "reportedMinutes" INTEGER,
    "activity" TEXT,
    "comments" TEXT,
    "sourceRow" INTEGER NOT NULL,
    "raw" JSONB NOT NULL,
    "warnings" TEXT[],
    "accepted" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "HistoricalDay_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."Notification" (
    "id" UUID NOT NULL,
    "recipientId" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "readAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Notification_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "hrms"."JobCheckpoint" (
    "id" TEXT NOT NULL,
    "cursor" UUID,
    "completed" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "JobCheckpoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "WorkSchedule_name_key" ON "hrms"."WorkSchedule"("name");

-- CreateIndex
CREATE UNIQUE INDEX "ScheduleAssignment_employeeId_startsOn_key" ON "hrms"."ScheduleAssignment"("employeeId", "startsOn");

-- CreateIndex
CREATE INDEX "AttendanceSession_employeeId_workDate_idx" ON "hrms"."AttendanceSession"("employeeId", "workDate");

-- CreateIndex
CREATE INDEX "AttendanceBreak_sessionId_idx" ON "hrms"."AttendanceBreak"("sessionId");

-- CreateIndex
CREATE INDEX "AttendanceCorrection_employeeId_workDate_status_idx" ON "hrms"."AttendanceCorrection"("employeeId", "workDate", "status");

-- CreateIndex
CREATE INDEX "DailyTask_employeeId_workDate_idx" ON "hrms"."DailyTask"("employeeId", "workDate");

-- CreateIndex
CREATE UNIQUE INDEX "LeaveType_code_key" ON "hrms"."LeaveType"("code");

-- CreateIndex
CREATE UNIQUE INDEX "LeavePolicy_leaveTypeId_startsOn_key" ON "hrms"."LeavePolicy"("leaveTypeId", "startsOn");

-- CreateIndex
CREATE INDEX "LeaveRequest_employeeId_status_from_idx" ON "hrms"."LeaveRequest"("employeeId", "status", "from");

-- CreateIndex
CREATE INDEX "LeaveSlot_employeeId_date_idx" ON "hrms"."LeaveSlot"("employeeId", "date");

-- CreateIndex
CREATE UNIQUE INDEX "LeaveLedger_key_key" ON "hrms"."LeaveLedger"("key");

-- CreateIndex
CREATE INDEX "LeaveLedger_employeeId_leaveTypeId_year_idx" ON "hrms"."LeaveLedger"("employeeId", "leaveTypeId", "year");

-- CreateIndex
CREATE INDEX "LeaveAction_requestId_createdAt_idx" ON "hrms"."LeaveAction"("requestId", "createdAt");

-- CreateIndex
CREATE INDEX "Timesheet_month_state_idx" ON "hrms"."Timesheet"("month", "state");

-- CreateIndex
CREATE UNIQUE INDEX "Timesheet_employeeId_month_key" ON "hrms"."Timesheet"("employeeId", "month");

-- CreateIndex
CREATE INDEX "TimesheetAction_timesheetId_createdAt_idx" ON "hrms"."TimesheetAction"("timesheetId", "createdAt");

-- CreateIndex
CREATE INDEX "ImportBatch_status_createdAt_idx" ON "hrms"."ImportBatch"("status", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ImportBatch_employeeId_month_fileHash_key" ON "hrms"."ImportBatch"("employeeId", "month", "fileHash");

-- CreateIndex
CREATE INDEX "HistoricalDay_employeeId_workDate_idx" ON "hrms"."HistoricalDay"("employeeId", "workDate");

-- CreateIndex
CREATE UNIQUE INDEX "HistoricalDay_batchId_workDate_key" ON "hrms"."HistoricalDay"("batchId", "workDate");

-- CreateIndex
CREATE UNIQUE INDEX "Notification_key_key" ON "hrms"."Notification"("key");

-- CreateIndex
CREATE INDEX "Notification_recipientId_createdAt_idx" ON "hrms"."Notification"("recipientId", "createdAt");

-- AddForeignKey
ALTER TABLE "hrms"."ScheduleAssignment" ADD CONSTRAINT "ScheduleAssignment_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."ScheduleAssignment" ADD CONSTRAINT "ScheduleAssignment_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "hrms"."WorkSchedule"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."AttendanceSession" ADD CONSTRAINT "AttendanceSession_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."AttendanceBreak" ADD CONSTRAINT "AttendanceBreak_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "hrms"."AttendanceSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."AttendanceCorrection" ADD CONSTRAINT "AttendanceCorrection_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."AttendanceCorrection" ADD CONSTRAINT "AttendanceCorrection_sessionId_fkey" FOREIGN KEY ("sessionId") REFERENCES "hrms"."AttendanceSession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."AttendanceCorrection" ADD CONSTRAINT "AttendanceCorrection_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "hrms"."AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."CommandReceipt" ADD CONSTRAINT "CommandReceipt_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."DailyTask" ADD CONSTRAINT "DailyTask_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."DailyTask" ADD CONSTRAINT "DailyTask_projectId_fkey" FOREIGN KEY ("projectId") REFERENCES "hrms"."Project"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."LeavePolicy" ADD CONSTRAINT "LeavePolicy_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "hrms"."LeaveType"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."LeaveRequest" ADD CONSTRAINT "LeaveRequest_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."LeaveRequest" ADD CONSTRAINT "LeaveRequest_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "hrms"."LeaveType"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."LeaveSlot" ADD CONSTRAINT "LeaveSlot_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "hrms"."LeaveRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."LeaveSlot" ADD CONSTRAINT "LeaveSlot_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."LeaveLedger" ADD CONSTRAINT "LeaveLedger_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."LeaveLedger" ADD CONSTRAINT "LeaveLedger_leaveTypeId_fkey" FOREIGN KEY ("leaveTypeId") REFERENCES "hrms"."LeaveType"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."LeaveLedger" ADD CONSTRAINT "LeaveLedger_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "hrms"."LeaveRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."LeaveAction" ADD CONSTRAINT "LeaveAction_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "hrms"."LeaveRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."LeaveAction" ADD CONSTRAINT "LeaveAction_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "hrms"."AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."Timesheet" ADD CONSTRAINT "Timesheet_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."TimesheetRevision" ADD CONSTRAINT "TimesheetRevision_timesheetId_fkey" FOREIGN KEY ("timesheetId") REFERENCES "hrms"."Timesheet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."TimesheetRevision" ADD CONSTRAINT "TimesheetRevision_submittedBy_fkey" FOREIGN KEY ("submittedBy") REFERENCES "hrms"."AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."TimesheetAction" ADD CONSTRAINT "TimesheetAction_timesheetId_fkey" FOREIGN KEY ("timesheetId") REFERENCES "hrms"."Timesheet"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."TimesheetAction" ADD CONSTRAINT "TimesheetAction_timesheetId_version_fkey" FOREIGN KEY ("timesheetId", "version") REFERENCES "hrms"."TimesheetRevision"("timesheetId", "version") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."TimesheetAction" ADD CONSTRAINT "TimesheetAction_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "hrms"."AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."ImportBatch" ADD CONSTRAINT "ImportBatch_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."ImportBatch" ADD CONSTRAINT "ImportBatch_actorId_fkey" FOREIGN KEY ("actorId") REFERENCES "hrms"."AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."HistoricalDay" ADD CONSTRAINT "HistoricalDay_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "hrms"."ImportBatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."HistoricalDay" ADD CONSTRAINT "HistoricalDay_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "hrms"."Notification" ADD CONSTRAINT "Notification_recipientId_fkey" FOREIGN KEY ("recipientId") REFERENCES "hrms"."AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "hrms"."AppUser"
  ADD COLUMN "providerBanned" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "loginAfter" TIMESTAMPTZ;

ALTER TABLE "hrms"."Employee" ADD COLUMN "endDate" DATE;
ALTER TABLE "hrms"."Employee" ADD CHECK ("endDate" IS NULL OR "endDate" >= "startDate");

CREATE UNIQUE INDEX "attendance_one_open_session" ON "hrms"."AttendanceSession" ("employeeId")
  WHERE "endedAt" IS NULL AND "resolvedAt" IS NULL;
CREATE UNIQUE INDEX "attendance_one_open_break" ON "hrms"."AttendanceBreak" ("sessionId")
  WHERE "endedAt" IS NULL;
CREATE UNIQUE INDEX "leave_one_reserved_half" ON "hrms"."LeaveSlot" ("employeeId", "date", "half")
  WHERE "reserved";
CREATE UNIQUE INDEX "historical_one_accepted_day" ON "hrms"."HistoricalDay" ("employeeId", "workDate")
  WHERE "accepted";
CREATE UNIQUE INDEX "timesheet_one_approval_per_revision" ON "hrms"."TimesheetAction" ("timesheetId", "version")
  WHERE "state" = 'APPROVED';

ALTER TABLE "hrms"."AttendanceSession" ADD CHECK ("endedAt" IS NULL OR "endedAt" >= "startedAt");
ALTER TABLE "hrms"."AttendanceBreak" ADD CHECK ("endedAt" IS NULL OR "endedAt" >= "startedAt");
ALTER TABLE "hrms"."AttendanceCorrection" ADD CHECK ("endedAt" > "startedAt");
ALTER TABLE "hrms"."LeaveSlot" ADD CHECK ("half" IN (1, 2));
ALTER TABLE "hrms"."LeaveRequest" ADD CHECK ("through" >= "from");
ALTER TABLE "hrms"."LeaveLedger" ADD CHECK ("units" <> 0);
ALTER TABLE "hrms"."LeavePolicy" ADD CHECK ("annualUnits" BETWEEN 0 AND 732 AND "carryCapUnits" BETWEEN 0 AND 732);
ALTER TABLE "hrms"."WorkSchedule" ADD CHECK (cardinality("minutes") = 7);
ALTER TABLE "hrms"."HistoricalDay" ADD CHECK ("reportedMinutes" BETWEEN 0 AND 1440);
ALTER TABLE "hrms"."Timesheet" ADD CHECK ("version" >= 0);
ALTER TABLE "hrms"."TimesheetRevision" ADD CHECK ("version" > 0);
