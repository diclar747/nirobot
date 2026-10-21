-- Multicanal de WhatsApp — FASE 1 (aditivo, sin cambiar comportamiento).
-- Agrega el tope de líneas por plan, la entidad WhatsappLine (una línea = un número) y una referencia
-- opcional de línea en las conversaciones. NADA de la ingesta ni del envío usa todavía estas columnas:
-- la sesión de cada organización sigue viviendo en SESSION_ROOT/<organizationId> exactamente igual que hoy.

-- Tope de líneas por plan. Los planes actuales eran de una sola línea: quedan en 1 (el superadmin sube los que correspondan).
ALTER TABLE "Plan" ADD COLUMN "maxLines" INTEGER NOT NULL DEFAULT 1;

-- Línea de WhatsApp de una organización.
CREATE TABLE "WhatsappLine" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT 'WhatsApp',
    "phone" TEXT,
    "sessionKey" TEXT NOT NULL,
    "position" INTEGER NOT NULL DEFAULT 0,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WhatsappLine_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WhatsappLine_sessionKey_key" ON "WhatsappLine"("sessionKey");
CREATE INDEX "WhatsappLine_organizationId_position_idx" ON "WhatsappLine"("organizationId", "position");

ALTER TABLE "WhatsappLine" ADD CONSTRAINT "WhatsappLine_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Referencia opcional de línea en la conversación. null = línea por defecto (todo el historial previo queda así).
ALTER TABLE "Conversation" ADD COLUMN "lineId" TEXT;
CREATE INDEX "Conversation_organizationId_lineId_updatedAt_idx" ON "Conversation"("organizationId", "lineId", "updatedAt");
ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_lineId_fkey"
    FOREIGN KEY ("lineId") REFERENCES "WhatsappLine"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- RETROCOMPATIBILIDAD: cada organización con WhatsApp habilitado queda con su línea por defecto = la sesión de hoy.
-- id = sessionKey = organizationId para que coincida con SESSION_ROOT/<organizationId> y con el caso de una sola línea.
-- Las conversaciones existentes NO se tocan (lineId queda null y el código lo resuelve a esta línea por defecto).
INSERT INTO "WhatsappLine" ("id", "organizationId", "name", "sessionKey", "position", "isDefault", "createdAt", "updatedAt")
SELECT "id", "id", 'WhatsApp', "id", 0, true, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "Organization"
WHERE "whatsappEnabled" = true;
