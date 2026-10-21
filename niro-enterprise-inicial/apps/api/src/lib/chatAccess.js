// Quién puede ver una conversación. Una sola fuente de verdad para las consultas (HTTP), el tiempo real y las
// notificaciones, así lo que ve un agente en la lista y lo que le llega en vivo coinciden siempre.
//
// Propietario, administrador y supervisor ven todo. Un AGENTE ve:
//   · lo que tiene asignado a él;
//   · lo que no tiene asignado y fue enviado a un área de la que es miembro;
//   · los chats nuevos sin asignar y sin área, SOLO si tiene activado el "auto chat".
// Sin auto chat, esos chats nuevos le llegan cuando un administrador se los transfiere.
const { prisma } = require('./prisma');

async function agentAccess(organizationId, userId) {
  // Primero la caché corta de agentes (la misma del tiempo real): evita 2 consultas por cada pedido de un agente.
  const cached = (await orgAgents(organizationId)).find((agent) => agent.userId === userId);
  if (cached) return { userId, organizationId, deptIds: cached.deptIds, autoChat: cached.autoChat, lineIds: cached.lineIds };
  const [memberships, user] = await Promise.all([
    prisma.departmentMember.findMany({ where: { userId, department: { organizationId } }, select: { departmentId: true } }),
    prisma.user.findUnique({ where: { id: userId }, select: { autoChat: true, lineIds: true } })
  ]);
  return { userId, organizationId, deptIds: memberships.map((m) => m.departmentId), autoChat: Boolean(user?.autoChat), lineIds: Array.isArray(user?.lineIds) ? user.lineIds : [] };
}

// Multicanal: restricción de Prisma por línea (null si el agente atiende todas las líneas).
// La conversación de la línea por defecto tiene lineId null; su "id de línea" es el organizationId.
function lineRestrictionWhere(access) {
  const allowed = access.lineIds || [];
  if (allowed.length === 0) return null; // atiende todas
  const includesDefault = access.organizationId && allowed.includes(access.organizationId);
  const others = allowed.filter((id) => id !== access.organizationId);
  const ors = [];
  if (others.length) ors.push({ lineId: { in: others } });
  if (includesDefault) ors.push({ lineId: null });
  return ors.length ? { OR: ors } : { id: '__none__' }; // por las dudas: no debería pasar
}

// Filtro de Prisma equivalente a canAgentSee, para listar y cargar conversaciones.
function agentVisibilityWhere(access) {
  const base = {
    OR: [
      { assignedToId: access.userId },
      { assignedToId: null, OR: [...(access.autoChat ? [{ departmentId: null }] : []), { departmentId: { in: access.deptIds } }] }
    ]
  };
  const lineR = lineRestrictionWhere(access);
  return lineR ? { AND: [base, lineR] } : base;
}

// Condición para tomar (claim) una conversación sin asignar.
function agentClaimWhere(access) {
  return [...(access.autoChat ? [{ departmentId: null }] : []), { departmentId: { in: access.deptIds } }];
}

function canAgentSee(access, conversation) {
  // Multicanal: si el agente atiende líneas específicas, solo ve las conversaciones de esas líneas.
  if (access.lineIds && access.lineIds.length) {
    const effectiveLine = conversation.lineId || access.organizationId;
    if (!access.lineIds.includes(effectiveLine)) return false;
  }
  if (conversation.assignedToId) return conversation.assignedToId === access.userId;
  if (conversation.departmentId) return access.deptIds.includes(conversation.departmentId);
  return access.autoChat;
}

// Agentes activos de la organización con lo necesario para decidir la visibilidad (con caché corto:
// se consulta en cada mensaje). Cambiar auto chat o áreas invalida el caché.
const CACHE_MS = 5000;
const agentCache = new Map();

function invalidateAgentCache(organizationId) {
  if (organizationId) agentCache.delete(organizationId); else agentCache.clear();
}

async function orgAgents(organizationId) {
  const hit = agentCache.get(organizationId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.agents;
  const rows = await prisma.user.findMany({
    where: { organizationId, role: 'AGENT', active: true },
    select: { id: true, autoChat: true, lineIds: true, memberships: { select: { departmentId: true } } }
  });
  const agents = rows.map((row) => ({ userId: row.id, organizationId, autoChat: row.autoChat, lineIds: Array.isArray(row.lineIds) ? row.lineIds : [], deptIds: row.memberships.map((m) => m.departmentId) }));
  agentCache.set(organizationId, { at: Date.now(), agents });
  return agents;
}

// { seeing: [ids de agentes que la ven], hidden: [ids de agentes que no] } para una conversación.
async function agentAudience(organizationId, conversation) {
  const agents = await orgAgents(organizationId);
  const seeing = [];
  const hidden = [];
  for (const agent of agents) (canAgentSee(agent, conversation) ? seeing : hidden).push(agent.userId);
  return { seeing, hidden };
}

module.exports = { agentAccess, agentVisibilityWhere, agentClaimWhere, lineRestrictionWhere, canAgentSee, agentAudience, invalidateAgentCache };
