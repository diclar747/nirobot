// Dónde está cada contacto en el CRM, calculado en UN solo lugar y igual a como lo dibujan los tableros.
// Lo usan las audiencias (campañas de WhatsApp y de llamadas), el directorio de contactos y su exportación:
// así una etapa muestra en todas las pantallas la misma cantidad de gente que su columna del tablero.
//  · Embudo de ventas: la etapa de cada conversación que sigue en el tablero (su etiqueta de etapa o, si no tiene,
//    la que le corresponde por estado). Las archivadas con «Limpiar tablero» no cuentan.
//  · Tableros propios: las tarjetas activas del contacto.
// Un segmento se guarda como texto: "crm:embudo:<clave>" o "crm:etapa:<id de etapa>". Las demás etiquetas de una
// conversación (Bot, Derivado, las que escriba el equipo) NO son etapas: van aparte, como etiquetas.
const { prisma } = require('./prisma');
const boards = require('./crmBoards');

const PREFIX = 'crm:';
const funnelSegment = (key) => `${PREFIX}embudo:${key}`;
const stageSegment = (stageId) => `${PREFIX}etapa:${stageId}`;
const isSegment = (value) => typeof value === 'string' && value.startsWith(PREFIX);
const STAGE_TAGS = boards.FUNNEL_STAGES.map((stage) => stage.tag);
const isStageTag = (tag) => STAGE_TAGS.includes(tag);
// Nombre de etiqueta o clave de una etapa del embudo ("Clientes", "clientes") → su clave fija; null si no es una etapa.
function funnelKeyOf(value) {
  const text = String(value || '').trim().toLowerCase();
  const stage = boards.FUNNEL_STAGES.find((item) => item.key === text || item.tag.toLowerCase() === text);
  return stage ? stage.key : null;
}

// Una entrada por etapa de cada tablero, en el orden en que se ven en el CRM y con el nombre que les puso la empresa.
async function listSegments(organizationId) {
  await boards.ensureFunnelBoard(organizationId);
  const [list, settings] = await Promise.all([
    prisma.crmBoard.findMany({ where: { organizationId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], include: { stages: { orderBy: { position: 'asc' } } } }),
    prisma.organizationSettings.findUnique({ where: { organizationId }, select: { crmNotificationsEnabled: true } })
  ]);
  const enabled = Boolean(settings && settings.crmNotificationsEnabled);
  return list.flatMap((board) => board.stages
    .filter((stage) => board.kind !== 'funnel' || stage.systemKey)
    .map((stage) => ({
      id: board.kind === 'funnel' ? funnelSegment(stage.systemKey) : stageSegment(stage.id),
      kind: board.kind, boardId: board.id, boardName: board.name, stageId: stage.id, stageName: stage.name, color: stage.color,
      systemKey: stage.systemKey || null,
      // Mover a alguien a mano a esta etapa le envía su aviso (general + tablero + etapa prendidos).
      notifies: enabled && board.notifyEnabled && stage.notifyEnabled
    })));
}

// Por contacto: en qué segmentos está AHORA, la etapa del embudo de su conversación más reciente y sus etiquetas.
async function overview(organizationId, { contactIds = null } = {}) {
  const scope = contactIds ? { contactId: { in: contactIds } } : {};
  const [segments, conversations, cards] = await Promise.all([
    listSegments(organizationId),
    prisma.conversation.findMany({
      where: { organizationId, ...scope }, orderBy: { updatedAt: 'desc' },
      select: { id: true, contactId: true, tags: true, status: true, crmArchivedAt: true }
    }),
    prisma.crmCard.findMany({ where: { organizationId, archivedAt: null, board: { kind: 'custom' }, ...scope }, select: { contactId: true, stageId: true } })
  ]);
  const byContact = new Map();
  const entry = (contactId) => {
    if (!byContact.has(contactId)) byContact.set(contactId, { segments: new Set(), labels: new Set(), funnelKey: null, conversationId: null });
    return byContact.get(contactId);
  };
  for (const conversation of conversations) {
    const item = entry(conversation.contactId);
    if (!item.conversationId) item.conversationId = conversation.id; // la más reciente
    for (const tag of conversation.tags) if (!isStageTag(tag)) item.labels.add(tag);
    if (conversation.crmArchivedAt) continue; // ya no está en el tablero
    const key = boards.deriveFunnelStage(conversation);
    item.segments.add(funnelSegment(key));
    if (!item.funnelKey) item.funnelKey = key;
  }
  const known = new Set(segments.map((segment) => segment.id));
  for (const card of cards) {
    const id = stageSegment(card.stageId);
    if (known.has(id)) entry(card.contactId).segments.add(id);
  }
  return { segments, byContact };
}

// Lo que viaja en cada contacto de una audiencia: sus segmentos y sus etiquetas de conversación (sin las de etapa).
function presentContact(item) {
  return { crmSegments: item ? [...item.segments] : [], crmTags: item ? [...item.labels].sort((a, b) => a.localeCompare(b)) : [] };
}

// Contactos que hoy están en alguno de esos segmentos (los textos que no son segmentos se ignoran).
async function contactIdsIn(organizationId, values) {
  const wanted = new Set((values || []).filter(isSegment));
  if (!wanted.size) return [];
  const { byContact } = await overview(organizationId);
  const ids = [];
  for (const [contactId, item] of byContact) if ([...item.segments].some((id) => wanted.has(id))) ids.push(contactId);
  return ids;
}

// Nombre legible de cada segmento guardado ("Embudo de ventas · Clientes"), para mostrar la audiencia de una campaña.
async function labelsFor(organizationId, values) {
  const ids = [...new Set((values || []).filter(isSegment))];
  if (!ids.length) return {};
  const names = new Map((await listSegments(organizationId)).map((segment) => [segment.id, `${segment.boardName} · ${segment.stageName}`]));
  return Object.fromEntries(ids.map((id) => [id, names.get(id) || 'Etapa eliminada']));
}

module.exports = { PREFIX, funnelSegment, stageSegment, isSegment, isStageTag, funnelKeyOf, listSegments, overview, presentContact, contactIdsIn, labelsFor };
