-- Servicios habilitados por cliente (superadmin): WhatsApp, Facebook/Instagram o ambos.
ALTER TABLE "Organization" ADD COLUMN "whatsappEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Organization" ADD COLUMN "facebookEnabled" BOOLEAN NOT NULL DEFAULT false;
-- Los clientes que ya existen conservan lo que tenían hasta hoy (WhatsApp + Facebook): nadie pierde
-- acceso al desplegar. Los nuevos arrancan solo con WhatsApp y el superadmin decide el resto.
UPDATE "Organization" SET "facebookEnabled" = true;
