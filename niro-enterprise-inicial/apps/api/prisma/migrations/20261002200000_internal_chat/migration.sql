-- Chat interno entre usuarios de la misma empresa (pestaña "Internas" del Inbox).
CREATE TABLE "InternalThread" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "pairKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InternalThread_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "InternalThreadMember" (
    "threadId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "lastReadAt" TIMESTAMP(3),

    CONSTRAINT "InternalThreadMember_pkey" PRIMARY KEY ("threadId","userId")
);

CREATE TABLE "InternalMessage" (
    "id" TEXT NOT NULL,
    "threadId" TEXT NOT NULL,
    "senderUserId" TEXT NOT NULL,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "InternalMessage_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "InternalThread_organizationId_lastMessageAt_idx" ON "InternalThread"("organizationId", "lastMessageAt");
CREATE UNIQUE INDEX "InternalThread_organizationId_pairKey_key" ON "InternalThread"("organizationId", "pairKey");
CREATE INDEX "InternalThreadMember_userId_idx" ON "InternalThreadMember"("userId");
CREATE INDEX "InternalMessage_threadId_createdAt_idx" ON "InternalMessage"("threadId", "createdAt");

ALTER TABLE "InternalThread" ADD CONSTRAINT "InternalThread_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InternalThreadMember" ADD CONSTRAINT "InternalThreadMember_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "InternalThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InternalThreadMember" ADD CONSTRAINT "InternalThreadMember_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InternalMessage" ADD CONSTRAINT "InternalMessage_threadId_fkey" FOREIGN KEY ("threadId") REFERENCES "InternalThread"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "InternalMessage" ADD CONSTRAINT "InternalMessage_senderUserId_fkey" FOREIGN KEY ("senderUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
