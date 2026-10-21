-- Chat interno completo: adjuntos (fotos, videos, audios, documentos y notas de voz), reacciones y tildes de entregado.
ALTER TABLE "Attachment" ADD COLUMN "internalMessageId" TEXT;
CREATE UNIQUE INDEX "Attachment_internalMessageId_key" ON "Attachment"("internalMessageId");
ALTER TABLE "Attachment" ADD CONSTRAINT "Attachment_internalMessageId_fkey" FOREIGN KEY ("internalMessageId") REFERENCES "InternalMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "InternalMessage" ADD COLUMN "reactions" JSONB NOT NULL DEFAULT '[]',
ADD COLUMN "voice" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "InternalThreadMember" ADD COLUMN "lastDeliveredAt" TIMESTAMP(3);
