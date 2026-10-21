-- AlterTable
ALTER TABLE "Organization" ADD COLUMN     "walletBalance" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "WalletTransaction" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "channel" TEXT,
    "category" TEXT,
    "amount" INTEGER NOT NULL,
    "balanceAfter" INTEGER NOT NULL,
    "quantity" INTEGER NOT NULL DEFAULT 1,
    "note" TEXT,
    "reference" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WalletTransaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WalletTopup" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "amount" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "source" TEXT NOT NULL DEFAULT 'CARD',
    "winsapLinkId" TEXT,
    "winsapLinkToken" TEXT,
    "paymentUrl" TEXT,
    "winsapPaymentId" TEXT,
    "paymentMethod" TEXT,
    "note" TEXT,
    "createdByUserId" TEXT,
    "paidAt" TIMESTAMP(3),
    "raw" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WalletTopup_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MessagingPrice" (
    "id" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "price" INTEGER NOT NULL,
    "cost" INTEGER,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MessagingPrice_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaOfficialAccount" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "wabaId" TEXT NOT NULL,
    "phoneNumberId" TEXT NOT NULL,
    "displayPhone" TEXT,
    "verifiedName" TEXT,
    "qualityRating" TEXT,
    "messagingLimit" TEXT,
    "status" TEXT NOT NULL DEFAULT 'connected',
    "accessToken" TEXT,
    "connectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaOfficialAccount_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaOfficialTemplate" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "metaTemplateId" TEXT,
    "name" TEXT NOT NULL,
    "language" TEXT NOT NULL DEFAULT 'es',
    "category" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "bodyText" TEXT NOT NULL,
    "components" JSONB,
    "variablesCount" INTEGER NOT NULL DEFAULT 0,
    "rejectionReason" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaOfficialTemplate_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaOfficialCampaign" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "templateId" TEXT,
    "name" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DRAFT',
    "category" TEXT,
    "unitPrice" INTEGER NOT NULL DEFAULT 0,
    "scheduledAt" TIMESTAMP(3),
    "startedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "totalCount" INTEGER NOT NULL DEFAULT 0,
    "sentCount" INTEGER NOT NULL DEFAULT 0,
    "failedCount" INTEGER NOT NULL DEFAULT 0,
    "costCharged" INTEGER NOT NULL DEFAULT 0,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaOfficialCampaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaOfficialMessage" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "campaignId" TEXT,
    "contactId" TEXT,
    "phone" TEXT NOT NULL,
    "category" TEXT,
    "status" TEXT NOT NULL DEFAULT 'QUEUED',
    "metaMessageId" TEXT,
    "costCharged" INTEGER NOT NULL DEFAULT 0,
    "errorMessage" TEXT,
    "sentAt" TIMESTAMP(3),
    "deliveredAt" TIMESTAMP(3),
    "readAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaOfficialMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "WaOptIn" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "source" TEXT,
    "status" TEXT NOT NULL DEFAULT 'OPTED_IN',
    "consentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "WaOptIn_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WalletTransaction_organizationId_createdAt_idx" ON "WalletTransaction"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "WalletTransaction_channel_createdAt_idx" ON "WalletTransaction"("channel", "createdAt");

-- CreateIndex
CREATE INDEX "WalletTopup_organizationId_createdAt_idx" ON "WalletTopup"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "WalletTopup_status_idx" ON "WalletTopup"("status");

-- CreateIndex
CREATE UNIQUE INDEX "MessagingPrice_channel_category_key" ON "MessagingPrice"("channel", "category");

-- CreateIndex
CREATE UNIQUE INDEX "WaOfficialAccount_phoneNumberId_key" ON "WaOfficialAccount"("phoneNumberId");

-- CreateIndex
CREATE INDEX "WaOfficialAccount_organizationId_idx" ON "WaOfficialAccount"("organizationId");

-- CreateIndex
CREATE INDEX "WaOfficialAccount_wabaId_idx" ON "WaOfficialAccount"("wabaId");

-- CreateIndex
CREATE INDEX "WaOfficialTemplate_organizationId_status_idx" ON "WaOfficialTemplate"("organizationId", "status");

-- CreateIndex
CREATE INDEX "WaOfficialTemplate_accountId_idx" ON "WaOfficialTemplate"("accountId");

-- CreateIndex
CREATE INDEX "WaOfficialCampaign_organizationId_status_createdAt_idx" ON "WaOfficialCampaign"("organizationId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "WaOfficialMessage_organizationId_createdAt_idx" ON "WaOfficialMessage"("organizationId", "createdAt");

-- CreateIndex
CREATE INDEX "WaOfficialMessage_campaignId_status_idx" ON "WaOfficialMessage"("campaignId", "status");

-- CreateIndex
CREATE INDEX "WaOfficialMessage_metaMessageId_idx" ON "WaOfficialMessage"("metaMessageId");

-- CreateIndex
CREATE INDEX "WaOptIn_organizationId_status_idx" ON "WaOptIn"("organizationId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "WaOptIn_organizationId_phone_key" ON "WaOptIn"("organizationId", "phone");

-- AddForeignKey
ALTER TABLE "WalletTransaction" ADD CONSTRAINT "WalletTransaction_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WalletTopup" ADD CONSTRAINT "WalletTopup_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOfficialAccount" ADD CONSTRAINT "WaOfficialAccount_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOfficialTemplate" ADD CONSTRAINT "WaOfficialTemplate_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOfficialTemplate" ADD CONSTRAINT "WaOfficialTemplate_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "WaOfficialAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOfficialCampaign" ADD CONSTRAINT "WaOfficialCampaign_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOfficialCampaign" ADD CONSTRAINT "WaOfficialCampaign_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "WaOfficialAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOfficialCampaign" ADD CONSTRAINT "WaOfficialCampaign_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "WaOfficialTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOfficialMessage" ADD CONSTRAINT "WaOfficialMessage_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOfficialMessage" ADD CONSTRAINT "WaOfficialMessage_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "WaOfficialCampaign"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "WaOptIn" ADD CONSTRAINT "WaOptIn_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
