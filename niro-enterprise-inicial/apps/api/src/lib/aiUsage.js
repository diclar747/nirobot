// Registro y resumen del uso de la API de Niro IA por organización. Cada llamada exitosa a
// niroAi.js pasa por acá una vez, para que la interfaz pueda mostrar cuánto se está usando el
// asistente sin tener que ir a consultar /wallet en la plataforma de Niro IA.
const { prisma } = require('./prisma');

const KINDS = {
  CHAT: 'chat',
  CHAT_TEST: 'chat_test',
  AGENT_CHAT: 'agent_chat',
  TRANSCRIPTION: 'transcription',
  SPEECH: 'speech',
  VISION: 'vision',
  DOCUMENT: 'document',
  IMAGE: 'image'
};

const KIND_LABEL = {
  chat: 'Respuestas del bot',
  chat_test: 'Pruebas del bot en Ajustes',
  agent_chat: 'Chat con agentes propios',
  transcription: 'Transcripción de audio',
  speech: 'Audios de voz generados',
  vision: 'Lectura de imágenes/facturas',
  document: 'Análisis de documentos',
  image: 'Imágenes generadas'
};

/** Nunca debe romper el flujo que la llamó: registrar el uso es best-effort. */
async function recordAiUsage(organizationId, kind, cost, options = {}) {
  if (!organizationId) return;
  const value = cost === null || cost === undefined || !Number.isFinite(Number(cost)) ? null : Number(cost);
  try {
    await prisma.aiUsageLog.create({
      data: { organizationId, kind, cost: value, agentId: options.agentId || null }
    });
  } catch (err) {
    console.error('[ai-usage] no se pudo registrar el uso de IA:', err.message || err);
  }
}

// Llamadas de IA de las últimas 24 h (ventana móvil): es lo que controla el tope diario.
function countLast24h(organizationId) {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return prisma.aiUsageLog.count({ where: { organizationId, createdAt: { gte: since } } });
}

// El costo es el que devuelve Niro IA en cada respuesta (campo cost), en guaraníes, igual que la
// wallet de la plataforma. Algunas rutas (chat/completions, que usa el bot) no lo informan: esas
// llamadas se cuentan pero quedan "sin costo informado" en vez de sumarse como 0.
async function getUsageSummary(organizationId, days, options = {}) {
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const where = { organizationId, createdAt: { gte: since } };
  const [grouped, missingCost, byAgentRaw, usedLast24h] = await Promise.all([
    prisma.aiUsageLog.groupBy({ by: ['kind'], where, _count: true, _sum: { cost: true } }),
    prisma.aiUsageLog.groupBy({ by: ['kind'], where: { ...where, cost: null }, _count: true }),
    prisma.aiUsageLog.groupBy({
      by: ['agentId'],
      // Todo lo que respondió un agente: pruebas desde Agentes IA y respuestas del bot de WhatsApp con ese agente.
      where: { ...where, agentId: { not: null } },
      _count: true,
      _sum: { cost: true }
    }),
    countLast24h(organizationId)
  ]);

  const missingByKind = new Map(missingCost.map((g) => [g.kind, g._count]));
  const byKind = grouped
    .map((g) => {
      const calls = g._count;
      const withoutCost = missingByKind.get(g.kind) || 0;
      const withCost = calls - withoutCost;
      const cost = withCost > 0 && g._sum.cost !== null ? Number(g._sum.cost) : null;
      return {
        kind: g.kind,
        label: KIND_LABEL[g.kind] || g.kind,
        calls,
        cost,
        callsWithoutCost: withoutCost,
        avgCost: cost !== null && withCost > 0 ? cost / withCost : null
      };
    })
    .sort((a, b) => b.calls - a.calls);

  const totalCalls = byKind.reduce((sum, k) => sum + k.calls, 0);
  const totalCost = byKind.reduce((sum, k) => sum + (k.cost || 0), 0);
  const callsWithoutCost = byKind.reduce((sum, k) => sum + k.callsWithoutCost, 0);

  const agentRows = byAgentRaw.length
    ? await prisma.aiAgent.findMany({
        where: { organizationId, id: { in: byAgentRaw.map((g) => g.agentId) } },
        select: { id: true, name: true, deletedAt: true }
      })
    : [];
  const agentById = new Map(agentRows.map((a) => [a.id, a]));
  const byAgent = byAgentRaw
    .map((g) => {
      const agent = agentById.get(g.agentId);
      const cost = g._sum.cost === null ? null : Number(g._sum.cost);
      return {
        agentId: g.agentId,
        name: agent ? agent.name : 'Agente eliminado',
        deleted: !agent || !!agent.deletedAt,
        calls: g._count,
        cost,
        avgCost: cost !== null && g._count > 0 ? cost / g._count : null
      };
    })
    .sort((a, b) => b.calls - a.calls);

  return {
    days,
    currency: 'PYG',
    totalCalls,
    totalCost,
    callsWithoutCost,
    byKind,
    byAgent,
    dailyLimit: options.dailyLimit ?? null,
    usedLast24h
  };
}

module.exports = { KINDS, KIND_LABEL, recordAiUsage, countLast24h, getUsageSummary };
