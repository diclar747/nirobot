-- Programa de afiliados (revendedores): el 50 % de cada pago de plan de sus referidos, mientras el afiliado tenga su plan al día.
ALTER TABLE "Organization" ADD COLUMN "affiliateEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Organization" ADD COLUMN "affiliateCode" TEXT;
ALTER TABLE "Organization" ADD COLUMN "affiliateRate" INTEGER;
ALTER TABLE "Organization" ADD COLUMN "affiliateRequestedAt" TIMESTAMP(3);
ALTER TABLE "Organization" ADD COLUMN "affiliateTermsAt" TIMESTAMP(3);
ALTER TABLE "Organization" ADD COLUMN "referredByOrgId" TEXT;
ALTER TABLE "Organization" ADD COLUMN "referredAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "Organization_affiliateCode_key" ON "Organization"("affiliateCode");
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_referredByOrgId_fkey" FOREIGN KEY ("referredByOrgId") REFERENCES "Organization"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "AffiliatePayout" (
    "id" TEXT NOT NULL,
    "affiliateOrgId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "details" TEXT NOT NULL,
    "reference" TEXT,
    "note" TEXT,
    "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMP(3),
    CONSTRAINT "AffiliatePayout_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "AffiliateCommission" (
    "id" TEXT NOT NULL,
    "affiliateOrgId" TEXT NOT NULL,
    "referredOrgId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "baseAmount" INTEGER NOT NULL,
    "rate" INTEGER NOT NULL,
    "amount" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'available',
    "reason" TEXT,
    "payoutId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AffiliateCommission_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AffiliateCommission_paymentId_key" ON "AffiliateCommission"("paymentId");
CREATE INDEX "AffiliateCommission_affiliateOrgId_createdAt_idx" ON "AffiliateCommission"("affiliateOrgId", "createdAt");
CREATE INDEX "AffiliateCommission_affiliateOrgId_status_idx" ON "AffiliateCommission"("affiliateOrgId", "status");
CREATE INDEX "AffiliateCommission_payoutId_idx" ON "AffiliateCommission"("payoutId");
CREATE INDEX "AffiliatePayout_affiliateOrgId_requestedAt_idx" ON "AffiliatePayout"("affiliateOrgId", "requestedAt");
CREATE INDEX "AffiliatePayout_status_idx" ON "AffiliatePayout"("status");

ALTER TABLE "AffiliateCommission" ADD CONSTRAINT "AffiliateCommission_affiliateOrgId_fkey" FOREIGN KEY ("affiliateOrgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AffiliateCommission" ADD CONSTRAINT "AffiliateCommission_referredOrgId_fkey" FOREIGN KEY ("referredOrgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AffiliateCommission" ADD CONSTRAINT "AffiliateCommission_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "AffiliatePayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AffiliatePayout" ADD CONSTRAINT "AffiliatePayout_affiliateOrgId_fkey" FOREIGN KEY ("affiliateOrgId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
