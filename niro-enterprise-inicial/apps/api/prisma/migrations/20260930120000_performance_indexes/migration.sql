-- Índices para las consultas más frecuentes que hoy recorren la tabla entera (medido en producción con
-- pg_stat_user_tables: Message 196.940 recorridos completos, Contact 275.681, Conversation 201.669).
-- Mensaje por id de WhatsApp: cada confirmación de entrega/lectura de campañas.
CREATE INDEX IF NOT EXISTS "Message_waMessageId_idx" ON "Message"("waMessageId");
-- Contacto por jid de WhatsApp (cada mensaje entrante busca por teléfono O jid).
CREATE INDEX IF NOT EXISTS "Contact_organizationId_externalId_idx" ON "Contact"("organizationId", "externalId");
-- Conversación del contacto (un solo chat por contacto) y lista ordenada por fecha.
CREATE INDEX IF NOT EXISTS "Conversation_organizationId_contactId_idx" ON "Conversation"("organizationId", "contactId");
CREATE INDEX IF NOT EXISTS "Conversation_organizationId_updatedAt_idx" ON "Conversation"("organizationId", "updatedAt");
-- Visibilidad de agentes (asignadas a mí / de mi área).
CREATE INDEX IF NOT EXISTS "Conversation_assignedToId_idx" ON "Conversation"("assignedToId");
CREATE INDEX IF NOT EXISTS "Conversation_departmentId_idx" ON "Conversation"("departmentId");
