// Agentes IA propios de cada organización.
//
// La API pública de Niro IA solo deja listar, crear y conversar con agentes: no hay rutas para
// editarlos ni borrarlos. Por eso la fuente de verdad es la tabla AiAgent:
//   - Crear: se crea el agente en Niro IA y se guarda acá con su upstreamId.
//   - Editar nombre/descripción: solo local (Niro IA no los usa para responder).
//   - Editar instrucciones/información/categoría: se crea un agente nuevo en Niro IA con el prompt
//     nuevo y se reemplaza upstreamId (el anterior queda en retiredUpstreamIds y ya no se usa).
//   - Eliminar: borrado lógico (deletedAt). Deja de listarse y de poder usarse.
const { prisma } = require('./prisma');
const niroAi = require('./niroAi');

const KNOWLEDGE_HEADER = '## Información de referencia\nUsá esta información para responder. Si algo no está acá, no lo inventes.';

/** Prompt que se le envía a Niro IA: instrucciones + (si hay) la información adicional. */
function composeAgentPrompt(systemPrompt, knowledge) {
  const base = String(systemPrompt || '').trim();
  const extra = String(knowledge || '').trim();
  return extra ? `${base}\n\n${KNOWLEDGE_HEADER}\n\n${extra}` : base;
}

function serializeAgent(agent) {
  return {
    id: agent.id,
    name: agent.name,
    description: agent.description,
    category: agent.category,
    systemPrompt: agent.systemPrompt,
    knowledge: agent.knowledge,
    promptChars: composeAgentPrompt(agent.systemPrompt, agent.knowledge).length,
    createdAt: agent.createdAt,
    updatedAt: agent.updatedAt
  };
}

// Agentes creados antes de que existiera la tabla: su dueño solo quedó registrado en la auditoría
// (ai_agent.created). La primera vez que la organización abre la pantalla se traen de Niro IA (que sí
// devuelve el systemPrompt) y se guardan acá. Los IDs ya conocidos —incluidos los de agentes
// eliminados o reemplazados por una edición— no se vuelven a importar.
async function importLegacyAgents(organizationId) {
  const logs = await prisma.auditLog.findMany({
    where: { organizationId, action: 'ai_agent.created', entityId: { not: null } },
    select: { entityId: true, actorUserId: true, createdAt: true }
  });
  if (!logs.length) return 0;

  const known = await prisma.aiAgent.findMany({
    where: { organizationId },
    select: { upstreamId: true, retiredUpstreamIds: true }
  });
  const knownIds = new Set();
  for (const row of known) {
    knownIds.add(row.upstreamId);
    for (const id of row.retiredUpstreamIds) knownIds.add(id);
  }
  const missing = logs.filter((log) => !knownIds.has(log.entityId));
  if (!missing.length) return 0;

  const upstream = await niroAi.listAgents();
  const byId = new Map(upstream.map((agent) => [String(agent.id), agent]));
  let imported = 0;
  for (const log of missing) {
    const remote = byId.get(log.entityId);
    if (!remote) continue;
    try {
      await prisma.aiAgent.create({
        data: {
          organizationId,
          upstreamId: log.entityId,
          name: String(remote.name || 'Agente').slice(0, 120),
          description: remote.description ? String(remote.description).slice(0, 500) : null,
          category: ['CHAT', 'CODING', 'RESEARCH'].includes(remote.category) ? remote.category : 'CHAT',
          systemPrompt: String(remote.systemPrompt || ''),
          knowledge: '',
          createdById: log.actorUserId || null,
          createdAt: log.createdAt
        }
      });
      imported += 1;
    } catch (err) {
      // P2002: otra petición en paralelo ya lo importó.
      if (!(err && err.code === 'P2002')) throw err;
    }
  }
  return imported;
}

async function listAgents(organizationId) {
  // Si Niro IA no responde, la importación se reintenta en la próxima carga: los agentes ya
  // guardados se listan igual.
  if (niroAi.isConfigured()) {
    await importLegacyAgents(organizationId).catch((err) => {
      console.error('[ai-agents] no se pudieron importar agentes anteriores:', err.message || err);
    });
  }
  return prisma.aiAgent.findMany({
    where: { organizationId, deletedAt: null },
    orderBy: { createdAt: 'asc' }
  });
}

function findAgent(organizationId, id) {
  return prisma.aiAgent.findFirst({ where: { id, organizationId, deletedAt: null } });
}

module.exports = { composeAgentPrompt, serializeAgent, importLegacyAgents, listAgents, findAgent };
