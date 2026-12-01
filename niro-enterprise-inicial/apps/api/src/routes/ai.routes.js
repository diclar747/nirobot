// Agentes IA: proxy autenticado hacia la API de Niro IA (https://niro.cnid.com.py/docs).
// La API key (NIRO_AI_API_KEY) vive solo acá, en el servidor — el frontend nunca la ve.
const express = require('express');
const { requirePermission } = require('../lib/permissions');
const { prisma } = require('../lib/prisma');
const { audit } = require('../lib/audit');
const { requireAuth, requireRole, requireCsrf, requireOrgContext } = require('../middleware/auth');
const { HttpError } = require('../lib/errors');
const { upload } = require('../middleware/upload');
const niroAi = require('../lib/niroAi');
const aiBot = require('../lib/aiBot');
const aiAgents = require('../lib/aiAgents');
const { botActiveForLine } = require('../lib/botFlow');
const { KINDS, recordAiUsage, countLast24h, getUsageSummary } = require('../lib/aiUsage');
const {
  SYSTEM_PROMPT_MAX,
  KNOWLEDGE_MAX,
  createAgentSchema,
  updateAgentSchema,
  agentChatSchema,
  testChatSchema
} = require('../validation/ai.validation');

const router = express.Router();

router.use(requireAuth, requireOrgContext);

// Crear, editar y eliminar agentes: solo roles de gestión con el permiso de agentes de IA.
// Probarlos (chatear) alcanza con tener acceso a la pantalla.
const canManageAgents = [requireRole('OWNER', 'ADMIN', 'SUPERVISOR'), requirePermission('aiAgents')];

// Los errores de validación de zod llegan al frontend como "Datos inválidos"; acá se devuelve el
// primer motivo concreto (ej. "Las instrucciones no pueden superar 20.000 caracteres").
function parseOrThrow(schema, body) {
  const result = schema.safeParse(body);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new HttpError(400, (issue && issue.message) || 'Datos inválidos');
}

// Every AI call spends money from the shared key. Cap the daily volume per organization.
const AI_DAILY_LIMIT = Math.max(1, Number(process.env.AI_DAILY_LIMIT_PER_ORG || 500));
async function enforceAiQuota(req, _res, next) {
  try {
    const used = await countLast24h(req.auth.organizationId);
    if (used >= AI_DAILY_LIMIT) return next(new HttpError(429, 'Se alcanzó el límite diario de uso de IA de tu organización'));
    next();
  } catch (err) {
    next(err);
  }
}

// Resumen de uso de la API de Niro IA: llamadas y costo (en guaraníes, lo que devuelve Niro IA)
// por tipo y por agente propio, más cuánto se usó del tope diario.
router.get('/usage/summary', async (req, res, next) => {
  try {
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const summary = await getUsageSummary(req.auth.organizationId, days, { dailyLimit: AI_DAILY_LIMIT });
    res.json(summary);
  } catch (err) {
    next(err);
  }
});

// Estado real del bot de WhatsApp para la pantalla de Agentes IA. El bot se maneja desde el flujo (/bot):
// tiene que estar publicado, encendido en al menos un número de uso negocio y tener un bloque IA para que
// la IA conteste. agentIds = agentes IA elegidos en esos bloques.
async function botStatus(organizationId, flow) {
  const nodes = flow && Array.isArray(flow.nodes) ? flow.nodes : [];
  const aiNodes = nodes.filter((node) => node && node.type === 'ai');
  const agentIds = Array.from(new Set(aiNodes.map((node) => String((node.data && node.data.agentId) || '').trim()).filter(Boolean)));
  const lines = await prisma.whatsappLine.findMany({ where: { organizationId }, select: { id: true } });
  const { META_LINE_ID } = require('../lib/waOfficialInbox');
  const candidates = new Set([organizationId, ...lines.map((line) => line.id)]);
  if (flow && Array.isArray(flow.enabledLineIds) && flow.enabledLineIds.map(String).includes(META_LINE_ID)) candidates.add(META_LINE_ID);
  const activeLines = Array.from(candidates).filter((lineId) => botActiveForLine(flow, { lineId, organizationId })).length;
  return {
    published: Boolean(flow && flow.published === true),
    activeLines,
    aiNodes: aiNodes.length,
    generalAiNodes: aiNodes.filter((node) => !String((node.data && node.data.agentId) || '').trim()).length,
    agentIds
  };
}

// Estado de la integración: si hay API key configurada en el servidor y cómo está el bot de WhatsApp.
// aiEnabled se mantiene por compatibilidad (es un ajuste viejo que ya no se puede cambiar desde ninguna pantalla).
router.get('/status', async (req, res, next) => {
  try {
    const settings = await prisma.organizationSettings.findUnique({ where: { organizationId: req.auth.organizationId } });
    res.json({
      configured: niroAi.isConfigured(),
      aiEnabled: !!(settings && settings.aiEnabled),
      systemPrompt: (settings && settings.systemPrompt) || '',
      defaultPersona: aiBot.DEFAULT_PERSONA,
      limits: { systemPrompt: SYSTEM_PROMPT_MAX, knowledge: KNOWLEDGE_MAX },
      bot: await botStatus(req.auth.organizationId, settings && settings.botFlow)
    });
  } catch (err) {
    next(err);
  }
});

// Prueba rápida del bot de WhatsApp/widget con el prompt actual de la organización, sin
// necesidad de una conversación real. Útil desde Ajustes para validar el tono antes de activarlo.
router.post('/chat/test', enforceAiQuota, requirePermission('aiAgents'), requireCsrf, async (req, res, next) => {
  try {
    const data = testChatSchema.parse(req.body);
    const settings = await prisma.organizationSettings.findUnique({
      where: { organizationId: req.auth.organizationId },
      include: { organization: { select: { name: true } } }
    });
    const systemPrompt = aiBot.buildSystemPrompt(settings, settings?.organization?.name || null);
    const { content, cost } = await niroAi.chatCompletion([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: data.message }
    ]);
    await recordAiUsage(req.auth.organizationId, KINDS.CHAT_TEST, cost);
    res.json({ reply: content, cost });
  } catch (err) {
    next(err);
  }
});

router.get('/agents', async (req, res, next) => {
  try {
    const agents = await aiAgents.listAgents(req.auth.organizationId);
    res.json({ agents: agents.map(aiAgents.serializeAgent) });
  } catch (err) {
    next(err);
  }
});

router.post('/agents', ...canManageAgents, requireCsrf, async (req, res, next) => {
  try {
    const data = parseOrThrow(createAgentSchema, req.body);
    const category = data.category || 'CHAT';
    const knowledge = data.knowledge || '';
    const remote = await niroAi.createAgent({
      name: data.name,
      description: data.description || undefined,
      category,
      systemPrompt: aiAgents.composeAgentPrompt(data.systemPrompt, knowledge)
    });
    const upstreamId = remote && remote.id ? String(remote.id) : null;
    if (!upstreamId) throw new HttpError(502, 'Niro IA no devolvió el ID del agente creado');
    const agent = await prisma.aiAgent.create({
      data: {
        organizationId: req.auth.organizationId,
        upstreamId,
        name: data.name,
        description: data.description || null,
        category,
        systemPrompt: data.systemPrompt,
        knowledge,
        createdById: req.auth.userId
      }
    });
    await audit(prisma, {
      organizationId: req.auth.organizationId,
      actorUserId: req.auth.userId,
      action: 'ai_agent.created',
      entityType: 'AiAgent',
      entityId: upstreamId,
      metadata: { agentId: agent.id, name: data.name, category }
    });
    res.status(201).json({ agent: aiAgents.serializeAgent(agent) });
  } catch (err) {
    next(err);
  }
});

router.patch('/agents/:id', ...canManageAgents, requireCsrf, async (req, res, next) => {
  try {
    const data = parseOrThrow(updateAgentSchema, req.body);
    const current = await aiAgents.findAgent(req.auth.organizationId, req.params.id);
    if (!current) throw new HttpError(404, 'Agente no encontrado');

    const nextValues = {
      name: data.name ?? current.name,
      description: data.description === undefined ? current.description : data.description || null,
      category: data.category ?? current.category,
      systemPrompt: data.systemPrompt ?? current.systemPrompt,
      knowledge: data.knowledge ?? current.knowledge
    };
    const promptChanged =
      aiAgents.composeAgentPrompt(nextValues.systemPrompt, nextValues.knowledge) !==
        aiAgents.composeAgentPrompt(current.systemPrompt, current.knowledge) || nextValues.category !== current.category;

    const update = { ...nextValues };
    if (promptChanged) {
      // Niro IA no permite editar un agente: se crea uno nuevo con el prompt actualizado.
      const remote = await niroAi.createAgent({
        name: nextValues.name,
        description: nextValues.description || undefined,
        category: nextValues.category,
        systemPrompt: aiAgents.composeAgentPrompt(nextValues.systemPrompt, nextValues.knowledge)
      });
      if (!remote || !remote.id) throw new HttpError(502, 'Niro IA no devolvió el ID del agente actualizado');
      update.upstreamId = String(remote.id);
      update.retiredUpstreamIds = { push: current.upstreamId };
    }

    const agent = await prisma.aiAgent.update({ where: { id: current.id }, data: update });
    const changed = Object.keys(nextValues).filter((key) => nextValues[key] !== current[key]);
    await audit(prisma, {
      organizationId: req.auth.organizationId,
      actorUserId: req.auth.userId,
      action: 'ai_agent.updated',
      entityType: 'AiAgent',
      entityId: agent.id,
      metadata: { name: agent.name, changed, upstreamId: agent.upstreamId }
    });
    res.json({ agent: aiAgents.serializeAgent(agent) });
  } catch (err) {
    next(err);
  }
});

router.delete('/agents/:id', ...canManageAgents, requireCsrf, async (req, res, next) => {
  try {
    const current = await aiAgents.findAgent(req.auth.organizationId, req.params.id);
    if (!current) throw new HttpError(404, 'Agente no encontrado');
    await prisma.aiAgent.update({ where: { id: current.id }, data: { deletedAt: new Date() } });
    await audit(prisma, {
      organizationId: req.auth.organizationId,
      actorUserId: req.auth.userId,
      action: 'ai_agent.deleted',
      entityType: 'AiAgent',
      entityId: current.id,
      metadata: { name: current.name, upstreamId: current.upstreamId }
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

router.post('/agents/:id/chat', requireCsrf, enforceAiQuota, async (req, res, next) => {
  try {
    const data = agentChatSchema.parse(req.body);
    const agent = await aiAgents.findAgent(req.auth.organizationId, req.params.id);
    if (!agent) throw new HttpError(404, 'Agente no encontrado');
    const { content, cost, conversationId } = await niroAi.chatWithAgent(agent.upstreamId, data.messages, {
      conversationId: data.conversationId
    });
    await recordAiUsage(req.auth.organizationId, KINDS.AGENT_CHAT, cost, { agentId: agent.id });
    res.json({ reply: content, cost, conversationId });
  } catch (err) {
    next(err);
  }
});

// OCR / lectura de factura sobre una imagen subida a mano (por ejemplo, para precargar un
// pedido desde la foto de una factura). mode='invoice' devuelve el JSON estructurado.
router.post('/vision/extract', requireCsrf, enforceAiQuota, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new HttpError(400, 'Falta el archivo');
    const mode = req.body.mode === 'invoice' ? 'invoice' : 'text';
    const question = req.body.question ? String(req.body.question).slice(0, 500) : undefined;
    const result = await niroAi.visionExtract(req.file.buffer, req.file.originalname, req.file.mimetype, { mode, question });
    await recordAiUsage(req.auth.organizationId, KINDS.VISION, result.cost);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Preguntas y respuestas sobre un PDF con texto seleccionable.
router.post('/documents/analyze', requireCsrf, enforceAiQuota, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new HttpError(400, 'Falta el archivo');
    const question = req.body.question ? String(req.body.question).slice(0, 500) : undefined;
    const result = await niroAi.analyzeDocument(req.file.buffer, req.file.originalname, req.file.mimetype, { question });
    await recordAiUsage(req.auth.organizationId, KINDS.DOCUMENT, result.cost);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Transcripción manual de un audio (fuera del flujo de WhatsApp), para probar la integración.
router.post('/audio/transcriptions', requireCsrf, enforceAiQuota, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new HttpError(400, 'Falta el archivo');
    const result = await niroAi.transcribeAudio(req.file.buffer, req.file.originalname, req.file.mimetype);
    await recordAiUsage(req.auth.organizationId, KINDS.TRANSCRIPTION, result.cost);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
