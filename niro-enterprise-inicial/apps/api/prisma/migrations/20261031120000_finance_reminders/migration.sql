-- Recordatorios de vencimiento para Movimientos (finanzas). Reusa los enums ReminderChannel y
-- ReminderStatus ya creados por la migración de Agenda.
CREATE TABLE "FinanceReminder" (
    "id" TEXT NOT NULL,
    "financeMovementId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "fireAt" TIMESTAMP(3) NOT NULL,
    "offsetDays" INTEGER NOT NULL DEFAULT 0,
    "channel" "ReminderChannel" NOT NULL DEFAULT 'BOTH',
    "targetPhone" TEXT,
    "status" "ReminderStatus" NOT NULL DEFAULT 'PENDING',
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FinanceReminder_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "FinanceReminder_status_fireAt_idx" ON "FinanceReminder"("status", "fireAt");

CREATE INDEX "FinanceReminder_financeMovementId_idx" ON "FinanceReminder"("financeMovementId");

ALTER TABLE "FinanceReminder" ADD CONSTRAINT "FinanceReminder_financeMovementId_fkey" FOREIGN KEY ("financeMovementId") REFERENCES "FinanceMovement"("id") ON DELETE CASCADE ON UPDATE CASCADE;
