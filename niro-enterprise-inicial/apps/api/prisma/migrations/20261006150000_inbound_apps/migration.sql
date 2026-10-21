-- Recibir aplicaciones Android (.apk) por WhatsApp: opción por empresa, apagada por defecto.
ALTER TABLE "OrganizationSettings" ADD COLUMN "allowInboundApps" BOOLEAN NOT NULL DEFAULT false;
