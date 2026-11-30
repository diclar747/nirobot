-- Agentes IA propios guardados localmente (editar / eliminar / información adicional).
CREATE TABLE "AiAgent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "upstreamId" TEXT NOT NULL,
    "retiredUpstreamIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "name" TEXT NOT NULL,
    "description" TEXT,
    "category" TEXT NOT NULL DEFAULT 'CHAT',
    "systemPrompt" TEXT NOT NULL,
    "knowledge" TEXT NOT NULL DEFAULT '',
    "createdById" TEXT,
    "deletedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AiAgent_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AiAgent_upstreamId_key" ON "AiAgent"("upstreamId");
CREATE INDEX "AiAgent_organizationId_deletedAt_idx" ON "AiAgent"("organizationId", "deletedAt");

ALTER TABLE "AiAgent" ADD CONSTRAINT "AiAgent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Uso de IA por agente.
ALTER TABLE "AiUsageLog" ADD COLUMN "agentId" TEXT;
CREATE INDEX "AiUsageLog_organizationId_agentId_createdAt_idx" ON "AiUsageLog"("organizationId", "agentId", "createdAt");
