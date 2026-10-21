-- Programa de socios: período de garantía (pendiente → aprobada), devoluciones y ajustes manuales.
ALTER TABLE "AffiliateCommission" ALTER COLUMN "referredOrgId" DROP NOT NULL;
ALTER TABLE "AffiliateCommission" ALTER COLUMN "paymentId" DROP NOT NULL;
ALTER TABLE "AffiliateCommission" ADD COLUMN "kind" TEXT NOT NULL DEFAULT 'sale';
ALTER TABLE "AffiliateCommission" ADD COLUMN "availableAt" TIMESTAMP(3);
ALTER TABLE "AffiliateCommission" ADD COLUMN "note" TEXT;
ALTER TABLE "AffiliateCommission" ADD COLUMN "sourceCommissionId" TEXT;
ALTER TABLE "AffiliateCommission" ADD COLUMN "createdByUserId" TEXT;
