-- Multicanal: a qué línea de WhatsApp pertenece cada estado visto (cada número ve los de SUS contactos).
-- Aditivo y retrocompatible: null = línea por defecto (todo lo guardado hasta ahora queda así).
ALTER TABLE "WhatsappStatus" ADD COLUMN "lineId" TEXT;
CREATE INDEX "WhatsappStatus_organizationId_lineId_expiresAt_idx" ON "WhatsappStatus"("organizationId", "lineId", "expiresAt");
