CREATE TYPE "hrms"."PayslipRevisionStatus" AS ENUM ('UPLOAD_PENDING', 'READY', 'PUBLISHED', 'SUPERSEDED', 'DISCARDED');

CREATE TABLE "hrms"."Payslip" (
    "id" UUID NOT NULL,
    "employeeId" UUID NOT NULL,
    "payMonth" TEXT NOT NULL CHECK ("payMonth" ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'),
    CONSTRAINT "Payslip_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Payslip_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "hrms"."Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE TABLE "hrms"."PayslipRevision" (
    "id" UUID NOT NULL,
    "payslipId" UUID NOT NULL,
    "uploadedById" UUID NOT NULL,
    "revision" INTEGER NOT NULL CHECK ("revision" > 0),
    "replacesRevision" INTEGER,
    "status" "hrms"."PayslipRevisionStatus" NOT NULL DEFAULT 'UPLOAD_PENDING',
    "objectKey" TEXT NOT NULL,
    "byteSize" INTEGER NOT NULL CHECK ("byteSize" BETWEEN 1 AND 5242880),
    "sha256" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "publishedAt" TIMESTAMPTZ,
    "cleanedAt" TIMESTAMPTZ,
    CONSTRAINT "PayslipRevision_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PayslipRevision_payslipId_fkey" FOREIGN KEY ("payslipId") REFERENCES "hrms"."Payslip"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "PayslipRevision_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "hrms"."AppUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "Payslip_employeeId_payMonth_key" ON "hrms"."Payslip"("employeeId", "payMonth");
CREATE INDEX "Payslip_payMonth_id_idx" ON "hrms"."Payslip"("payMonth", "id");
CREATE UNIQUE INDEX "PayslipRevision_objectKey_key" ON "hrms"."PayslipRevision"("objectKey");
CREATE UNIQUE INDEX "PayslipRevision_payslipId_revision_key" ON "hrms"."PayslipRevision"("payslipId", "revision");
CREATE INDEX "PayslipRevision_status_cleanedAt_createdAt_idx" ON "hrms"."PayslipRevision"("status", "cleanedAt", "createdAt");
CREATE UNIQUE INDEX "PayslipRevision_one_published" ON "hrms"."PayslipRevision"("payslipId") WHERE "status" = 'PUBLISHED';
CREATE UNIQUE INDEX "PayslipRevision_one_draft" ON "hrms"."PayslipRevision"("payslipId") WHERE "status" IN ('UPLOAD_PENDING', 'READY');
