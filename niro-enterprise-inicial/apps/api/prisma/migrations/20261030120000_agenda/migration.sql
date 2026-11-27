-- Agenda + asistente personal (chat-contigo-mismo): eventos de calendario, sus
-- recordatorios y los borradores a confirmar por 1/2 en el propio WhatsApp.

-- CreateEnum
CREATE TYPE "EventCategory" AS ENUM ('MEETING', 'MEDICATION', 'TASK', 'OTHER');
CREATE TYPE "EventStatus" AS ENUM ('SCHEDULED', 'DONE', 'CANCELLED');
CREATE TYPE "EventSource" AS ENUM ('ASSISTANT', 'WEB');
CREATE TYPE "ReminderChannel" AS ENUM ('WHATSAPP', 'PUSH', 'BOTH');
CREATE TYPE "ReminderStatus" AS ENUM ('PENDING', 'SENT', 'FAILED');
CREATE TYPE "AssistantDraftKind" AS ENUM ('AGENDA', 'FINANCE');

-- CreateTable
CREATE TABLE "CalendarEvent" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "createdByUserId" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "category" "EventCategory" NOT NULL DEFAULT 'OTHER',
    "startAt" TIMESTAMP(3) NOT NULL,
    "endAt" TIMESTAMP(3),
    "allDay" BOOLEAN NOT NULL DEFAULT false,
    "location" TEXT,
    "status" "EventStatus" NOT NULL DEFAULT 'SCHEDULED',
    "source" "EventSource" NOT NULL DEFAULT 'WEB',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "CalendarEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CalendarEvent_organizationId_startAt_idx" ON "CalendarEvent"("organizationId", "startAt");
ALTER TABLE "CalendarEvent" ADD CONSTRAINT "CalendarEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "EventReminder" (
    "id" TEXT NOT NULL,
    "eventId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "fireAt" TIMESTAMP(3) NOT NULL,
    "offsetMinutes" INTEGER NOT NULL DEFAULT 0,
    "channel" "ReminderChannel" NOT NULL DEFAULT 'BOTH',
    "targetPhone" TEXT,
    "status" "ReminderStatus" NOT NULL DEFAULT 'PENDING',
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EventReminder_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "EventReminder_status_fireAt_idx" ON "EventReminder"("status", "fireAt");
CREATE INDEX "EventReminder_eventId_idx" ON "EventReminder"("eventId");
ALTER TABLE "EventReminder" ADD CONSTRAINT "EventReminder_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "CalendarEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- CreateTable
CREATE TABLE "AssistantDraft" (
    "id" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "kind" "AssistantDraftKind" NOT NULL,
    "payload" JSONB NOT NULL,
    "sourceMessageId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "AssistantDraft_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "AssistantDraft_conversationId_key" ON "AssistantDraft"("conversationId");
ALTER TABLE "AssistantDraft" ADD CONSTRAINT "AssistantDraft_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
