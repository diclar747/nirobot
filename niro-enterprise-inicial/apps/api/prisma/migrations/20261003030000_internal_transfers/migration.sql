-- Transferencias de chats internos (a un compañero o a un área) y mensajes de sistema del chat interno.
ALTER TABLE "InternalMessage" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'message',
ADD COLUMN "transferId" TEXT;

CREATE TABLE "InternalTransfer" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "sourceThreadId" TEXT NOT NULL,
    "fromUserId" TEXT NOT NULL,
    "requesterId" TEXT NOT NULL,
    "toUserId" TEXT,
    "departmentId" TEXT,
    "note" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "acceptedById" TEXT,
    "targetThreadId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "respondedAt" TIMESTAMP(3),
    CONSTRAINT "InternalTransfer_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "InternalTransfer_organizationId_status_idx" ON "InternalTransfer"("organizationId", "status");
CREATE INDEX "InternalTransfer_toUserId_status_idx" ON "InternalTransfer"("toUserId", "status");
CREATE INDEX "InternalTransfer_departmentId_status_idx" ON "InternalTransfer"("departmentId", "status");

ALTER TABLE "InternalMessage" ADD CONSTRAINT "InternalMessage_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "InternalTransfer"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InternalTransfer" ADD CONSTRAINT "InternalTransfer_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InternalTransfer" ADD CONSTRAINT "InternalTransfer_sourceThreadId_fkey" FOREIGN KEY ("sourceThreadId") REFERENCES "InternalThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InternalTransfer" ADD CONSTRAINT "InternalTransfer_targetThreadId_fkey" FOREIGN KEY ("targetThreadId") REFERENCES "InternalThread"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InternalTransfer" ADD CONSTRAINT "InternalTransfer_fromUserId_fkey" FOREIGN KEY ("fromUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InternalTransfer" ADD CONSTRAINT "InternalTransfer_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InternalTransfer" ADD CONSTRAINT "InternalTransfer_toUserId_fkey" FOREIGN KEY ("toUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InternalTransfer" ADD CONSTRAINT "InternalTransfer_acceptedById_fkey" FOREIGN KEY ("acceptedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "InternalTransfer" ADD CONSTRAINT "InternalTransfer_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;
