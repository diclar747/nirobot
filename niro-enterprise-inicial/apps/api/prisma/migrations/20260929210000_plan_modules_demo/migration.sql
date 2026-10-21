-- Planes por módulo (WhatsApp / redes sociales / combinado) y pedidos de demostración de la página pública.
-- Los planes existentes eran del CRM de WhatsApp: quedan como "whatsapp" (el superadmin cambia los que correspondan).
ALTER TABLE "Plan" ADD COLUMN "modules" TEXT NOT NULL DEFAULT 'whatsapp';

CREATE TABLE "DemoRequest" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "company" TEXT,
    "phone" TEXT NOT NULL,
    "email" TEXT,
    "interest" TEXT NOT NULL DEFAULT 'combined',
    "message" TEXT,
    "status" TEXT NOT NULL DEFAULT 'new',
    "note" TEXT,
    "ip" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "DemoRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "DemoRequest_status_createdAt_idx" ON "DemoRequest"("status", "createdAt");
