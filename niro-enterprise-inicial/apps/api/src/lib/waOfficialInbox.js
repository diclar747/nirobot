// Chat por el número de WhatsApp Oficial (Meta Cloud API): los mensajes que llegan por el webhook entran a la bandeja
// como cualquier chat, el flujo del bot los atiende (si está encendido para este número) y los agentes responden
// desde la bandeja. Las respuestas a un cliente que escribió en las últimas 24 h son texto libre (sin plantilla).
const { prisma } = require('./prisma');
const { emitToOrg } = require('./realtime');
const { saveFile } = require('./storage');
const { CONVERSATION_INCLUDE, MESSAGE_INCLUDE, sanitizeConversation, sanitizeMessage, broadcastMessage } = require('./conversations');
const { HttpError } = require('./errors');

const CHANNEL = 'whatsapp_official';
// Identificador del número de Meta en la configuración del bot (lineModes / enabledLineIds), al lado de las líneas QR.
const META_LINE_ID = 'meta';
const MAX_MEDIA_BYTES = 16 * 1024 * 1024;

const wa = () => require('./waOfficial');

const EXT = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'video/mp4': '.mp4', 'video/3gpp': '.3gp',
  'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'audio/mp4': '.m4a', 'audio/aac': '.aac', 'audio/amr': '.amr',
  'application/pdf': '.pdf', 'text/plain': '.txt',
};
const extFor = (mime, fileName) => EXT[String(mime || '').split(';')[0].trim()] || (/\.[a-z0-9]{1,5}$/i.exec(fileName || '')?.[0] || '.bin');

// Qué trae el mensaje de Meta: texto visible y, si hay archivo, su id para descargarlo.
function parseIncoming(incoming) {
  const type = incoming.type;
  if (type === 'text') return { text: incoming.text?.body || '', kind: 'text' };
  if (type === 'button') return { text: incoming.button?.text || incoming.button?.payload || '', kind: 'text' };
  if (type === 'interactive') {
    const r = incoming.interactive?.button_reply || incoming.interactive?.list_reply || {};
    return { text: r.title || r.id || '', kind: 'text' };
  }
  if (['image', 'video', 'audio', 'document', 'sticker'].includes(type)) {
    const m = incoming[type] || {};
    const kind = type === 'sticker' ? 'image' : type;
    const label = { image: '📷 Foto', video: '🎬 Video', audio: '🎤 Audio', document: '📄 Documento' }[kind];
    return { text: m.caption || '', kind, label, mediaId: m.id, mimeType: m.mime_type, fileName: m.filename || `${kind}${extFor(m.mime_type)}`, voice: type === 'audio' && m.voice === true };
  }
  if (type === 'location') {
    const l = incoming.location || {};
    return { text: `📍 Ubicación${l.name ? `: ${l.name}` : ''}${l.address ? ` — ${l.address}` : ''}\nhttps://maps.google.com/?q=${l.latitude},${l.longitude}`, kind: 'text' };
  }
  if (type === 'contacts') {
    const c = incoming.contacts?.[0] || {};
    return { text: `👤 Contacto: ${c.name?.formatted_name || ''} ${(c.phones || []).map((p) => p.phone).join(', ')}`.trim(), kind: 'text' };
  }
  return null; // reacciones, avisos del sistema y tipos no soportados no crean mensajes
}

async function downloadMedia(account, mediaId) {
  const info = await wa().graph('GET', `/${mediaId}`, { token: account.accessToken });
  if (!info?.url) return null;
  if (info.file_size && info.file_size > MAX_MEDIA_BYTES) return null;
  const res = await fetch(info.url, { headers: { Authorization: `Bearer ${account.accessToken}` }, signal: AbortSignal.timeout(60000) });
  if (!res.ok) return null;
  const buffer = Buffer.from(await res.arrayBuffer());
  return buffer.length > MAX_MEDIA_BYTES ? null : { buffer, mimeType: info.mime_type };
}

async function findOrOpenConversation(organizationId, contactId) {
  let conversation = await prisma.conversation.findFirst({
    where: { organizationId, contactId, channel: CHANNEL }, orderBy: { updatedAt: 'desc' }, include: CONVERSATION_INCLUDE,
  });
  const isNew = !conversation;
  if (!conversation) {
    conversation = await prisma.conversation.create({ data: { organizationId, contactId, channel: CHANNEL }, include: CONVERSATION_INCLUDE });
  } else if (conversation.status === 'CLOSED') {
    // Igual que en WhatsApp por QR: se reabre y, si nadie lo tiene asignado, el bot puede volver a atender.
    const current = Array.isArray(conversation.tags) ? conversation.tags : [];
    const tags = current.filter((tag) => tag !== 'Cerradas' && (conversation.assignedToId || tag !== require('./botFlow').HANDOFF_TAG));
    conversation = await prisma.conversation.update({ where: { id: conversation.id }, data: { status: 'OPEN', tags }, include: CONVERSATION_INCLUDE });
  }
  if (conversation.crmArchivedAt) {
    conversation = await prisma.conversation.update({ where: { id: conversation.id }, data: { crmArchivedAt: null }, include: CONVERSATION_INCLUDE });
  }
  return { conversation, isNew };
}

// Un mensaje que un cliente le mandó al número de Meta.
async function handleInbound(account, value, incoming) {
  const organizationId = account.organizationId;
  const phone = String(incoming.from || '').replace(/\D/g, '');
  if (!phone || !incoming.id) return null;
  const parsed = parseIncoming(incoming);
  if (!parsed) return null;

  // Meta reintenta el webhook si no contestamos a tiempo: nunca se guarda dos veces el mismo mensaje.
  const already = await prisma.message.findFirst({ where: { waMessageId: incoming.id, conversation: { organizationId } }, select: { id: true } });
  if (already) return null;

  const profileName = (value.contacts || []).find((c) => String(c.wa_id) === phone)?.profile?.name || null;
  let contact = await prisma.contact.findFirst({ where: { organizationId, phone } });
  if (!contact) contact = await prisma.contact.create({ data: { organizationId, phone, name: profileName } });
  else if (!contact.name && profileName) contact = await prisma.contact.update({ where: { id: contact.id }, data: { name: profileName } });

  const { conversation, isNew } = await findOrOpenConversation(organizationId, contact.id);

  let attachment = null;
  let mediaFailed = false;
  if (parsed.mediaId) {
    const media = await downloadMedia(account, parsed.mediaId).catch((err) => { console.warn('[wa-oficial] no se pudo bajar el archivo:', err.message); return null; });
    if (media) {
      const mimeType = media.mimeType || parsed.mimeType || 'application/octet-stream';
      const storageKey = await saveFile(organizationId, media.buffer, extFor(mimeType, parsed.fileName));
      attachment = { create: { organizationId, fileName: String(parsed.fileName).slice(0, 180), mimeType, size: media.buffer.length, storageKey } };
    } else mediaFailed = true;
  }
  const content = parsed.text || (parsed.label ? `${parsed.label}${mediaFailed ? ' (no se pudo descargar)' : ''}` : '');
  const contentType = parsed.kind === 'text' ? 'text' : (attachment ? (parsed.voice ? 'voice' : parsed.kind) : `${parsed.kind}-failed`);

  let message;
  try {
    message = await prisma.message.create({
      data: { conversationId: conversation.id, senderUserId: null, direction: 'INBOUND', content: content.slice(0, 4000), contentType, waMessageId: incoming.id, ...(attachment ? { attachment } : {}) },
      include: MESSAGE_INCLUDE,
    });
  } catch (error) {
    console.error('[wa-oficial] no se pudo guardar el mensaje entrante:', error.message);
    return null;
  }
  const updated = await prisma.conversation.update({ where: { id: conversation.id }, data: { updatedAt: new Date() }, include: CONVERSATION_INCLUDE });
  broadcastMessage(organizationId, conversation.id, message);
  emitToOrg(organizationId, isNew ? 'conversation:new' : 'conversation:updated', { conversation: sanitizeConversation(updated) });

  if (await require('./billing').isBlocked(organizationId).catch(() => false)) return { conversation: updated, message };
  require('./push').notifyNewInboundMessage({ organizationId, conversation: updated, contactLabel: contact.name || contact.phone || 'Cliente', preview: content, channel: CHANNEL });

  const settings = await prisma.organizationSettings.findUnique({ where: { organizationId }, include: { organization: { select: { name: true } } } });
  await require('./botRunner').handleBotTurn({
    organizationId, conversation: updated, contact, content: parsed.text || '', isNewConversation: isNew, settings,
    organizationName: settings?.organization?.name || null,
    deliver: (text) => sendText(organizationId, phone, text),
  });
  return { conversation: updated, message };
}

async function sendingAccount(organizationId) {
  const account = await wa().getAccount(organizationId);
  if (!account?.accessToken || account.status !== 'connected') throw new HttpError(409, 'El número de WhatsApp Oficial no está conectado.');
  if (wa().needsRegistration(account)) throw new HttpError(409, wa().NOT_REGISTERED_MSG);
  return account;
}

// Texto libre (dentro de las 24 h desde el último mensaje del cliente). Devuelve el id del mensaje en Meta.
async function sendText(organizationId, to, text) {
  const account = await sendingAccount(organizationId);
  const res = await wa().graph('POST', `/${account.phoneNumberId}/messages`, { token: account.accessToken, body: {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: String(to).replace(/\D/g, ''), type: 'text', text: { body: String(text).slice(0, 4096), preview_url: true },
  } });
  return res?.messages?.[0]?.id || null;
}

const MEDIA_TYPE = (mime) => (/^image\/(jpeg|png)$/.test(mime) ? 'image' : /^video\/(mp4|3gpp)$/.test(mime) ? 'video' : /^audio\//.test(mime) ? 'audio' : 'document');

async function sendMedia(organizationId, to, { buffer, mimetype, fileName, caption }) {
  const account = await sendingAccount(organizationId);
  const mime = String(mimetype || 'application/octet-stream').split(';')[0];
  const form = new FormData();
  form.set('messaging_product', 'whatsapp'); form.set('type', mime);
  form.set('file', new Blob([buffer], { type: mime }), fileName || 'archivo');
  const up = await fetch(`${wa().GRAPH_BASE}/${account.phoneNumberId}/media`, { method: 'POST', headers: { Authorization: `Bearer ${account.accessToken}` }, body: form, signal: AbortSignal.timeout(60000) });
  const upData = await up.json().catch(() => ({}));
  if (!up.ok || !upData.id) throw new HttpError(400, upData.error?.message || 'Meta no aceptó el archivo.');
  const type = MEDIA_TYPE(mime);
  const media = { id: upData.id, ...(caption && type !== 'audio' ? { caption: String(caption).slice(0, 1024) } : {}), ...(type === 'document' ? { filename: fileName || 'archivo' } : {}) };
  const res = await wa().graph('POST', `/${account.phoneNumberId}/messages`, { token: account.accessToken, body: { messaging_product: 'whatsapp', to: String(to).replace(/\D/g, ''), type, [type]: media } });
  return res?.messages?.[0]?.id || null;
}

// Estados (enviado / entregado / leído / fallido) de los mensajes de la bandeja que salieron por Meta.
const RANK = { pending: 0, sent: 1, delivered: 2, read: 3 };
async function applyStatus(st) {
  const next = { sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed' }[st.status];
  if (!next || !st.id) return false;
  const msg = await prisma.message.findFirst({ where: { waMessageId: String(st.id) }, include: { conversation: { select: { organizationId: true, channel: true } } } });
  if (!msg || msg.conversation?.channel !== CHANNEL) return false;
  if (next !== 'failed' && (RANK[next] || 0) <= (RANK[msg.deliveryStatus] || 0)) return true;
  if (next === 'failed' && ['delivered', 'read'].includes(msg.deliveryStatus)) return true;
  const updated = await prisma.message.update({ where: { id: msg.id }, data: { deliveryStatus: next }, include: MESSAGE_INCLUDE });
  if (next === 'failed') console.warn('[wa-oficial] Meta no entregó un mensaje de la bandeja:', st.errors?.[0]?.title || st.errors?.[0]?.message || '');
  emitToOrg(msg.conversation.organizationId, 'message:updated', { conversationId: msg.conversationId, message: sanitizeMessage(updated) });
  return true;
}

// El número de Meta como "línea" para la bandeja y la configuración del bot.
async function metaLine(organizationId) {
  const account = await wa().getAccount(organizationId);
  if (!account || account.status === 'disconnected') return null;
  return {
    id: META_LINE_ID, name: 'WhatsApp Oficial', phone: (account.displayPhone || '').replace(/\D/g, '') || null,
    status: account.status === 'connected' && !wa().needsRegistration(account) ? 'connected' : 'pending', verifiedName: account.verifiedName || null,
  };
}

module.exports = { CHANNEL, META_LINE_ID, handleInbound, sendText, sendMedia, applyStatus, metaLine, parseIncoming };
