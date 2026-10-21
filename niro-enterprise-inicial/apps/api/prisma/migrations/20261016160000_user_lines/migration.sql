-- Multicanal — FASE 5 (aditivo): qué líneas de WhatsApp atiende cada agente.
-- Vacío = TODAS las líneas (comportamiento histórico, sin cambios para cuentas de una sola línea).
ALTER TABLE "User" ADD COLUMN "lineIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
