// Chat interno entre usuarios de la misma empresa (pestaña "Internas" del Inbox): un hilo por pareja de usuarios.
// Texto, fotos, videos, audios, documentos, notas de voz, reacciones y transferencias (a un compañero o a un área),
// en tiempo real por socket a la sala de cada usuario. El Historial muestra todo a la administración.
const express = require('express');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { requireAuth, requireCsrf, requireOrgContext } = require('../middleware/auth');
const { upload } = require('../middleware/upload');
const { requirePermission } = require('../lib/permissions');
const { HttpError } = require('../lib/errors');
const { audit } = require('../lib/audit');
const push = require('../lib/push');
const { emitToUser, isUserOnline } = require('../lib/realtime');
const { saveFile } = require('../lib/storage');
const { extensionFor, normalizeMimeType, sendAttachmentFile, sanitizeAttachment } = require('../lib/attachments');
const { pairKeyOf, MESSAGE_INCLUDE, TRANSFER_INCLUDE, present, presentTransfer, receiptOf, otherMemberOf, emitThreadMessage, markDelivered, markRead } = require('../lib/internalChat');
const { userAvatarUrl } = require('../lib/userAvatars');

const router = express.Router();
router.use(requireAuth, requireOrgContext);

const MAX_CONTENT = 4000;
const STAFF = new Set(['OWNER', 'ADMIN', 'SUPERVISOR']);
const isStaff = (req) => STAFF.has(req.auth.role);

async function colleague(req, userId, { forSending = false } = {}) {
  if (!userId || userId === req.auth.userId) throw new HttpError(400, 'Elegí a otra persona del equipo');
  const user = await prisma.user.findFirst({
    where: { id: userId, organizationId: req.auth.organizationId },
    select: { id: true, name: true, role: true, active: true }
  });
  if (!user) throw new HttpError(404, 'Esa persona no es parte de tu equipo');
  if (forSending && !user.active) throw new HttpError(409, `${user.name} está desactivado: no puede recibir mensajes`);
  return user;
}

function findThread(organizationId, a, b) {
  return prisma.internalThread.findUnique({ where: { organizationId_pairKey: { organizationId, pairKey: pairKeyOf(a, b) } } });
}

function cleanContent(value, { required }) {
  const content = String(value ?? '').replace(/\r\n/g, '\n').trim();
  if (required && !content) throw new HttpError(400, 'Escribí un mensaje');
  if (content.length > MAX_CONTENT) throw new HttpError(400, `El mensaje no puede superar ${MAX_CONTENT} caracteres`);
  return content;
}

async function ensureThread(organizationId, a, b, at) {
  const pairKey = pairKeyOf(a, b);
  try {
    return await prisma.internalThread.upsert({
      where: { organizationId_pairKey: { organizationId, pairKey } },
      create: { organizationId, pairKey, lastMessageAt: at, members: { create: [{ userId: a }, { userId: b }] } },
      update: { lastMessageAt: at }
    });
  } catch (err) {
    // Los dos escribieron a la vez por primera vez: el otro pedido ya creó el hilo.
    if (err.code !== 'P2002') throw err;
    return prisma.internalThread.update({ where: { organizationId_pairKey: { organizationId, pairKey } }, data: { lastMessageAt: at } });
  }
}

const personOf = (userId) => prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, role: true } });

function previewOf(message) {
  if (message.content) return message.content.slice(0, 160);
  if (!message.attachment) return 'Mensaje';
  if (message.voice) return '🎤 Nota de voz';
  if (message.attachment.mimeType.startsWith('image/')) return '📷 Foto';
  if (message.attachment.mimeType.startsWith('video/')) return '🎬 Video';
  if (message.attachment.mimeType.startsWith('audio/')) return '🎵 Audio';
  return `📄 ${message.attachment.fileName}`;
}

// Guarda el mensaje (con o sin adjunto) y lo entrega en vivo a los dos. Si el otro tiene la app abierta, ya le llegó (✓✓).
async function deliver(req, other, data) {
  const { userId: me, organizationId } = req.auth;
  const now = new Date();
  const thread = await ensureThread(organizationId, me, other.id, now);
  const online = isUserOnline(organizationId, other.id);
  const [message, , otherMember] = await prisma.$transaction([
    prisma.internalMessage.create({ data: { threadId: thread.id, senderUserId: me, createdAt: now, ...data }, include: MESSAGE_INCLUDE }),
    prisma.internalThreadMember.update({ where: { threadId_userId: { threadId: thread.id, userId: me } }, data: { lastReadAt: now, lastDeliveredAt: now } }),
    online
      ? prisma.internalThreadMember.update({ where: { threadId_userId: { threadId: thread.id, userId: other.id } }, data: { lastDeliveredAt: now } })
      : prisma.internalThreadMember.findUniqueOrThrow({ where: { threadId_userId: { threadId: thread.id, userId: other.id } } })
  ]);
  const sender = await personOf(me);
  const payload = { message: present(message), sender, recipientId: other.id, receipt: receiptOf(otherMember) };
  await emitThreadMessage(thread.id, payload);
  // Con la app cerrada, le llega al celular (si activó las notificaciones).
  push.sendToAgent(organizationId, other.id, { title: `🔒 ${sender.name} · chat interno`, body: previewOf(message), url: `/inbox?internal=${me}`, tag: `internal-${thread.id}` }).catch(() => {});
  return { ...payload, peerId: other.id };
}

// Aviso del sistema dentro de un chat ("transfirió…", "aceptó…"). Cuenta como mensaje nuevo para el otro.
async function postEvent(threadId, actorId, content, transferId) {
  const at = new Date();
  const message = await prisma.internalMessage.create({ data: { threadId, senderUserId: actorId, kind: 'event', content, transferId, createdAt: at }, include: MESSAGE_INCLUDE });
  await prisma.internalThread.update({ where: { id: threadId }, data: { lastMessageAt: at } });
  await emitThreadMessage(threadId, { message: present(message), sender: await personOf(actorId) });
  return message;
}

/* ------------------------------------------------------------------ Lista de compañeros */

// Compañeros de la empresa con su último mensaje y cuántos no leí. Primero los chats con actividad.
// Abrir la lista = la app está abierta: lo que me mandaron queda entregado.
router.get('/', async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    await markDelivered(organizationId, me).catch(() => {});
    const [users, memberships, organization, departments] = await Promise.all([
      prisma.user.findMany({
        where: { organizationId, id: { not: me } },
        select: { id: true, name: true, role: true, active: true, avatarKey: true, partnerVerifiedAt: true, memberships: { select: { department: { select: { name: true } } } } },
        orderBy: { name: 'asc' }
      }),
      prisma.internalThreadMember.findMany({
        where: { userId: me, thread: { organizationId } },
        include: { thread: { include: { members: true, messages: { orderBy: { createdAt: 'desc' }, take: 1, include: MESSAGE_INCLUDE } } } }
      }),
      prisma.organization.findUnique({ where: { id: organizationId }, select: { whatsappAvatarKey: true } }),
      prisma.department.findMany({ where: { organizationId }, select: { id: true, name: true }, orderBy: { name: 'asc' } })
    ]);
    const byOther = new Map();
    await Promise.all(memberships.map(async (membership) => {
      const otherMember = membership.thread.members.find((m) => m.userId !== me);
      const otherId = otherMember?.userId;
      if (!otherId) return;
      const unread = await prisma.internalMessage.count({
        where: { threadId: membership.threadId, senderUserId: { not: me }, ...(membership.lastReadAt ? { createdAt: { gt: membership.lastReadAt } } : {}) }
      });
      const last = membership.thread.messages[0];
      byOther.set(otherId, { threadId: membership.threadId, lastMessage: last ? present(last) : null, unread, receipt: receiptOf(otherMember) });
    }));
    const colleagues = users
      .map(({ memberships: deps, avatarKey, partnerVerifiedAt, ...user }) => ({
        user: { ...user, avatarUrl: userAvatarUrl({ ...user, avatarKey }, organization), partnerVerified: Boolean(partnerVerifiedAt), departments: deps.map((d) => d.department.name) },
        ...(byOther.get(user.id) || { threadId: null, lastMessage: null, unread: 0, receipt: null })
      }))
      // Usuarios desactivados solo aparecen si hay historial con ellos.
      .filter((item) => item.user.active || item.lastMessage)
      .sort((a, b) => {
        const at = a.lastMessage ? new Date(a.lastMessage.createdAt).getTime() : 0;
        const bt = b.lastMessage ? new Date(b.lastMessage.createdAt).getTime() : 0;
        return bt - at || a.user.name.localeCompare(b.user.name);
      });
    res.json({ colleagues, departments, unreadTotal: colleagues.reduce((sum, item) => sum + item.unread, 0) });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ Adjuntos */

// Archivo de un mensaje interno: para las dos personas del chat, la administración (Historial) y quien recibe esa
// conversación transferida (puede ver lo anterior a la transferencia).
router.get('/attachments/:attachmentId', async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    const attachment = await prisma.attachment.findFirst({
      where: { id: req.params.attachmentId, organizationId, internalMessageId: { not: null } },
      include: { internalMessage: { select: { createdAt: true, threadId: true, thread: { select: { members: { select: { userId: true } } } } } } }
    });
    if (!attachment) throw new HttpError(404, 'Archivo no encontrado');
    const msg = attachment.internalMessage;
    const allowed = msg.thread.members.some((m) => m.userId === me) || isStaff(req) || Boolean(await prisma.internalTransfer.findFirst({
      where: {
        sourceThreadId: msg.threadId,
        createdAt: { gte: msg.createdAt },
        OR: [
          { status: 'accepted', acceptedById: me },
          { status: 'pending', toUserId: me },
          { status: 'pending', toUserId: null, department: { members: { some: { userId: me } } } }
        ]
      },
      select: { id: true }
    }));
    if (!allowed) throw new HttpError(404, 'Archivo no encontrado');
    sendAttachmentFile(res, attachment);
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ Transferencias */

const transferSchema = z.object({
  toUserId: z.string().min(1).optional(),
  departmentId: z.string().min(1).optional(),
  note: z.string().trim().max(500).optional()
}).refine((d) => Boolean(d.toUserId) !== Boolean(d.departmentId), { message: 'Elegí a una persona o un área' });

async function departmentRecipients(organizationId, departmentId, exclude) {
  const members = await prisma.departmentMember.findMany({
    where: { departmentId, user: { organizationId, active: true, id: { notIn: exclude } } },
    select: { userId: true }
  });
  return members.map((m) => m.userId);
}

async function loadTransfer(req, id) {
  const transfer = await prisma.internalTransfer.findFirst({ where: { id, organizationId: req.auth.organizationId }, include: TRANSFER_INCLUDE });
  if (!transfer) throw new HttpError(404, 'Transferencia no encontrada');
  return transfer;
}

async function isDepartmentMember(userId, departmentId) {
  if (!departmentId) return false;
  return Boolean(await prisma.departmentMember.findFirst({ where: { userId, departmentId }, select: { userId: true } }));
}

// A quiénes les interesa un cambio de estado: quien transfirió, la otra persona y el destino (o su área).
async function notifyTransfer(transfer, action) {
  const payload = { transfer: presentTransfer(transfer), action };
  const ids = new Set([transfer.fromUserId, transfer.requesterId]);
  if (transfer.toUserId) ids.add(transfer.toUserId);
  if (transfer.acceptedById) ids.add(transfer.acceptedById);
  if (transfer.departmentId && !transfer.toUserId) {
    for (const id of await departmentRecipients(transfer.organizationId, transfer.departmentId, [])) ids.add(id);
  }
  for (const id of ids) emitToUser(id, 'internal:transfer', payload);
}

// Pendientes que me tocan: dirigidas a mí o a un área mía (sin contar las que hice yo o las de mis propios chats).
router.get('/transfers/pending', async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    const transfers = await prisma.internalTransfer.findMany({
      where: {
        organizationId,
        status: 'pending',
        fromUserId: { not: me },
        requesterId: { not: me },
        OR: [{ toUserId: me }, { toUserId: null, department: { members: { some: { userId: me } } } }]
      },
      include: TRANSFER_INCLUDE,
      orderBy: { createdAt: 'asc' }
    });
    res.json({ transfers: transfers.map(presentTransfer) });
  } catch (err) {
    next(err);
  }
});

// Lo que se habló antes de la transferencia (para decidir si aceptarla y para seguirla con contexto).
router.get('/transfers/:id/history', async (req, res, next) => {
  try {
    const me = req.auth.userId;
    const transfer = await loadTransfer(req, req.params.id);
    const involved = [transfer.fromUserId, transfer.requesterId, transfer.toUserId, transfer.acceptedById].includes(me);
    const deptPending = transfer.status === 'pending' && !transfer.toUserId && await isDepartmentMember(me, transfer.departmentId);
    if (!involved && !deptPending && !isStaff(req)) throw new HttpError(404, 'Transferencia no encontrada');
    const rows = await prisma.internalMessage.findMany({
      where: { threadId: transfer.sourceThreadId, createdAt: { lte: transfer.createdAt } },
      orderBy: { createdAt: 'desc' },
      take: 300,
      include: MESSAGE_INCLUDE
    });
    res.json({ transfer: presentTransfer(transfer), messages: rows.reverse().map(present) });
  } catch (err) {
    next(err);
  }
});

router.post('/transfers/:id/accept', requirePermission('transferChats'), requireCsrf, async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    // Una sola respuesta por transferencia, aunque dos personas del área la tomen a la vez.
    const locked = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'internal-transfer:' + req.params.id}))`;
      const transfer = await tx.internalTransfer.findFirst({ where: { id: req.params.id, organizationId } });
      if (!transfer) throw new HttpError(404, 'Transferencia no encontrada');
      if (transfer.status !== 'pending') return { closed: transfer };
      const direct = transfer.toUserId === me;
      const fromDepartment = !transfer.toUserId && transfer.departmentId && me !== transfer.fromUserId && me !== transfer.requesterId
        && await tx.departmentMember.findFirst({ where: { userId: me, departmentId: transfer.departmentId }, select: { userId: true } });
      if (!direct && !fromDepartment) throw new HttpError(403, 'Esta transferencia no está dirigida a vos');
      await tx.internalTransfer.update({ where: { id: transfer.id }, data: { status: 'accepted', acceptedById: me, respondedAt: new Date() } });
      return { transfer };
    });
    if (locked.closed) {
      const current = await loadTransfer(req, req.params.id);
      throw new HttpError(409, current.status === 'accepted' ? `${current.acceptedBy?.name || 'Otra persona'} ya tomó esta conversación` : 'Esta transferencia ya no está pendiente');
    }
    const base = locked.transfer;
    const now = new Date();
    const target = await ensureThread(organizationId, base.requesterId, me, now);
    await prisma.internalTransfer.update({ where: { id: base.id }, data: { targetThreadId: target.id } });
    const transfer = await loadTransfer(req, base.id);
    // Tarjeta en el chat que sigue (requester ↔ quien aceptó), firmada por quien transfirió.
    const card = await prisma.internalMessage.create({ data: { threadId: target.id, senderUserId: base.fromUserId, kind: 'transfer', transferId: base.id, content: base.note || '', createdAt: now }, include: MESSAGE_INCLUDE });
    await emitThreadMessage(target.id, { message: present(card), sender: await personOf(base.fromUserId) });
    await postEvent(base.sourceThreadId, me, `${transfer.acceptedBy.name} aceptó la transferencia: la conversación sigue entre ${transfer.requester.name} y ${transfer.acceptedBy.name}.`, base.id);
    await notifyTransfer(transfer, 'accepted');
    await audit(prisma, { organizationId, actorUserId: me, action: 'internal_chat.transfer_accepted', entityType: 'InternalTransfer', entityId: base.id, metadata: { requesterId: base.requesterId, fromUserId: base.fromUserId } });
    res.json({ transfer: presentTransfer(transfer), peerId: base.requesterId });
  } catch (err) {
    next(err);
  }
});

router.post('/transfers/:id/reject', requirePermission('transferChats'), requireCsrf, async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 300) : '';
    const updated = await prisma.internalTransfer.updateMany({ where: { id: req.params.id, organizationId, status: 'pending', toUserId: me }, data: { status: 'rejected', respondedAt: new Date() } });
    if (!updated.count) {
      const transfer = await loadTransfer(req, req.params.id);
      if (transfer.status !== 'pending') throw new HttpError(409, 'Esta transferencia ya no está pendiente');
      throw new HttpError(403, transfer.toUserId ? 'Esta transferencia no está dirigida a vos' : 'Una transferencia a un área no se rechaza: la toma otra persona del área');
    }
    const transfer = await loadTransfer(req, req.params.id);
    await postEvent(transfer.sourceThreadId, me, `${transfer.toUser.name} rechazó la transferencia${reason ? `: ${reason}` : ''}. La conversación sigue con ${transfer.fromUser.name}.`, transfer.id);
    await notifyTransfer(transfer, 'rejected');
    res.json({ transfer: presentTransfer(transfer) });
  } catch (err) {
    next(err);
  }
});

router.post('/transfers/:id/cancel', requireCsrf, async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    const updated = await prisma.internalTransfer.updateMany({ where: { id: req.params.id, organizationId, status: 'pending', fromUserId: me }, data: { status: 'cancelled', respondedAt: new Date() } });
    if (!updated.count) throw new HttpError(409, 'Solo quien la hizo puede cancelar una transferencia pendiente');
    const transfer = await loadTransfer(req, req.params.id);
    await postEvent(transfer.sourceThreadId, me, `${transfer.fromUser.name} canceló la transferencia.`, transfer.id);
    await notifyTransfer(transfer, 'cancelled');
    res.json({ transfer: presentTransfer(transfer) });
  } catch (err) {
    next(err);
  }
});

// "Le paso mi conversación con :userId a otra persona (o a un área)": al aceptarla, sigue entre ellos dos.
router.post('/:userId/transfer', requirePermission('transferChats'), requireCsrf, async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    const body = transferSchema.parse(req.body || {});
    const requester = await colleague(req, req.params.userId);
    const source = await findThread(organizationId, me, requester.id);
    if (!source) throw new HttpError(404, `Todavía no hay conversación con ${requester.name} para transferir`);
    if (await prisma.internalTransfer.findFirst({ where: { sourceThreadId: source.id, status: 'pending' }, select: { id: true } })) {
      throw new HttpError(409, 'Esta conversación ya tiene una transferencia pendiente');
    }
    let recipients = [];
    let destination = '';
    if (body.toUserId) {
      if ([me, requester.id].includes(body.toUserId)) throw new HttpError(400, 'Elegí a otra persona: ya es parte de esta conversación');
      const target = await prisma.user.findFirst({ where: { id: body.toUserId, organizationId, active: true }, select: { id: true, name: true } });
      if (!target) throw new HttpError(404, 'Esa persona no está activa en tu equipo');
      recipients = [target.id];
      destination = target.name;
    } else {
      const department = await prisma.department.findFirst({ where: { id: body.departmentId, organizationId }, select: { id: true, name: true } });
      if (!department) throw new HttpError(404, 'Área no encontrada');
      recipients = await departmentRecipients(organizationId, department.id, [me, requester.id]);
      if (!recipients.length) throw new HttpError(409, `En el área ${department.name} no hay otras personas activas para tomarla`);
      destination = `el área ${department.name}`;
    }
    const created = await prisma.internalTransfer.create({
      data: { organizationId, sourceThreadId: source.id, fromUserId: me, requesterId: requester.id, toUserId: body.toUserId || null, departmentId: body.departmentId || null, note: body.note || null }
    });
    const transfer = await loadTransfer(req, created.id);
    await postEvent(source.id, me, `${transfer.fromUser.name} transfirió esta conversación a ${destination}.${body.note ? ` Nota: ${body.note}` : ''}`, transfer.id);
    await notifyTransfer(transfer, 'created');
    for (const id of recipients) {
      push.sendToAgent(organizationId, id, { title: `🔄 ${transfer.fromUser.name} te transfirió un chat interno`, body: `Conversación con ${requester.name}${body.note ? ` — ${body.note}` : ''}`, url: '/inbox?internal=transfers', tag: `internal-transfer-${transfer.id}` }).catch(() => {});
    }
    await audit(prisma, { organizationId, actorUserId: me, action: 'internal_chat.transferred', entityType: 'InternalTransfer', entityId: transfer.id, metadata: { requesterId: requester.id, toUserId: body.toUserId || null, departmentId: body.departmentId || null } });
    res.status(201).json({ transfer: presentTransfer(transfer) });
  } catch (err) {
    if (err instanceof z.ZodError) return next(new HttpError(400, err.issues[0]?.message || 'Datos inválidos'));
    next(err);
  }
});

/* ------------------------------------------------------------------ Historial (Historial → Chats internos) */

function historyWhere(req) {
  const { userId: me, organizationId } = req.auth;
  const where = { organizationId, AND: [] };
  // La administración ve todas las conversaciones internas; cada agente, las suyas.
  if (!isStaff(req)) where.AND.push({ members: { some: { userId: me } } });
  if (typeof req.query.userId === 'string' && req.query.userId) where.AND.push({ members: { some: { userId: req.query.userId } } });
  const range = {};
  if (req.query.from) { const d = new Date(String(req.query.from)); if (!Number.isNaN(d.getTime())) range.gte = d; }
  if (req.query.to) { const d = new Date(String(req.query.to)); if (!Number.isNaN(d.getTime())) range.lte = d; }
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (Object.keys(range).length || q) {
    where.AND.push({ messages: { some: { ...(Object.keys(range).length ? { createdAt: range } : {}), ...(q ? { content: { contains: q, mode: 'insensitive' } } : {}) } } });
  }
  return { where, range };
}

router.get('/history', async (req, res, next) => {
  try {
    const { organizationId } = req.auth;
    const { where, range } = historyWhere(req);
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(100, Math.max(5, Number(req.query.pageSize) || 20));
    const messageWhere = { thread: where, ...(Object.keys(range).length ? { createdAt: range } : {}) };
    const [total, threads, organization, messages, attachments, transfers] = await Promise.all([
      prisma.internalThread.count({ where }),
      prisma.internalThread.findMany({
        where,
        orderBy: { lastMessageAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
        include: {
          members: { include: { user: { select: { id: true, name: true, role: true, avatarKey: true } } } },
          messages: { orderBy: { createdAt: 'desc' }, take: 1, include: MESSAGE_INCLUDE },
          _count: { select: { messages: true, transfersOut: true, transfersIn: true } }
        }
      }),
      prisma.organization.findUnique({ where: { id: organizationId }, select: { whatsappAvatarKey: true } }),
      prisma.internalMessage.count({ where: { ...messageWhere, kind: 'message' } }),
      prisma.internalMessage.count({ where: { ...messageWhere, kind: 'message', attachment: { isNot: null } } }),
      prisma.internalTransfer.count({ where: { sourceThread: where, ...(Object.keys(range).length ? { createdAt: range } : {}) } })
    ]);
    res.json({
      total, page, pageSize,
      summary: { conversations: total, messages, attachments, transfers },
      threads: threads.map((t) => ({
        id: t.id,
        createdAt: t.createdAt,
        lastMessageAt: t.lastMessageAt,
        members: t.members.map((m) => ({ id: m.user.id, name: m.user.name, role: m.user.role, avatarUrl: userAvatarUrl(m.user, organization) })),
        lastMessage: t.messages[0] ? present(t.messages[0]) : null,
        messageCount: t._count.messages,
        transferCount: t._count.transfersOut + t._count.transfersIn
      }))
    });
  } catch (err) {
    next(err);
  }
});

router.get('/history/:threadId', async (req, res, next) => {
  try {
    const { where } = historyWhere({ ...req, query: {} });
    const thread = await prisma.internalThread.findFirst({
      where: { ...where, id: req.params.threadId },
      include: { members: { include: { user: { select: { id: true, name: true, role: true, avatarKey: true } } } } }
    });
    if (!thread) throw new HttpError(404, 'Conversación no encontrada');
    const [rows, organization] = await Promise.all([
      prisma.internalMessage.findMany({ where: { threadId: thread.id }, orderBy: { createdAt: 'asc' }, take: 2000, include: MESSAGE_INCLUDE }),
      prisma.organization.findUnique({ where: { id: req.auth.organizationId }, select: { whatsappAvatarKey: true } })
    ]);
    res.json({
      thread: { id: thread.id, createdAt: thread.createdAt, members: thread.members.map((m) => ({ id: m.user.id, name: m.user.name, role: m.user.role, avatarUrl: userAvatarUrl(m.user, organization) })) },
      messages: rows.map(present)
    });
  } catch (err) {
    next(err);
  }
});

/* ------------------------------------------------------------------ Chat con una persona */

router.get('/:userId/messages', async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    const other = await colleague(req, req.params.userId);
    const thread = await findThread(organizationId, me, other.id);
    if (!thread) return res.json({ threadId: null, messages: [], hasMore: false, receipt: null });
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    if (before && Number.isNaN(before.getTime())) throw new HttpError(400, 'Fecha inválida');
    const [rows, otherMember] = await Promise.all([
      prisma.internalMessage.findMany({
        where: { threadId: thread.id, ...(before ? { createdAt: { lt: before } } : {}) },
        orderBy: { createdAt: 'desc' },
        take: limit + 1,
        include: MESSAGE_INCLUDE
      }),
      otherMemberOf(thread.id, me)
    ]);
    res.json({ threadId: thread.id, messages: rows.slice(0, limit).reverse().map(present), hasMore: rows.length > limit, receipt: receiptOf(otherMember) });
  } catch (err) {
    next(err);
  }
});

// Fotos, videos, audios y documentos que se pasaron en este chat (panel derecho).
router.get('/:userId/media', async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    const other = await colleague(req, req.params.userId);
    const thread = await findThread(organizationId, me, other.id);
    if (!thread) return res.json({ items: [] });
    const rows = await prisma.attachment.findMany({
      where: { organizationId, internalMessage: { threadId: thread.id } },
      orderBy: { createdAt: 'desc' },
      take: 60,
      include: { internalMessage: { select: { id: true, senderUserId: true, voice: true, createdAt: true } } }
    });
    res.json({ items: rows.map((row) => ({ ...sanitizeAttachment(row), messageId: row.internalMessage.id, senderUserId: row.internalMessage.senderUserId, voice: row.internalMessage.voice, createdAt: row.internalMessage.createdAt })) });
  } catch (err) {
    next(err);
  }
});

router.post('/:userId/messages', requireCsrf, async (req, res, next) => {
  try {
    const other = await colleague(req, req.params.userId, { forSending: true });
    const content = cleanContent(req.body?.content, { required: true });
    res.status(201).json(await deliver(req, other, { content }));
  } catch (err) {
    next(err);
  }
});

// Foto, video, audio, documento o nota de voz (ptt=true), con texto opcional como pie.
router.post('/:userId/attachments', requireCsrf, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new HttpError(400, 'Falta el archivo');
    const other = await colleague(req, req.params.userId, { forSending: true });
    const content = cleanContent(req.body?.content, { required: false });
    const mimeType = normalizeMimeType(req.file.mimetype);
    const storageKey = await saveFile(req.auth.organizationId, req.file.buffer, extensionFor(mimeType));
    const payload = await deliver(req, other, {
      content,
      voice: mimeType.startsWith('audio/') && req.body?.ptt === 'true',
      attachment: { create: { organizationId: req.auth.organizationId, fileName: (req.file.originalname || 'archivo').slice(0, 200), mimeType, size: req.file.size, storageKey } }
    });
    res.status(201).json(payload);
  } catch (err) {
    next(err);
  }
});

// Reacción con emoji (una por persona; emoji vacío la quita). Les llega a los dos.
router.post('/messages/:messageId/reactions', requireCsrf, async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    const emoji = req.body?.emoji ? String(req.body.emoji).trim() : '';
    if (emoji.length > 16) throw new HttpError(400, 'Reacción inválida');
    const message = await prisma.internalMessage.findFirst({
      where: { id: req.params.messageId, kind: 'message', thread: { organizationId, members: { some: { userId: me } } } },
      include: { thread: { select: { members: { select: { userId: true } } } } }
    });
    if (!message) throw new HttpError(404, 'Mensaje no encontrado');
    const current = Array.isArray(message.reactions) ? message.reactions.filter((r) => r.userId !== me) : [];
    const reactions = emoji ? [...current, { userId: me, emoji }] : current;
    const updated = await prisma.internalMessage.update({ where: { id: message.id }, data: { reactions }, include: MESSAGE_INCLUDE });
    const payload = { message: present(updated) };
    for (const member of message.thread.members) emitToUser(member.userId, 'internal:updated', payload);
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

router.post('/:userId/read', requireCsrf, async (req, res, next) => {
  try {
    const { userId: me, organizationId } = req.auth;
    const other = await colleague(req, req.params.userId);
    const thread = await findThread(organizationId, me, other.id);
    if (thread) {
      await markRead(thread.id, me);
      emitToUser(me, 'internal:read', { userId: other.id });
    }
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
