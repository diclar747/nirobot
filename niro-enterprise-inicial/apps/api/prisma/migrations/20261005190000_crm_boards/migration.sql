-- Tableros del CRM con etapas propias, avisos automáticos al cambiar de etapa y limpieza con archivo.
ALTER TABLE "OrganizationSettings" ADD COLUMN "crmNotificationsEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Conversation" ADD COLUMN "crmArchivedAt" TIMESTAMP(3);

CREATE TABLE "CrmBoard" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL DEFAULT 'custom',
    "notifyEnabled" BOOLEAN NOT NULL DEFAULT false,
    "position" INTEGER NOT NULL DEFAULT 0,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CrmBoard_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CrmBoard_organizationId_position_idx" ON "CrmBoard"("organizationId", "position");
ALTER TABLE "CrmBoard" ADD CONSTRAINT "CrmBoard_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Un solo embudo por empresa.
CREATE UNIQUE INDEX "CrmBoard_one_funnel_per_org" ON "CrmBoard"("organizationId") WHERE "kind" = 'funnel';

CREATE TABLE "CrmBoardStage" (
    "id" TEXT NOT NULL,
    "boardId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "color" TEXT NOT NULL DEFAULT '#0284c7',
    "position" INTEGER NOT NULL DEFAULT 0,
    "systemKey" TEXT,
    "notifyEnabled" BOOLEAN NOT NULL DEFAULT false,
    "notifyOnce" BOOLEAN NOT NULL DEFAULT false,
    "messageTemplate" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CrmBoardStage_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CrmBoardStage_boardId_position_idx" ON "CrmBoardStage"("boardId", "position");
ALTER TABLE "CrmBoardStage" ADD CONSTRAINT "CrmBoardStage_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "CrmBoard"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "CrmCard" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "boardId" TEXT NOT NULL,
    "stageId" TEXT NOT NULL,
    "contactId" TEXT NOT NULL,
    "conversationId" TEXT,
    "orderId" TEXT,
    "title" TEXT,
    "stageEnteredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archivedAt" TIMESTAMP(3),
    "archivedByUserId" TEXT,
    "createdByUserId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CrmCard_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CrmCard_boardId_archivedAt_stageId_idx" ON "CrmCard"("boardId", "archivedAt", "stageId");
CREATE INDEX "CrmCard_organizationId_contactId_idx" ON "CrmCard"("organizationId", "contactId");
ALTER TABLE "CrmCard" ADD CONSTRAINT "CrmCard_boardId_fkey" FOREIGN KEY ("boardId") REFERENCES "CrmBoard"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrmCard" ADD CONSTRAINT "CrmCard_stageId_fkey" FOREIGN KEY ("stageId") REFERENCES "CrmBoardStage"("id") ON DELETE NO ACTION ON UPDATE CASCADE;
ALTER TABLE "CrmCard" ADD CONSTRAINT "CrmCard_contactId_fkey" FOREIGN KEY ("contactId") REFERENCES "Contact"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CrmCard" ADD CONSTRAINT "CrmCard_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "CrmCard" ADD CONSTRAINT "CrmCard_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "CrmStageNotification" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "boardId" TEXT NOT NULL,
    "stageId" TEXT NOT NULL,
    "cardId" TEXT,
    "conversationId" TEXT,
    "contactId" TEXT,
    "boardName" TEXT NOT NULL,
    "fromStageName" TEXT,
    "toStageName" TEXT NOT NULL,
    "moveKey" TEXT NOT NULL,
    "movedByUserId" TEXT,
    "movedByName" TEXT,
    "message" TEXT NOT NULL DEFAULT '',
    "account" TEXT,
    "phone" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "reason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "messageId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CrmStageNotification_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "CrmStageNotification_organizationId_moveKey_key" ON "CrmStageNotification"("organizationId", "moveKey");
CREATE INDEX "CrmStageNotification_organizationId_status_createdAt_idx" ON "CrmStageNotification"("organizationId", "status", "createdAt");
CREATE INDEX "CrmStageNotification_cardId_createdAt_idx" ON "CrmStageNotification"("cardId", "createdAt");
CREATE INDEX "CrmStageNotification_conversationId_createdAt_idx" ON "CrmStageNotification"("conversationId", "createdAt");
ALTER TABLE "CrmStageNotification" ADD CONSTRAINT "CrmStageNotification_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
