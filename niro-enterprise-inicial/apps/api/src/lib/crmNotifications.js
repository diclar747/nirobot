// Avisos automáticos del CRM: cuando una tarjeta INGRESA a una etapa, se le manda al contacto el mensaje que el
// negocio escribió para esa etapa. Cada movimiento que debe avisar deja UN registro (CrmStageNotification), que es
// a la vez la cola de envío y el historial:
//   pending   → en cola (o esperando que WhatsApp vuelva a conectarse)
//   sent      → WhatsApp lo aceptó ("entregado" se lee después del propio mensaje, no se da por hecho)
//   failed    → no se pudo enviar; queda el motivo y se puede reintentar SOBRE EL MISMO registro
//   skipped   → se decidió no enviarlo (ya se le había avisado, o la tarjeta ya pasó a otra etapa)
//   cancelled → se apagaron los avisos o se archivó la tarjeta antes de enviarlo
// Hacen falta los tres interruptores: el general (Configuración), el del tablero y el de la etapa de destino.
const { prisma } = require('./prisma');
const { HttpError } = require('./errors');

const VARIABLES = [
  { key: 'nombre_cliente', label: 'Nombre del cliente', needs: 'contact' },
  { key: 'nombre_tablero', label: 'Nombre del tablero', needs: null },
  { key: 'etapa_anterior', label: 'Etapa anterior', needs: null },
  { key: 'etapa_actual', label: 'Etapa actual', needs: null },
  { key: 'numero_pedido', label: 'Número de pedido', needs: 'order' },
  { key: 'nombre_negocio', label: 'Nombre del negocio', needs: null }
];
const VARIABLE_KEYS = VARIABLES.map((v) => v.key);
const MISSING_LABEL = {
  nombre_cliente: 'el contacto no tiene nombre cargado',
  numero_pedido: 'la tarjeta no tiene un pedido asociado',
  etapa_anterior: 'no hay etapa anterior',
  nombre_negocio: 'falta el nombre del negocio',
  nombre_tablero: 'falta el nombre del tablero',
  etapa_actual: 'falta el nombre de la etapa'
};
// WhatsApp desconectado: se espera a que vuelva; pasado este tiempo el aviso ya no tiene sentido.
const WAIT_FOR_WHATSAPP_MS = 6 * 3600 * 1000;
const MAX_LENGTH = 1500;

const orderNumber = (order) => (order ? String(order.id).slice(-6).toUpperCase() : '');
const digits = (value) => String(value || '').replace(/\D/g, '');

// Reemplaza {variable} por su valor. Devuelve también las variables usadas que no tienen dato y las desconocidas:
// con alguna de las dos el mensaje NO se envía (nunca sale un texto incompleto como "Hola, {nombre_cliente}").
function render(template, values) {
  const missing = new Set();
  const unknown = new Set();
  const text = String(template || '').replace(/\{\s*([a-zA-Z_áéíóúñ]+)\s*\}/g, (whole, raw) => {
    const key = raw.toLowerCase();
    if (!VARIABLE_KEYS.includes(key)) { unknown.add(raw); return whole; }
    const value = values[key];
    if (value === null || value === undefined || String(value).trim() === '') { missing.add(key); return whole; }
    return String(value).trim();
  }).trim();
  return { text, missing: [...missing], unknown: [...unknown] };
}

function valuesFor({ contact, order, boardName, fromStageName, toStageName, businessName }) {
  return {
    nombre_cliente: contact && contact.name ? String(contact.name).trim() : '',
    nombre_tablero: boardName || '',
    etapa_anterior: fromStageName || '',
    etapa_actual: toStageName || '',
    numero_pedido: orderNumber(order),
    nombre_negocio: businessName || ''
  };
}

// Qué le falta a un mensaje para poder enviarse (texto listo para mostrar), o null si está completo.
function problemOf({ text, missing, unknown }, template) {
  if (!String(template || '').trim()) return 'La etapa no tiene un mensaje escrito.';
  if (unknown.length) return `El mensaje usa variables que no existen: ${unknown.map((u) => `{${u}}`).join(', ')}.`;
  if (missing.length) return `Falta un dato para completar el mensaje: ${missing.map((m) => MISSING_LABEL[m] || m).join('; ')}.`;
  if (!text) return 'El mensaje quedó vacío.';
  if (text.length > MAX_LENGTH) return `El mensaje supera los ${MAX_LENGTH} caracteres.`;
  return null;
}

// Vista previa con datos de ejemplo (para el editor de la etapa).
function preview({ template, boardName, stageName, businessName }) {
  const values = { nombre_cliente: 'María González', nombre_tablero: boardName || 'Pedidos', etapa_anterior: 'Recibido', etapa_actual: stageName || 'En cocina', numero_pedido: 'A1B2C3', nombre_negocio: businessName || 'Tu negocio' };
  const result = render(template, values);
  return { text: result.text, unknown: result.unknown, problem: problemOf({ ...result, missing: [] }, template), usesOrder: /\{\s*numero_pedido\s*\}/i.test(String(template || '')) };
}

async function globalEnabled(organizationId) {
  const settings = await prisma.organizationSettings.findUnique({ where: { organizationId }, select: { crmNotificationsEnabled: true } });
  return Boolean(settings && settings.crmNotificationsEnabled);
}

function emit(row) {
  try {
    require('./realtime').emitToOrg(row.organizationId, 'crm:notification', { id: row.id, cardId: row.cardId, conversationId: row.conversationId, boardId: row.boardId, status: row.status });
  } catch { /* sin socket no pasa nada */ }
}

/**
 * Registra el aviso de un movimiento YA GUARDADO. Devuelve el registro, o null si esa etapa no avisa.
 * moveKey identifica el movimiento: si el mismo pedido llega dos veces (reintento por mala conexión) no se duplica.
 */
async function enqueueForMove({ organizationId, board, fromStage, toStage, card = null, conversation = null, contact, order = null, actor = null, moveKey }) {
  if (!toStage || (fromStage && fromStage.id === toStage.id)) return null;
  if (!board.notifyEnabled || !toStage.notifyEnabled || !(await globalEnabled(organizationId))) return null;
  const key = String(moveKey || '').slice(0, 120);
  if (!key) return null;
  const existing = await prisma.crmStageNotification.findUnique({ where: { organizationId_moveKey: { organizationId, moveKey: key } } });
  if (existing) return existing;

  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
  const target = card ? { cardId: card.id } : { conversationId: conversation.id };
  const base = {
    organizationId, boardId: board.id, stageId: toStage.id, ...target, contactId: contact ? contact.id : null,
    conversationId: conversation ? conversation.id : card ? card.conversationId || null : null,
    boardName: board.name, fromStageName: fromStage ? fromStage.name : null, toStageName: toStage.name, moveKey: key,
    movedByUserId: actor ? actor.id : null, movedByName: actor ? actor.name || null : null
  };
  const rendered = render(toStage.messageTemplate, valuesFor({ contact, order, boardName: board.name, fromStageName: fromStage ? fromStage.name : '', toStageName: toStage.name, businessName: org ? org.name : '' }));
  let data = { ...base, message: rendered.text, status: 'pending', phone: contact ? digits(contact.phone) || null : null };

  // "Avisar solo la primera vez que ingrese a esta etapa".
  if (toStage.notifyOnce) {
    const before = await prisma.crmStageNotification.findFirst({ where: { organizationId, stageId: toStage.id, ...target, status: { in: ['sent', 'pending'] } } });
    if (before) data = { ...data, status: 'skipped', reason: 'Ya se le avisó la primera vez que entró a esta etapa.' };
  }
  if (data.status === 'pending') {
    const problem = problemOf(rendered, toStage.messageTemplate);
    if (!contact) data = { ...data, status: 'failed', reason: 'La tarjeta no tiene un contacto asociado.' };
    else if (!/^\d{8,15}$/.test(digits(contact.phone))) data = { ...data, status: 'failed', reason: 'El contacto no tiene un teléfono válido.' };
    else if (problem) data = { ...data, status: 'failed', reason: problem };
  }
  let row;
  try {
    row = await prisma.crmStageNotification.create({ data });
  } catch (err) {
    if (err.code !== 'P2002') throw err;
    return prisma.crmStageNotification.findUnique({ where: { organizationId_moveKey: { organizationId, moveKey: key } } });
  }
  emit(row);
  if (row.status === 'pending') kick(organizationId);
  else if (row.status === 'failed') await noteFailure(row, row.conversationId);
  return row;
}

// En qué etapa está AHORA la tarjeta (o la conversación del embudo) de un aviso.
async function currentPlace(row) {
  if (row.cardId) {
    const card = await prisma.crmCard.findUnique({ where: { id: row.cardId }, select: { stageId: true, archivedAt: true, stage: { select: { name: true } } } });
    return card ? { stageId: card.stageId, stageName: card.stage.name, archived: Boolean(card.archivedAt) } : null;
  }
  const boards = require('./crmBoards');
  const conversation = await prisma.conversation.findUnique({ where: { id: row.conversationId }, select: { status: true, tags: true, crmArchivedAt: true } });
  if (!conversation) return null;
  const stages = await prisma.crmBoardStage.findMany({ where: { boardId: row.boardId } });
  const stage = stages.find((s) => s.systemKey === boards.deriveFunnelStage(conversation));
  return stage ? { stageId: stage.id, stageName: stage.name, archived: Boolean(conversation.crmArchivedAt) } : null;
}

async function finish(row, data) {
  const updated = await prisma.crmStageNotification.update({ where: { id: row.id }, data });
  emit(updated);
  return updated;
}

// Deja en la conversación del contacto una nota interna cuando un aviso no salió (el enviado ya es el propio mensaje).
async function noteFailure(row, conversationId) {
  if (!conversationId) return;
  try {
    const { MESSAGE_INCLUDE, broadcastMessage } = require('./conversations');
    const message = await prisma.message.create({
      data: { conversationId, senderUserId: null, senderKind: 'crm', direction: 'NOTE', content: `Aviso del CRM no enviado (etapa «${row.toStageName}» de ${row.boardName}): ${row.reason}` },
      include: MESSAGE_INCLUDE
    });
    broadcastMessage(row.organizationId, conversationId, message);
  } catch { /* la nota es informativa */ }
}

// Envía un aviso pendiente. Devuelve 'wait' si WhatsApp está desconectado (el resto de la cola espera también).
async function deliver(row) {
  const whatsapp = require('./whatsapp');
  const [board, stage, place] = await Promise.all([
    prisma.crmBoard.findUnique({ where: { id: row.boardId }, select: { notifyEnabled: true } }),
    prisma.crmBoardStage.findUnique({ where: { id: row.stageId }, select: { notifyEnabled: true } }),
    currentPlace(row)
  ]);
  if (!board || !stage || !board.notifyEnabled || !stage.notifyEnabled || !(await globalEnabled(row.organizationId))) {
    return finish(row, { status: 'cancelled', reason: 'Se desactivaron las notificaciones antes de enviarlo.' });
  }
  if (!place || place.archived) return finish(row, { status: 'cancelled', reason: 'La tarjeta se archivó antes de enviarlo.' });
  // La tarjeta ya avanzó: avisar ahora de una etapa vieja sería informar algo que dejó de ser cierto.
  if (place.stageId !== row.stageId) return finish(row, { status: 'skipped', reason: `Desactualizado: la tarjeta ya pasó a «${place.stageName}».` });

  const status = whatsapp.getStatus(row.organizationId);
  if (!status || status.status !== 'connected') {
    if (Date.now() - new Date(row.createdAt).getTime() > WAIT_FOR_WHATSAPP_MS) {
      const failed = await finish(row, { status: 'failed', reason: 'WhatsApp estuvo desconectado y el aviso quedó viejo. Podés reintentarlo.' });
      await noteFailure(failed, failed.conversationId);
      return failed;
    }
    if (row.reason !== 'WhatsApp está desconectado: se envía al reconectar.') await finish(row, { reason: 'WhatsApp está desconectado: se envía al reconectar.' });
    return 'wait';
  }

  const { MESSAGE_INCLUDE, CONVERSATION_INCLUDE, sanitizeConversation, broadcastMessage } = require('./conversations');
  const { emitToOrg } = require('./realtime');
  // Un solo chat por contacto: el aviso queda en su conversación de WhatsApp (se crea si todavía no tiene).
  let conversation = row.conversationId
    ? await prisma.conversation.findFirst({ where: { id: row.conversationId, organizationId: row.organizationId } })
    : null;
  if (!conversation || conversation.channel !== 'whatsapp') {
    conversation = await prisma.conversation.findFirst({ where: { organizationId: row.organizationId, contactId: row.contactId, channel: 'whatsapp' }, orderBy: { updatedAt: 'desc' } });
    if (!conversation) {
      conversation = await prisma.conversation.create({ data: { organizationId: row.organizationId, contactId: row.contactId, channel: 'whatsapp' }, include: CONVERSATION_INCLUDE });
      emitToOrg(row.organizationId, 'conversation:new', { conversation: sanitizeConversation(conversation) });
    }
  }
  await prisma.crmStageNotification.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
  const message = await prisma.message.create({
    data: { conversationId: conversation.id, senderUserId: null, senderKind: 'crm', direction: 'OUTBOUND', content: row.message, deliveryStatus: 'pending' },
    include: MESSAGE_INCLUDE
  });
  try {
    const waMessageId = await whatsapp.sendText(row.organizationId, row.phone, row.message);
    const sent = await prisma.message.update({ where: { id: message.id }, data: { waMessageId, deliveryStatus: 'sent' }, include: MESSAGE_INCLUDE });
    broadcastMessage(row.organizationId, conversation.id, sent);
    return finish(row, { status: 'sent', reason: null, sentAt: new Date(), messageId: sent.id, conversationId: row.conversationId || conversation.id, account: status.phone ? `+${digits(status.phone)}` : null });
  } catch (err) {
    const failedMessage = await prisma.message.update({ where: { id: message.id }, data: { deliveryStatus: 'failed' }, include: MESSAGE_INCLUDE }).catch(() => null);
    if (failedMessage) broadcastMessage(row.organizationId, conversation.id, failedMessage);
    return finish(row, { status: 'failed', reason: `WhatsApp no pudo enviarlo: ${String(err.message || err).split('\n')[0].slice(0, 200)}`, messageId: message.id, conversationId: row.conversationId || conversation.id });
  }
}

// Cola: una empresa a la vez y en el orden en que se movieron las tarjetas.
const running = new Map();
async function drain(organizationId) {
  for (;;) {
    const row = await prisma.crmStageNotification.findFirst({ where: { organizationId, status: 'pending' }, orderBy: { createdAt: 'asc' } });
    if (!row) return;
    const outcome = await deliver(row).catch(async (err) => finish(row, { status: 'failed', reason: `No se pudo enviar: ${String(err.message || err).split('\n')[0].slice(0, 200)}` }));
    if (outcome === 'wait') return;
  }
}
function process(organizationId) {
  if (!running.has(organizationId)) {
    running.set(organizationId, drain(organizationId).catch((err) => console.error('[crm] cola de avisos', err.message)).finally(() => running.delete(organizationId)));
  }
  return running.get(organizationId);
}
// Dispara la cola sin esperar (el movimiento de la tarjeta ya respondió).
function kick(organizationId) { setImmediate(() => { process(organizationId); }); }

// Avisos que quedaron esperando (WhatsApp desconectado, reinicio del servicio): se reintentan cada minuto.
let sweepTimer = null;
function start() {
  if (sweepTimer) return;
  sweepTimer = setInterval(async () => {
    try {
      const orgs = await prisma.crmStageNotification.findMany({ where: { status: 'pending' }, distinct: ['organizationId'], select: { organizationId: true }, take: 200 });
      for (const { organizationId } of orgs) process(organizationId);
    } catch (err) { console.error('[crm] barrido de avisos', err.message); }
  }, 60 * 1000);
  sweepTimer.unref?.();
}

// Cancela los avisos todavía sin enviar (se apagaron las notificaciones, o se archivaron las tarjetas).
async function cancelPending(where, reason) {
  const rows = await prisma.crmStageNotification.findMany({ where: { ...where, status: 'pending' }, select: { id: true } });
  if (!rows.length) return 0;
  await prisma.crmStageNotification.updateMany({ where: { id: { in: rows.map((r) => r.id) }, status: 'pending' }, data: { status: 'cancelled', reason } });
  return rows.length;
}

// Reintento manual de un aviso fallido: MISMO registro, mensaje vuelto a preparar con los datos de ahora.
async function retry(organizationId, id) {
  const row = await prisma.crmStageNotification.findFirst({ where: { id, organizationId } });
  if (!row) throw new HttpError(404, 'Aviso no encontrado');
  if (row.status !== 'failed') throw new HttpError(409, 'Solo se reintenta un aviso que falló.');
  const [board, stage, place] = await Promise.all([
    prisma.crmBoard.findUnique({ where: { id: row.boardId } }),
    prisma.crmBoardStage.findUnique({ where: { id: row.stageId } }),
    currentPlace(row)
  ]);
  if (!board || !stage) throw new HttpError(409, 'La etapa de este aviso ya no existe.');
  if (!board.notifyEnabled || !stage.notifyEnabled || !(await globalEnabled(organizationId))) throw new HttpError(409, 'Las notificaciones de esta etapa están desactivadas.');
  if (!place || place.archived) throw new HttpError(409, 'La tarjeta está archivada.');
  if (place.stageId !== row.stageId) throw new HttpError(409, `La tarjeta ya pasó a «${place.stageName}»: este aviso quedó desactualizado.`);
  const card = row.cardId ? await prisma.crmCard.findUnique({ where: { id: row.cardId }, include: { contact: true, order: true } }) : null;
  const contact = card ? card.contact : row.contactId ? await prisma.contact.findUnique({ where: { id: row.contactId } }) : null;
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
  const rendered = render(stage.messageTemplate, valuesFor({ contact, order: card ? card.order : null, boardName: board.name, fromStageName: row.fromStageName || '', toStageName: stage.name, businessName: org ? org.name : '' }));
  const problem = !contact ? 'La tarjeta no tiene un contacto asociado.'
    : !/^\d{8,15}$/.test(digits(contact.phone)) ? 'El contacto no tiene un teléfono válido.'
      : problemOf(rendered, stage.messageTemplate);
  if (problem) {
    await finish(row, { reason: problem, message: rendered.text });
    throw new HttpError(409, problem);
  }
  const updated = await prisma.crmStageNotification.updateMany({ where: { id: row.id, status: 'failed' }, data: { status: 'pending', reason: null, message: rendered.text, phone: digits(contact.phone) } });
  if (updated.count !== 1) throw new HttpError(409, 'Ese aviso ya se está procesando.');
  await process(organizationId);
  return present(await prisma.crmStageNotification.findUnique({ where: { id: row.id } }));
}

const STATUS_LABEL = { pending: 'Pendiente', sent: 'Enviado', delivered: 'Entregado', failed: 'Fallido', skipped: 'Omitido', cancelled: 'Cancelado' };

// "Entregado" solo cuando WhatsApp lo confirmó en el propio mensaje; hasta entonces es "Enviado".
async function present(row, messages = null) {
  let delivery = null;
  if (row.messageId) {
    const message = messages ? messages.get(row.messageId) : await prisma.message.findUnique({ where: { id: row.messageId }, select: { deliveryStatus: true } });
    delivery = message ? message.deliveryStatus : null;
  }
  const status = row.status === 'sent' && ['delivered', 'read'].includes(delivery) ? 'delivered' : row.status;
  return {
    id: row.id, boardId: row.boardId, stageId: row.stageId, cardId: row.cardId, conversationId: row.conversationId, contactId: row.contactId,
    boardName: row.boardName, fromStageName: row.fromStageName, toStageName: row.toStageName,
    movedBy: row.movedByName, movedByUserId: row.movedByUserId, message: row.message, account: row.account, phone: row.phone,
    // "No enviado": nunca llegó a intentarse (faltaba un dato o el teléfono). "Fallido": se intentó y WhatsApp no lo aceptó.
    status, statusLabel: status === 'failed' && !row.attempts ? 'No enviado' : STATUS_LABEL[status] || status, read: delivery === 'read', reason: row.reason, attempts: row.attempts,
    canRetry: row.status === 'failed', createdAt: row.createdAt, sentAt: row.sentAt
  };
}

async function list(organizationId, { cardId, conversationId, boardId, status, take = 50 } = {}) {
  const where = { organizationId };
  if (cardId) where.cardId = cardId;
  if (conversationId && !cardId) where.conversationId = conversationId;
  if (boardId) where.boardId = boardId;
  if (['pending', 'sent', 'failed', 'skipped', 'cancelled'].includes(status)) where.status = status;
  const rows = await prisma.crmStageNotification.findMany({ where, orderBy: { createdAt: 'desc' }, take: Math.min(200, Math.max(1, Number(take) || 50)) });
  const ids = rows.map((r) => r.messageId).filter(Boolean);
  const messages = new Map((ids.length ? await prisma.message.findMany({ where: { id: { in: ids } }, select: { id: true, deliveryStatus: true } }) : []).map((m) => [m.id, m]));
  return Promise.all(rows.map((row) => present(row, messages)));
}

// Tarjetas (o conversaciones del embudo) cuyo ÚLTIMO aviso quedó sin salir: el tablero las marca para que se
// vean sin abrir cada una. Solo estado y motivo; el texto del mensaje queda en el historial de la tarjeta.
async function flags(organizationId, boardId) {
  const rows = await prisma.crmStageNotification.findMany({
    where: { organizationId, boardId, createdAt: { gte: new Date(Date.now() - 14 * 24 * 3600 * 1000) } },
    orderBy: { createdAt: 'desc' }, take: 2000,
    select: { id: true, cardId: true, conversationId: true, stageId: true, status: true, reason: true }
  });
  const seen = new Set();
  const out = [];
  for (const row of rows) {
    const key = row.cardId || `c:${row.conversationId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.status === 'failed' || row.status === 'pending') out.push(row);
  }
  return out;
}

module.exports = { VARIABLES, MAX_LENGTH, render, preview, problemOf, valuesFor, orderNumber, globalEnabled, enqueueForMove, process, start, cancelPending, retry, list, flags, present };
