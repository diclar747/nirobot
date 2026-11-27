-- Movimientos (finanzas personales): gastos/ingresos, pendientes, préstamos y transferencias,
-- cargados por el chat-contigo-mismo (comprobantes con OCR) o por la web.

-- CreateEnum
CREATE TYPE "FinanceType" AS ENUM ('EXPENSE', 'INCOME', 'EXPENSE_PENDING', 'INCOME_PENDING', 'LENT', 'BORROWED', 'TRANSFER');
CREATE TYPE "FinanceStatus" AS ENUM ('CONFIRMED', 'PENDING', 'SETTLED', 'CANCELLED');

-- CreateTable
CREATE TABLE "FinanceMovement" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "createdByUserId" TEXT,
    "type" "FinanceType" NOT NULL,
    "amount" BIGINT NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'PYG',
    "description" TEXT,
    "counterparty" TEXT,
    "category" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "dueAt" TIMESTAMP(3),
    "installments" INTEGER,
    "status" "FinanceStatus" NOT NULL DEFAULT 'CONFIRMED',
    "source" TEXT NOT NULL DEFAULT 'web',
    "receiptAttachmentId" TEXT,
    "reference" TEXT,
    "bank" TEXT,
    "rawText" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "FinanceMovement_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "FinanceMovement_organizationId_occurredAt_idx" ON "FinanceMovement"("organizationId", "occurredAt");
CREATE INDEX "FinanceMovement_organizationId_type_status_idx" ON "FinanceMovement"("organizationId", "type", "status");
CREATE INDEX "FinanceMovement_organizationId_reference_idx" ON "FinanceMovement"("organizationId", "reference");
ALTER TABLE "FinanceMovement" ADD CONSTRAINT "FinanceMovement_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
