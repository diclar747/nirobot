CREATE TABLE "WaOfficialReply" (
  "id" TEXT NOT NULL,
  "metaMessageId" TEXT NOT NULL,
  "messageId" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "text" TEXT NOT NULL,
  "payload" TEXT,
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "WaOfficialReply_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "WaOfficialReply_metaMessageId_key" ON "WaOfficialReply"("metaMessageId");
CREATE INDEX "WaOfficialReply_messageId_receivedAt_idx" ON "WaOfficialReply"("messageId", "receivedAt");
ALTER TABLE "WaOfficialReply" ADD CONSTRAINT "WaOfficialReply_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "WaOfficialMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "WaOfficialAccount" ADD COLUMN "isCoexistence" BOOLEAN, ADD COLUMN "platformType" TEXT, ADD COLUMN "lastVerifiedAt" TIMESTAMP(3);

ALTER TABLE "WaOfficialCampaign" ADD COLUMN "requestKey" TEXT;
CREATE UNIQUE INDEX "WaOfficialCampaign_organizationId_requestKey_key" ON "WaOfficialCampaign"("organizationId", "requestKey");
