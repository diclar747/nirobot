-- Las aplicaciones Android (.apk) recibidas por WhatsApp pasan a guardarse en todas las empresas, sin tener que
-- activar nada. Cada empresa puede apagarlo en Configuración.
ALTER TABLE "OrganizationSettings" ALTER COLUMN "allowInboundApps" SET DEFAULT true;
UPDATE "OrganizationSettings" SET "allowInboundApps" = true;
