// Chat interno entre usuarios de la misma empresa: piezas que comparten la API y el socket.
// Tildes como WhatsApp: ✓ enviado, ✓✓ gris entregado (la app del otro estaba abierta), ✓✓ azul visto (abrió el chat).
const { prisma } = require('./prisma');
const { emitToUser } = require('./realtime');
const { sanitizeAttachment } = require('./attachments');

const pairKeyOf = (a, b) => [a, b].sort().join(':');
const PERSON = { select: { id: true, name: true } };
const TRANSFER_INCLUDE = { fromUser: PERSON, requester: PERSON, toUser: PERSON, acceptedBy: PERSON, department: { select: { id: true, name: true } } };
const MESSAGE_INCLUDE = { attachment: true, transfer: { include: TRANSFER_INCLUDE } };

function presentTransfer(transfer) {
  if (!transfer) return null;
  return {
    id: transfer.id,
    status: transfer.status,
    note: transfer.note || null,
    from: transfer.fromUser || { id: transfer.fromUserId, name: '' },
    requester: transfer.requester || { id: transfer.requesterId, name: '' },
    to: transfer.toUser || null,
    acceptedBy: transfer.acceptedBy || null,
    department: transfer.department || null,
    sourceThreadId: transfer.sourceThreadId,
    targetThreadId: transfer.targetThreadId || null,
    createdAt: transfer.createdAt,
    respondedAt: transfer.respondedAt || null
  };
}

function present(message) {
  return {
    id: message.id,
    threadId: message.threadId,
    senderUserId: message.senderUserId,
    kind: message.kind || 'message',
    content: message.content,
    voice: Boolean(message.voice),
    reactions: Array.isArray(message.reactions) ? message.reactions : [],
    attachment: sanitizeAttachment(message.attachment),
    transfer: presentTransfer(message.transfer),
    createdAt: message.createdAt
  };
}

function receiptOf(member) {
  return member ? { userId: member.userId, deliveredAt: member.lastDeliveredAt, readAt: member.lastReadAt } : null;
}

async function otherMemberOf(threadId, userId) {
  return prisma.internalThreadMember.findFirst({ where: { threadId, userId: { not: userId } } });
}

// Le llega a cada persona del chat con `peerId` = con quién es ese chat para ella (los avisos y tarjetas de
// transferencia los firma alguien que no siempre es parte del chat).
async function emitThreadMessage(threadId, payload) {
  const members = await prisma.internalThreadMember.findMany({ where: { threadId }, select: { userId: true } });
  for (const member of members) {
    const peerId = members.find((m) => m.userId !== member.userId)?.userId || null;
    emitToUser(member.userId, 'internal:message', { ...payload, peerId });
  }
}

// La app de `userId` está abierta: le llegó todo lo que le mandaron hasta ahora. Se avisa a cada remitente.
async function markDelivered(organizationId, userId) {
  const memberships = await prisma.internalThreadMember.findMany({
    where: { userId, thread: { organizationId } },
    include: { thread: { select: { lastMessageAt: true, members: { select: { userId: true } } } } }
  });
  const pending = memberships.filter((m) => !m.lastDeliveredAt || m.thread.lastMessageAt > m.lastDeliveredAt);
  if (!pending.length) return 0;
  const now = new Date();
  await prisma.internalThreadMember.updateMany({ where: { userId, threadId: { in: pending.map((m) => m.threadId) } }, data: { lastDeliveredAt: now } });
  for (const membership of pending) {
    const otherId = membership.thread.members.find((m) => m.userId !== userId)?.userId;
    if (otherId) emitToUser(otherId, 'internal:receipt', { threadId: membership.threadId, userId, deliveredAt: now, readAt: membership.lastReadAt });
  }
  return pending.length;
}

// Abrió el chat: visto (y entregado) hasta ahora. Le llega al otro para pintar los tildes azules.
async function markRead(threadId, userId) {
  const now = new Date();
  await prisma.internalThreadMember.update({ where: { threadId_userId: { threadId, userId } }, data: { lastReadAt: now, lastDeliveredAt: now } });
  const other = await otherMemberOf(threadId, userId);
  if (other) emitToUser(other.userId, 'internal:receipt', { threadId, userId, deliveredAt: now, readAt: now });
  return now;
}

module.exports = { pairKeyOf, MESSAGE_INCLUDE, TRANSFER_INCLUDE, present, presentTransfer, receiptOf, otherMemberOf, emitThreadMessage, markDelivered, markRead };
