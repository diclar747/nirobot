const { z } = require('zod');

const AGENT_CATEGORIES = ['CHAT', 'CODING', 'RESEARCH'];

// Límites del agente. Niro IA aceptó y respondió bien con ~51.000 caracteres de prompt en total
// (probado el 2026-11-30), pero cada mensaje se cobra según el largo: por eso hay un tope.
const SYSTEM_PROMPT_MAX = 20000;
const KNOWLEDGE_MAX = 30000;

const agentFields = {
  name: z.string().trim().min(2, 'El nombre debe tener al menos 2 caracteres').max(120),
  systemPrompt: z
    .string()
    .trim()
    .min(1, 'Escribí las instrucciones del agente')
    .max(SYSTEM_PROMPT_MAX, `Las instrucciones no pueden superar ${SYSTEM_PROMPT_MAX.toLocaleString('es-PY')} caracteres`),
  knowledge: z
    .string()
    .trim()
    .max(KNOWLEDGE_MAX, `La información adicional no puede superar ${KNOWLEDGE_MAX.toLocaleString('es-PY')} caracteres`),
  description: z.string().trim().max(500),
  category: z.enum(AGENT_CATEGORIES)
};

const createAgentSchema = z.object({
  name: agentFields.name,
  systemPrompt: agentFields.systemPrompt,
  knowledge: agentFields.knowledge.optional(),
  description: agentFields.description.optional(),
  category: agentFields.category.optional()
});

const updateAgentSchema = z
  .object({
    name: agentFields.name.optional(),
    systemPrompt: agentFields.systemPrompt.optional(),
    knowledge: agentFields.knowledge.optional(),
    description: agentFields.description.nullable().optional(),
    category: agentFields.category.optional()
  })
  .refine((data) => Object.keys(data).length > 0, { message: 'No hay cambios para guardar' });

const chatMessageSchema = z.object({
  role: z.enum(['user', 'system', 'assistant']),
  content: z.string().min(1).max(8000)
});

const agentChatSchema = z.object({
  messages: z.array(chatMessageSchema).min(1).max(40),
  conversationId: z.string().min(1).max(120).optional()
});

const testChatSchema = z.object({
  message: z.string().min(1).max(4000)
});

module.exports = {
  AGENT_CATEGORIES,
  SYSTEM_PROMPT_MAX,
  KNOWLEDGE_MAX,
  createAgentSchema,
  updateAgentSchema,
  agentChatSchema,
  testChatSchema
};
