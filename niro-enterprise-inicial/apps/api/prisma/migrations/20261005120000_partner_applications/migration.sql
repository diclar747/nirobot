-- Programa de socios: solicitud con datos personales y documento, verificación de identidad separada de la membresía,
-- datos bancarios para retiros y retiros con estado "aprobado" antes de "pagado" (con comprobante).
ALTER TABLE "Organization" ADD COLUMN "affiliateVerifiedAt" TIMESTAMP(3);
ALTER TABLE "Organization" ADD COLUMN "affiliatePayoutProfile" JSONB;
ALTER TABLE "User" ADD COLUMN "partnerVerifiedAt" TIMESTAMP(3);

ALTER TABLE "AffiliatePayout" ADD COLUMN "bankSnapshot" JSONB;
ALTER TABLE "AffiliatePayout" ADD COLUMN "requestedByUserId" TEXT;
ALTER TABLE "AffiliatePayout" ADD COLUMN "approvedAt" TIMESTAMP(3);
ALTER TABLE "AffiliatePayout" ADD COLUMN "approvedByUserId" TEXT;
ALTER TABLE "AffiliatePayout" ADD COLUMN "paidAt" TIMESTAMP(3);
ALTER TABLE "AffiliatePayout" ADD COLUMN "receiptKey" TEXT;
ALTER TABLE "AffiliatePayout" ADD COLUMN "receiptMime" TEXT;
ALTER TABLE "AffiliatePayout" ADD COLUMN "receiptName" TEXT;
ALTER TABLE "AffiliatePayout" ADD COLUMN "processedByUserId" TEXT;
-- Los retiros ya depositados con el flujo anterior: la fecha de depósito pasa a ser la fecha de la transferencia.
UPDATE "AffiliatePayout" SET "paidAt" = "processedAt" WHERE "status" = 'paid' AND "paidAt" IS NULL;

CREATE TABLE "PartnerApplication" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'submitted',
    "fullName" TEXT NOT NULL,
    "documentNumber" TEXT NOT NULL,
    "birthDate" DATE NOT NULL,
    "address" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "documentKey" TEXT,
    "documentMime" TEXT,
    "documentName" TEXT,
    "documentSize" INTEGER,
    "termsVersion" TEXT NOT NULL,
    "termsAcceptedAt" TIMESTAMP(3) NOT NULL,
    "declarations" JSONB NOT NULL,
    "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" TIMESTAMP(3),
    "reviewedByUserId" TEXT,
    "reviewNote" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PartnerApplication_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "PartnerApplication_organizationId_key" ON "PartnerApplication"("organizationId");
CREATE INDEX "PartnerApplication_status_submittedAt_idx" ON "PartnerApplication"("status", "submittedAt");
ALTER TABLE "PartnerApplication" ADD CONSTRAINT "PartnerApplication_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "PartnerApplicationEvent" (
    "id" TEXT NOT NULL,
    "applicationId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "note" TEXT,
    "actorUserId" TEXT,
    "actorName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PartnerApplicationEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "PartnerApplicationEvent_applicationId_createdAt_idx" ON "PartnerApplicationEvent"("applicationId", "createdAt");
ALTER TABLE "PartnerApplicationEvent" ADD CONSTRAINT "PartnerApplicationEvent_applicationId_fkey" FOREIGN KEY ("applicationId") REFERENCES "PartnerApplication"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Regla nueva: solo es socio quien tiene una solicitud aprobada (identidad verificada). Las cuentas que tenían el
-- panel activado con el régimen anterior (sin datos ni documento) vuelven a "sin solicitud": conservan su código y
-- su enlace, y recuperan el panel cuando se aprueba su solicitud. No había comisiones ni retiros registrados.
UPDATE "Organization" SET "affiliateEnabled" = false, "affiliateRequestedAt" = NULL WHERE "affiliateEnabled" = true OR "affiliateRequestedAt" IS NOT NULL;
