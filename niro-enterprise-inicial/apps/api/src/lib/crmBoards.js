// Tableros del CRM. Cada empresa arma sus procesos (Pedidos, Ventas, Servicios…) como tableros con etapas propias.
//  · El tablero "funnel" es el embudo de ventas de siempre: sus tarjetas son las CONVERSACIONES y sus cinco etapas
//    salen del estado y las etiquetas de cada conversación (se pueden renombrar, no agregar ni quitar).
//  · En los tableros "custom" las tarjetas son CrmCard (un contacto, y opcionalmente su conversación y un pedido)
//    y las etapas se crean, renombran, ordenan y borran libremente.
// Mover una tarjeta de etapa puede avisarle al contacto (ver crmNotifications.js). Renombrar, importar, limpiar o
// restaurar NUNCA envía nada.
const { prisma } = require('./prisma');
const { HttpError } = require('./errors');
const notifications = require('./crmNotifications');
const { contactAvatarUrlFor } = require('./avatars');

// Etapas del embudo: la etiqueta guardada en Conversation.tags y el estado que le corresponde (ver web/lib/crmStage.ts).
const FUNNEL_STAGES = [
  { key: 'abiertas', name: 'Abiertas', tag: 'Abiertas', color: '#0284c7', status: 'OPEN' },
  { key: 'pendientes', name: 'Pendientes', tag: 'Pendientes', color: '#f59e0b', status: 'PENDING' },
  { key: 'clientes', name: 'Clientes', tag: 'Clientes', color: '#10b981', status: null },
  { key: 'interesados', name: 'Interesados', tag: 'Interesados', color: '#8b5cf6', status: null },
  { key: 'cerradas', name: 'Cerradas', tag: 'Cerradas', color: '#64748b', status: 'CLOSED' }
];
const FUNNEL_TAGS = FUNNEL_STAGES.map((s) => s.tag);
const COLORS = ['#0284c7', '#f59e0b', '#10b981', '#8b5cf6', '#ef4444', '#06b6d4', '#ec4899', '#64748b'];
const MAX_BOARDS = 20;
const MAX_STAGES = 12;
const CARD_INCLUDE = { contact: true, order: { include: { items: true } }, stage: { select: { id: true, name: true } } };

const cleanName = (value, max = 60) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanColor = (value, fallback) => (/^#[0-9a-fA-F]{6}$/.test(String(value || '')) ? String(value).toLowerCase() : fallback);

// Clientes e Interesados son una clasificación: valen por su etiqueta. Abiertas, Pendientes y Cerradas reflejan el
// ESTADO de la conversación, así que manda el estado: una etiqueta «Cerradas» que quedó vieja (el chat se cerró y
// el cliente volvió a escribir, o se resolvió sin pasar por el tablero) no puede dejar la tarjeta en otra columna.
// Tiene que coincidir con deriveStage de web/src/lib/crmStage.ts.
function deriveFunnelStage(conversation) {
  const tags = conversation.tags || [];
  if (tags.includes('Clientes')) return 'clientes';
  if (tags.includes('Interesados')) return 'interesados';
  if (conversation.status === 'PENDING') return 'pendientes';
  if (conversation.status === 'RESOLVED' || conversation.status === 'CLOSED') return 'cerradas';
  return 'abiertas';
}

// La misma regla, como condición de base de datos: sirve para contar y paginar cada columna del embudo sin traer
// todas las conversaciones de la empresa.
function funnelWhere(key) {
  if (key === 'clientes') return { tags: { has: 'Clientes' } };
  if (key === 'interesados') return { tags: { has: 'Interesados' }, NOT: { tags: { has: 'Clientes' } } };
  const unclassified = { NOT: { tags: { hasSome: ['Clientes', 'Interesados'] } } };
  if (key === 'pendientes') return { ...unclassified, status: 'PENDING' };
  if (key === 'cerradas') return { ...unclassified, status: { in: ['RESOLVED', 'CLOSED'] } };
  return { ...unclassified, status: 'OPEN' };
}

// Embudo de ventas para el tablero. El total de cada columna es el real; las tarjetas llegan por páginas (las más
// recientes primero) porque una empresa puede tener miles de conversaciones. `visibility` limita lo que ve un agente.
const FUNNEL_PAGE = 60;
async function funnelCounts(organizationId, visibility = {}) {
  const base = { organizationId, crmArchivedAt: null, ...visibility };
  const counts = await Promise.all(FUNNEL_STAGES.map((stage) => prisma.conversation.count({ where: { AND: [base, funnelWhere(stage.key)] } })));
  return Object.fromEntries(FUNNEL_STAGES.map((stage, index) => [stage.key, counts[index]]));
}
async function funnelPage(organizationId, key, { skip = 0, visibility = {} } = {}) {
  if (!FUNNEL_STAGES.some((stage) => stage.key === key)) throw new HttpError(404, 'Etapa no encontrada');
  const { CONVERSATION_INCLUDE, sanitizeConversation } = require('./conversations');
  const rows = await prisma.conversation.findMany({
    where: { AND: [{ organizationId, crmArchivedAt: null, ...visibility }, funnelWhere(key)] },
    include: CONVERSATION_INCLUDE, orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], skip: Math.max(0, Number(skip) || 0), take: FUNNEL_PAGE
  });
  return rows.map(sanitizeConversation);
}

// El embudo existe siempre: se crea la primera vez que se piden los tableros de la empresa.
async function ensureFunnelBoard(organizationId) {
  const include = { stages: { orderBy: { position: 'asc' } } };
  let board = await prisma.crmBoard.findFirst({ where: { organizationId, kind: 'funnel' }, include });
  if (!board) {
    try {
      board = await prisma.crmBoard.create({
        data: {
          organizationId, name: 'Embudo de ventas', kind: 'funnel', position: 0,
          stages: { create: FUNNEL_STAGES.map((s, index) => ({ organizationId, name: s.name, color: s.color, position: index, systemKey: s.key })) }
        },
        include
      });
    } catch (err) {
      if (err.code !== 'P2002') throw err; // otra pestaña lo creó al mismo tiempo
      board = await prisma.crmBoard.findFirst({ where: { organizationId, kind: 'funnel' }, include });
    }
  }
  return board;
}

const presentStage = (stage, count = 0) => ({
  id: stage.id, name: stage.name, color: stage.color, position: stage.position, systemKey: stage.systemKey,
  notifyEnabled: stage.notifyEnabled, notifyOnce: stage.notifyOnce, messageTemplate: stage.messageTemplate, cards: count
});
function presentBoard(board, counts = new Map(), archived = 0) {
  return {
    id: board.id, name: board.name, kind: board.kind, notifyEnabled: board.notifyEnabled, position: board.position,
    stages: board.stages.map((stage) => presentStage(stage, counts.get(stage.id) || 0)), archivedCards: archived
  };
}
function presentCard(card) {
  const order = card.order;
  return {
    id: card.id, boardId: card.boardId, stageId: card.stageId, title: card.title, conversationId: card.conversationId,
    stageEnteredAt: card.stageEnteredAt, createdAt: card.createdAt, updatedAt: card.updatedAt, archivedAt: card.archivedAt,
    stageName: card.stage ? card.stage.name : null,
    contact: card.contact ? { id: card.contact.id, name: card.contact.name, phone: card.contact.phone, email: card.contact.email, avatarUrl: contactAvatarUrlFor(card.contact.avatarUrl) } : null,
    order: order ? { id: order.id, number: notifications.orderNumber(order), status: order.status, total: (order.items || []).reduce((sum, item) => sum + Number(item.unitPrice || 0) * item.quantity, 0) } : null
  };
}

async function listBoards(organizationId) {
  await ensureFunnelBoard(organizationId);
  const boards = await prisma.crmBoard.findMany({ where: { organizationId }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], include: { stages: { orderBy: { position: 'asc' } } } });
  const [active, archived, funnelArchived] = await Promise.all([
    prisma.crmCard.groupBy({ by: ['stageId'], where: { organizationId, archivedAt: null }, _count: true }),
    prisma.crmCard.groupBy({ by: ['boardId'], where: { organizationId, archivedAt: { not: null } }, _count: true }),
    prisma.conversation.count({ where: { organizationId, crmArchivedAt: { not: null } } })
  ]);
  const counts = new Map(active.map((row) => [row.stageId, row._count]));
  const archivedBy = new Map(archived.map((row) => [row.boardId, row._count]));
  return boards.map((board) => presentBoard(board, counts, board.kind === 'funnel' ? funnelArchived : archivedBy.get(board.id) || 0));
}

async function loadBoard(organizationId, boardId) {
  const board = await prisma.crmBoard.findFirst({ where: { id: boardId, organizationId }, include: { stages: { orderBy: { position: 'asc' } } } });
  if (!board) throw new HttpError(404, 'Tablero no encontrado');
  return board;
}
async function loadStage(organizationId, stageId) {
  const stage = await prisma.crmBoardStage.findFirst({ where: { id: stageId, organizationId }, include: { board: true } });
  if (!stage) throw new HttpError(404, 'Etapa no encontrada');
  return stage;
}

// ---------------------------------------------------------------- Tableros y etapas
async function createBoard(organizationId, { name, stages }, actorUserId = null) {
  const title = cleanName(name);
  if (title.length < 2) throw new HttpError(400, 'Escribí el nombre del tablero.');
  const names = (Array.isArray(stages) ? stages : []).map((s) => cleanName(typeof s === 'string' ? s : s && s.name, 40)).filter(Boolean);
  if (names.length < 2) throw new HttpError(400, 'Un tablero necesita al menos dos etapas.');
  if (names.length > MAX_STAGES) throw new HttpError(400, `Un tablero admite hasta ${MAX_STAGES} etapas.`);
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) throw new HttpError(400, 'Hay dos etapas con el mismo nombre.');
  if (await prisma.crmBoard.count({ where: { organizationId } }) >= MAX_BOARDS) throw new HttpError(409, `Se pueden tener hasta ${MAX_BOARDS} tableros.`);
  const last = await prisma.crmBoard.aggregate({ where: { organizationId }, _max: { position: true } });
  const board = await prisma.crmBoard.create({
    data: {
      organizationId, name: title, kind: 'custom', position: (last._max.position || 0) + 1, createdByUserId: actorUserId,
      stages: { create: names.map((stageName, index) => ({ organizationId, name: stageName, color: COLORS[index % COLORS.length], position: index })) }
    },
    include: { stages: { orderBy: { position: 'asc' } } }
  });
  return presentBoard(board);
}

// Renombrar o prender/apagar los avisos del tablero. Renombrar nunca envía nada; apagar cancela lo que estaba en cola.
async function updateBoard(organizationId, boardId, patch) {
  const board = await loadBoard(organizationId, boardId);
  const data = {};
  if (patch.name !== undefined) {
    const title = cleanName(patch.name);
    if (title.length < 2) throw new HttpError(400, 'Escribí el nombre del tablero.');
    data.name = title;
  }
  if (typeof patch.notifyEnabled === 'boolean') data.notifyEnabled = patch.notifyEnabled;
  const updated = await prisma.crmBoard.update({ where: { id: board.id }, data, include: { stages: { orderBy: { position: 'asc' } } } });
  let cancelled = 0;
  if (data.notifyEnabled === false && board.notifyEnabled) cancelled = await notifications.cancelPending({ organizationId, boardId: board.id }, 'Se desactivaron las notificaciones del tablero.');
  return { board: presentBoard(updated), cancelled };
}

async function deleteBoard(organizationId, boardId) {
  const board = await loadBoard(organizationId, boardId);
  if (board.kind === 'funnel') throw new HttpError(409, 'El embudo de ventas no se puede eliminar.');
  const cards = await prisma.crmCard.count({ where: { boardId: board.id, archivedAt: null } });
  if (cards > 0) throw new HttpError(409, `El tablero tiene ${cards} tarjeta${cards === 1 ? '' : 's'}. Limpialo (se archivan) antes de eliminarlo.`);
  await notifications.cancelPending({ organizationId, boardId: board.id }, 'Se eliminó el tablero.');
  await prisma.$transaction([prisma.crmCard.deleteMany({ where: { boardId: board.id } }), prisma.crmBoard.delete({ where: { id: board.id } })]);
  return board;
}

async function addStage(organizationId, boardId, { name, color }) {
  const board = await loadBoard(organizationId, boardId);
  if (board.kind === 'funnel') throw new HttpError(409, 'Las etapas del embudo de ventas son fijas: se pueden renombrar, no agregar.');
  const title = cleanName(name, 40);
  if (!title) throw new HttpError(400, 'Escribí el nombre de la etapa.');
  if (board.stages.length >= MAX_STAGES) throw new HttpError(409, `Un tablero admite hasta ${MAX_STAGES} etapas.`);
  if (board.stages.some((s) => s.name.toLowerCase() === title.toLowerCase())) throw new HttpError(409, 'Ya hay una etapa con ese nombre.');
  const stage = await prisma.crmBoardStage.create({ data: { boardId: board.id, organizationId, name: title, color: cleanColor(color, COLORS[board.stages.length % COLORS.length]), position: board.stages.length } });
  return presentStage(stage);
}

// Nombre, color, aviso y mensaje de una etapa. Apagar el aviso cancela los que estaban en cola para esa etapa.
async function updateStage(organizationId, stageId, patch) {
  const stage = await loadStage(organizationId, stageId);
  const data = {};
  if (patch.name !== undefined) {
    const title = cleanName(patch.name, 40);
    if (!title) throw new HttpError(400, 'Escribí el nombre de la etapa.');
    const clash = await prisma.crmBoardStage.findFirst({ where: { boardId: stage.boardId, id: { not: stage.id }, name: { equals: title, mode: 'insensitive' } } });
    if (clash) throw new HttpError(409, 'Ya hay una etapa con ese nombre.');
    data.name = title;
  }
  if (patch.color !== undefined) data.color = cleanColor(patch.color, stage.color);
  if (typeof patch.notifyOnce === 'boolean') data.notifyOnce = patch.notifyOnce;
  if (patch.messageTemplate !== undefined) {
    const template = String(patch.messageTemplate || '').replace(/\r\n/g, '\n').trim();
    if (template.length > notifications.MAX_LENGTH) throw new HttpError(400, `El mensaje admite hasta ${notifications.MAX_LENGTH} caracteres.`);
    data.messageTemplate = template;
  }
  if (typeof patch.notifyEnabled === 'boolean') data.notifyEnabled = patch.notifyEnabled;
  // No se puede dejar prendido un aviso que no se va a poder enviar.
  const willNotify = data.notifyEnabled !== undefined ? data.notifyEnabled : stage.notifyEnabled;
  const template = data.messageTemplate !== undefined ? data.messageTemplate : stage.messageTemplate;
  if (willNotify) {
    const check = notifications.preview({ template, boardName: stage.board.name, stageName: data.name || stage.name });
    if (check.problem) throw new HttpError(400, check.problem);
  }
  const updated = await prisma.crmBoardStage.update({ where: { id: stage.id }, data });
  let cancelled = 0;
  if (data.notifyEnabled === false && stage.notifyEnabled) cancelled = await notifications.cancelPending({ organizationId, stageId: stage.id }, 'Se desactivó el aviso de esta etapa.');
  return { stage: presentStage(updated), cancelled };
}

async function reorderStages(organizationId, boardId, stageIds) {
  const board = await loadBoard(organizationId, boardId);
  if (board.kind === 'funnel') throw new HttpError(409, 'El orden de las etapas del embudo de ventas es fijo.');
  const ids = Array.isArray(stageIds) ? stageIds.map(String) : [];
  if (ids.length !== board.stages.length || new Set(ids).size !== ids.length || !board.stages.every((s) => ids.includes(s.id))) throw new HttpError(400, 'La lista de etapas no coincide con las del tablero.');
  await prisma.$transaction(ids.map((id, index) => prisma.crmBoardStage.update({ where: { id }, data: { position: index } })));
  return presentBoard(await loadBoard(organizationId, boardId));
}

async function deleteStage(organizationId, stageId) {
  const stage = await loadStage(organizationId, stageId);
  if (stage.board.kind === 'funnel') throw new HttpError(409, 'Las etapas del embudo de ventas no se pueden eliminar.');
  if (await prisma.crmBoardStage.count({ where: { boardId: stage.boardId } }) <= 2) throw new HttpError(409, 'Un tablero necesita al menos dos etapas.');
  const cards = await prisma.crmCard.count({ where: { stageId: stage.id } });
  if (cards > 0) throw new HttpError(409, `Hay ${cards} tarjeta${cards === 1 ? '' : 's'} en esta etapa (contando las archivadas). Movelas a otra etapa antes de eliminarla.`);
  await notifications.cancelPending({ organizationId, stageId: stage.id }, 'Se eliminó la etapa.');
  await prisma.crmBoardStage.delete({ where: { id: stage.id } });
  return stage;
}

// ---------------------------------------------------------------- Tarjetas (tableros propios)
async function listCards(organizationId, boardId, { archived = false } = {}) {
  const board = await loadBoard(organizationId, boardId);
  if (board.kind === 'funnel') throw new HttpError(400, 'Las tarjetas del embudo de ventas son las conversaciones.');
  const cards = await prisma.crmCard.findMany({
    where: { boardId: board.id, archivedAt: archived ? { not: null } : null }, include: CARD_INCLUDE,
    orderBy: archived ? { archivedAt: 'desc' } : { stageEnteredAt: 'desc' }, take: 1000
  });
  return cards.map(presentCard);
}

async function loadCard(organizationId, cardId) {
  const card = await prisma.crmCard.findFirst({ where: { id: cardId, organizationId }, include: { ...CARD_INCLUDE, board: true } });
  if (!card) throw new HttpError(404, 'Tarjeta no encontrada');
  return card;
}

// Pedido de ese contacto y de esta empresa (o null). Nunca el de otra organización.
async function resolveOrder(organizationId, contactId, orderId) {
  if (!orderId) return null;
  const order = await prisma.order.findFirst({ where: { id: orderId, organizationId } });
  if (!order) throw new HttpError(404, 'Pedido no encontrado');
  if (order.contactId !== contactId) throw new HttpError(400, 'Ese pedido es de otro contacto.');
  return order;
}

// Crear una tarjeta no es "mover": solo avisa si quien la crea lo pide expresamente (notify).
async function createCard(organizationId, boardId, { contactId, stageId, orderId = null, title = null, notify = false, moveId = null, conversationId = null }, actor = null) {
  const board = await loadBoard(organizationId, boardId);
  if (board.kind === 'funnel') throw new HttpError(400, 'En el embudo de ventas las tarjetas se crean solas con cada conversación.');
  const stage = stageId ? board.stages.find((s) => s.id === stageId) : board.stages[0];
  if (!stage) throw new HttpError(404, 'Etapa no encontrada');
  const contact = await prisma.contact.findFirst({ where: { id: String(contactId || ''), organizationId } });
  if (!contact) throw new HttpError(404, 'Contacto no encontrado');
  const order = await resolveOrder(organizationId, contact.id, orderId);
  const duplicate = await prisma.crmCard.findFirst({ where: { boardId: board.id, contactId: contact.id, archivedAt: null, orderId: order ? order.id : null } });
  if (duplicate) throw new HttpError(409, order ? 'Ese pedido ya tiene una tarjeta en este tablero.' : 'Ese contacto ya tiene una tarjeta en este tablero.');
  // Si se manda desde un chat, la tarjeta queda ligada a ESE chat; si no, al más reciente del contacto.
  const conversation = (conversationId && await prisma.conversation.findFirst({ where: { id: String(conversationId), organizationId, contactId: contact.id }, select: { id: true } }))
    || await prisma.conversation.findFirst({ where: { organizationId, contactId: contact.id }, orderBy: { updatedAt: 'desc' }, select: { id: true } });
  const card = await prisma.crmCard.create({
    data: { organizationId, boardId: board.id, stageId: stage.id, contactId: contact.id, orderId: order ? order.id : null, conversationId: conversation ? conversation.id : null, title: cleanName(title, 120) || null, createdByUserId: actor ? actor.id : null },
    include: CARD_INCLUDE
  });
  let notification = null;
  if (notify === true) {
    notification = await notifications.enqueueForMove({ organizationId, board, fromStage: null, toStage: stage, card, contact, order, actor, moveKey: `new:${card.id}:${String(moveId || 'x').slice(0, 60)}` });
  }
  return { card: presentCard(card), notification: notification ? await notifications.present(notification) : null };
}

// Desde el chat: mandar un contacto a una etapa de un tablero propio. Si ya tiene tarjeta en ese tablero, se mueve
// (igual que arrastrarla); si no, se crea en esa etapa. En los dos casos la tarjeta ENTRA a la etapa: avisa con las
// reglas de siempre (tres interruptores, una sola vez por movimiento).
async function place(organizationId, boardId, { contactId, conversationId = null, stageId, moveId }, actor = null) {
  const board = await loadBoard(organizationId, boardId);
  if (board.kind === 'funnel') throw new HttpError(400, 'La etapa del embudo de ventas se cambia desde la propia conversación.');
  if (!board.stages.some((s) => s.id === stageId)) throw new HttpError(404, 'Etapa no encontrada en este tablero');
  const existing = await prisma.crmCard.findFirst({ where: { organizationId, boardId: board.id, contactId: String(contactId || ''), archivedAt: null }, orderBy: { updatedAt: 'desc' }, select: { id: true } });
  if (existing) return { ...(await moveCard(organizationId, existing.id, { stageId, moveId }, actor)), created: false };
  return { ...(await createCard(organizationId, boardId, { contactId, stageId, notify: true, moveId, conversationId }, actor)), created: true, moved: true };
}

// En qué tablero propio y en qué etapa está cada contacto (tarjetas activas): la bandeja lo muestra como etiquetas.
async function placements(organizationId) {
  const cards = await prisma.crmCard.findMany({
    where: { organizationId, archivedAt: null, board: { kind: 'custom' } }, orderBy: { updatedAt: 'desc' }, take: 5000,
    select: { id: true, contactId: true, conversationId: true, boardId: true, stageId: true, board: { select: { name: true } }, stage: { select: { name: true, color: true } } }
  });
  return cards.map((card) => ({ cardId: card.id, contactId: card.contactId, conversationId: card.conversationId, boardId: card.boardId, boardName: card.board.name, stageId: card.stageId, stageName: card.stage.name, color: card.stage.color }));
}

async function updateCard(organizationId, cardId, patch) {
  const card = await loadCard(organizationId, cardId);
  const data = {};
  if (patch.title !== undefined) data.title = cleanName(patch.title, 120) || null;
  if (patch.orderId !== undefined) data.orderId = patch.orderId ? (await resolveOrder(organizationId, card.contactId, patch.orderId)).id : null;
  const updated = await prisma.crmCard.update({ where: { id: card.id }, data, include: CARD_INCLUDE });
  return presentCard(updated);
}

/**
 * Mueve una tarjeta a otra etapa. Primero se GUARDA; recién con el cambio confirmado se registra el aviso.
 * moveId identifica el gesto del usuario: si el mismo pedido llega dos veces (mala conexión) el aviso no se duplica.
 * notify=false mueve sin avisar (operaciones masivas donde se eligió no notificar).
 */
async function moveCard(organizationId, cardId, { stageId, moveId = null, notify = true }, actor = null) {
  const card = await loadCard(organizationId, cardId);
  if (card.archivedAt) throw new HttpError(409, 'La tarjeta está archivada. Restaurala para moverla.');
  const stages = await prisma.crmBoardStage.findMany({ where: { boardId: card.boardId } });
  const toStage = stages.find((s) => s.id === String(stageId || ''));
  if (!toStage) throw new HttpError(404, 'Etapa no encontrada en este tablero');
  const fromStage = stages.find((s) => s.id === card.stageId) || null;
  // Soltarla en la misma columna no es un cambio de etapa.
  if (toStage.id === card.stageId) return { card: presentCard(card), moved: false, notification: null };
  const updated = await prisma.crmCard.updateMany({ where: { id: card.id, stageId: card.stageId, archivedAt: null }, data: { stageId: toStage.id, stageEnteredAt: new Date() } });
  // Otra persona la movió en el mismo instante: se informa el estado real, sin avisos nuevos.
  if (updated.count !== 1) return { card: presentCard(await loadCard(organizationId, cardId)), moved: false, notification: null };
  const fresh = await loadCard(organizationId, cardId);
  let notification = null;
  if (notify !== false) {
    notification = await notifications.enqueueForMove({
      organizationId, board: card.board, fromStage, toStage, card: fresh, contact: fresh.contact, order: fresh.order, actor,
      moveKey: `card:${card.id}:${String(moveId || `${card.stageId}>${toStage.id}@${fresh.stageEnteredAt.getTime()}`).slice(0, 80)}`
    });
  }
  return { card: presentCard(fresh), moved: true, fromStageId: card.stageId, notification: notification ? await notifications.present(notification) : null };
}

// Mover todas las tarjetas de una etapa a otra. Quien lo hace elige EXPRESAMENTE si se avisa a los contactos.
async function bulkMove(organizationId, boardId, { fromStageId, toStageId, notify }, actor = null) {
  if (typeof notify !== 'boolean') throw new HttpError(400, 'Indicá si querés notificar a los contactos de las tarjetas que se mueven.');
  const board = await loadBoard(organizationId, boardId);
  if (board.kind === 'funnel') throw new HttpError(400, 'En el embudo de ventas las tarjetas se mueven de a una.');
  if (!board.stages.some((s) => s.id === fromStageId) || !board.stages.some((s) => s.id === toStageId)) throw new HttpError(404, 'Etapa no encontrada en este tablero');
  if (fromStageId === toStageId) throw new HttpError(400, 'Elegí una etapa de destino distinta.');
  const cards = await prisma.crmCard.findMany({ where: { boardId: board.id, stageId: fromStageId, archivedAt: null }, select: { id: true }, orderBy: { stageEnteredAt: 'asc' } });
  const batch = `bulk${Date.now().toString(36)}`;
  let moved = 0;
  let queued = 0;
  for (const { id } of cards) {
    const result = await moveCard(organizationId, id, { stageId: toStageId, moveId: batch, notify }, actor);
    if (result.moved) moved += 1;
    if (result.notification) queued += 1;
  }
  return { moved, notifications: queued };
}

// ---------------------------------------------------------------- Limpiar tablero (archivar) y restaurar
// scope: board (todo) | stage (una etapa) | before (tarjetas anteriores a una fecha).
function archiveScope(board, { scope, stageId, before }) {
  if (!['board', 'stage', 'before'].includes(scope)) throw new HttpError(400, 'Elegí qué limpiar: todo el tablero, una etapa o por fecha.');
  const stage = scope === 'stage' ? board.stages.find((s) => s.id === stageId) : null;
  if (scope === 'stage' && !stage) throw new HttpError(404, 'Etapa no encontrada en este tablero');
  let limit = null;
  if (scope === 'before') {
    limit = /^\d{4}-\d{2}-\d{2}$/.test(String(before || '')) ? new Date(`${before}T00:00:00.000-03:00`) : null;
    if (!limit || Number.isNaN(limit.getTime())) throw new HttpError(400, 'Indicá hasta qué fecha archivar.');
  }
  return { stage, limit };
}

async function funnelConversationIds(organizationId, { stage, limit }) {
  const rows = await prisma.conversation.findMany({ where: { organizationId, crmArchivedAt: null, ...(limit ? { updatedAt: { lt: limit } } : {}) }, select: { id: true, status: true, tags: true } });
  return rows.filter((c) => !stage || deriveFunnelStage(c) === stage.systemKey).map((c) => c.id);
}

async function archiveCount(organizationId, boardId, options) {
  const board = await loadBoard(organizationId, boardId);
  const target = archiveScope(board, options);
  if (board.kind === 'funnel') return (await funnelConversationIds(organizationId, target)).length;
  return prisma.crmCard.count({ where: { boardId: board.id, archivedAt: null, ...(target.stage ? { stageId: target.stage.id } : {}), ...(target.limit ? { stageEnteredAt: { lt: target.limit } } : {}) } });
}

// Archiva: el tablero queda vacío pero no se borra nada (contactos, chats, pedidos e historial siguen igual).
// No envía avisos y cancela los que todavía estaban en cola para esas tarjetas.
async function archive(organizationId, boardId, options, actorUserId = null) {
  const board = await loadBoard(organizationId, boardId);
  const target = archiveScope(board, options);
  const now = new Date();
  let count = 0;
  let cancelled = 0;
  if (board.kind === 'funnel') {
    const ids = await funnelConversationIds(organizationId, target);
    for (let i = 0; i < ids.length; i += 500) {
      const chunk = ids.slice(i, i + 500);
      // updatedAt no se toca: archivar no es actividad de la conversación.
      count += await prisma.$executeRaw`UPDATE "Conversation" SET "crmArchivedAt" = ${now} WHERE "organizationId" = ${organizationId} AND "crmArchivedAt" IS NULL AND "id" = ANY(${chunk})`;
      cancelled += await notifications.cancelPending({ organizationId, boardId: board.id, cardId: null, conversationId: { in: chunk } }, 'La tarjeta se archivó al limpiar el tablero.');
    }
  } else {
    const cards = await prisma.crmCard.findMany({ where: { boardId: board.id, archivedAt: null, ...(target.stage ? { stageId: target.stage.id } : {}), ...(target.limit ? { stageEnteredAt: { lt: target.limit } } : {}) }, select: { id: true } });
    const ids = cards.map((c) => c.id);
    if (ids.length) {
      count = (await prisma.crmCard.updateMany({ where: { id: { in: ids }, archivedAt: null }, data: { archivedAt: now, archivedByUserId: actorUserId } })).count;
      cancelled = await notifications.cancelPending({ organizationId, cardId: { in: ids } }, 'La tarjeta se archivó al limpiar el tablero.');
    }
  }
  return { board, count, cancelled, scope: options.scope, stage: target.stage ? target.stage.name : null };
}

async function listArchived(organizationId, boardId) {
  const board = await loadBoard(organizationId, boardId);
  if (board.kind !== 'funnel') return { kind: 'custom', cards: await listCards(organizationId, boardId, { archived: true }) };
  const { CONVERSATION_INCLUDE, sanitizeConversation } = require('./conversations');
  const rows = await prisma.conversation.findMany({ where: { organizationId, crmArchivedAt: { not: null } }, include: CONVERSATION_INCLUDE, orderBy: { crmArchivedAt: 'desc' }, take: 500 });
  return { kind: 'funnel', conversations: rows.map((c) => ({ ...sanitizeConversation(c), stageKey: deriveFunnelStage(c) })) };
}

// Restaura tarjetas archivadas (ids puntuales o todas). Vuelven a su etapa SIN avisarle a nadie.
async function restore(organizationId, boardId, { ids = null, all = false }) {
  const board = await loadBoard(organizationId, boardId);
  const list = Array.isArray(ids) ? ids.map(String).slice(0, 2000) : [];
  if (!all && !list.length) throw new HttpError(400, 'Elegí qué tarjetas restaurar.');
  if (board.kind === 'funnel') {
    const where = { organizationId, crmArchivedAt: { not: null }, ...(all ? {} : { id: { in: list } }) };
    const rows = await prisma.conversation.findMany({ where, select: { id: true } });
    if (rows.length) await prisma.$executeRaw`UPDATE "Conversation" SET "crmArchivedAt" = NULL WHERE "organizationId" = ${organizationId} AND "id" = ANY(${rows.map((r) => r.id)})`;
    return { board, count: rows.length };
  }
  const result = await prisma.crmCard.updateMany({ where: { boardId: board.id, archivedAt: { not: null }, ...(all ? {} : { id: { in: list } }) }, data: { archivedAt: null, archivedByUserId: null } });
  return { board, count: result.count };
}

// ---------------------------------------------------------------- Embudo: aviso al cambiar de etapa
// Se llama DESPUÉS de guardar el cambio de una conversación hecho desde el tablero (moveId lo manda el tablero).
async function notifyFunnelMove({ organizationId, before, after, actor, moveId }) {
  if (!moveId) return null;
  // before = null: la conversación se acaba de crear en esa etapa (contacto enviado al CRM por primera vez).
  // Volver a mostrar en el tablero una conversación archivada SIN cambiarla de etapa equivale a restaurarla: no avisa.
  const fromKey = before ? deriveFunnelStage(before) : null;
  const toKey = deriveFunnelStage(after);
  if (fromKey === toKey) return null;
  const board = await ensureFunnelBoard(organizationId);
  const fromStage = board.stages.find((s) => s.systemKey === fromKey) || null;
  const toStage = board.stages.find((s) => s.systemKey === toKey);
  if (!toStage) return null;
  const contact = after.contact || await prisma.contact.findUnique({ where: { id: after.contactId } });
  // El pedido más reciente de esta conversación, si tiene: habilita {numero_pedido} también en el embudo.
  const order = await prisma.order.findFirst({ where: { organizationId, conversationId: after.id }, orderBy: { createdAt: 'desc' } });
  const row = await notifications.enqueueForMove({ organizationId, board, fromStage, toStage, conversation: after, contact, order, actor, moveKey: `conv:${after.id}:${String(moveId).slice(0, 80)}` });
  return row ? notifications.present(row) : null;
}

module.exports = {
  FUNNEL_STAGES, deriveFunnelStage, ensureFunnelBoard, listBoards, loadBoard, createBoard, updateBoard, deleteBoard,
  addStage, updateStage, reorderStages, deleteStage, listCards, createCard, updateCard, moveCard, bulkMove,
  archiveCount, archive, listArchived, restore, notifyFunnelMove, presentCard, place, placements,
  FUNNEL_PAGE, funnelWhere, funnelCounts, funnelPage
};
