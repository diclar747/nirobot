-- Elección de qué importar de WhatsApp al conectar. Las empresas que ya existen no reciben la pregunta:
-- ya tienen su configuración en Configuración → Sincronización.
ALTER TABLE "OrganizationSettings" ADD COLUMN "syncChoiceAt" TIMESTAMP(3);
UPDATE "OrganizationSettings" SET "syncChoiceAt" = CURRENT_TIMESTAMP;
