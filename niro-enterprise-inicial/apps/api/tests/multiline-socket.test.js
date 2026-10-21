// Reproduce el flujo REAL de una línea NO-default lo más fiel posible: un socket de Baileys controlable
// (el mock global hace throw en makeWASocket; acá lo reemplazamos por uno que podemos manejar) para verificar
// que un inbound EN VIVO de una segunda línea crea la conversación atada a SU lineId (BUG B).
const mockSockets = [];
jest.mock('@whiskeysockets/baileys', () => ({
  makeWASocket: () => {
    const { EventEmitter } = require('events');
    const ev = new EventEmitter();
    const sock = {
      ev: { on: (e, h) => ev.on(e, h), emit: (e, p) => ev.emit(e, p) },
      user: { id: '595000000000@s.whatsapp.net', name: 'Niro' },
      profilePictureUrl: async () => null,
      sendMessage: async () => ({ key: { id: `out-${Date.now()}` } }),
      end: async () => {},
      logout: async () => {},
      updateMediaMessage: async () => {}
    };
    mockSockets.push(sock);
    return sock;
  },
  useMultiFileAuthState: async () => ({ state: { creds: {}, keys: {} }, saveCreds: async () => {} }),
  fetchLatestBaileysVersion: async () => ({ version: [2, 3000, 0] }),
  DisconnectReason: { loggedOut: 401 },
  isJidGroup: () => false,
  isJidNewsletter: () => false,
  isJidBroadcast: () => false,
  isJidStatusBroadcast: (j) => String(j || '').includes('status@broadcast'),
  isJidBot: () => false,
  isPnUser: (j) => String(j || '').endsWith('@s.whatsapp.net'),
  isLidUser: (j) => String(j || '').endsWith('@lid'),
  isHostedPnUser: () => false,
  isHostedLidUser: () => false,
  downloadMediaMessage: async () => Buffer.alloc(0)
}));

const { prisma, resetDb } = require('./helpers/testApp');
const { createOrganization } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');
const linesLib = require('../src/lib/whatsappLines');

afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { mockSockets.length = 0; await resetDb(); });

async function waitFor(fn, ms = 6000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await new Promise((r) => setTimeout(r, 100));
  }
}

test('BUG B: un inbound en vivo de una segunda línea crea la conversación atada a su lineId', async () => {
  const org = await createOrganization(prisma, { slug: `mls-${Date.now()}` });
  // Plan al día para que el bot no quede bloqueado por facturación.
  await prisma.organization.update({ where: { id: org.id }, data: { paidUntil: new Date(Date.now() + 30 * 24 * 3600 * 1000), billingExempt: true } });
  await linesLib.getOrCreateDefaultLine(org.id);
  const extra = await linesLib.createLine(org.id, { name: 'Compras' });

  // Dos sesiones a la vez: la línea por defecto Y la adicional (como en producción).
  await whatsapp.connect(org.id, { organizationId: org.id, lineId: org.id, isDefault: true, fresh: true });
  const defSock = mockSockets[mockSockets.length - 1];
  await whatsapp.connect(extra.sessionKey, { organizationId: org.id, lineId: extra.id, isDefault: false, fresh: true });
  const extraSock = mockSockets[mockSockets.length - 1];
  expect(defSock).toBeTruthy();
  expect(extraSock).toBeTruthy();
  expect(defSock).not.toBe(extraSock);

  defSock.user.id = '595985768793@s.whatsapp.net';
  extraSock.user.id = '595111222333@s.whatsapp.net';
  defSock.ev.emit('connection.update', { connection: 'open' });
  extraSock.ev.emit('connection.update', { connection: 'open' });

  // Un mensaje EN VIVO a CADA número.
  defSock.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: '595900000001@s.whatsapp.net', fromMe: false, id: 'def-1' }, pushName: 'Cliente A', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'Hola principal' } }] });
  extraSock.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: '595987654321@s.whatsapp.net', fromMe: false, id: 'ext-1' }, pushName: 'Cliente B', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'Hola compras' } }] });

  // El mensaje de la línea adicional queda atado a SU lineId; el de la principal, con lineId null.
  const extraMsg = await waitFor(async () => prisma.message.findFirst({ where: { waMessageId: 'ext-1' }, include: { conversation: true } }));
  const defMsg = await waitFor(async () => prisma.message.findFirst({ where: { waMessageId: 'def-1' }, include: { conversation: true } }));
  expect(extraMsg).toBeTruthy();
  expect(extraMsg.conversation.lineId).toBe(extra.id);
  expect(defMsg).toBeTruthy();
  expect(defMsg.conversation.lineId).toBeNull();

  await whatsapp.suspendLine(extra.sessionKey).catch(() => {});
  await whatsapp.suspendLine(org.id).catch(() => {});
});

test('una línea adicional con el MISMO número que otra conectada se descarta (no ingiere)', async () => {
  const org = await createOrganization(prisma, { slug: `mld-${Date.now()}` });
  await prisma.organization.update({ where: { id: org.id }, data: { billingExempt: true } });
  await linesLib.getOrCreateDefaultLine(org.id);
  const extra = await linesLib.createLine(org.id, { name: 'Duplicada' });

  await whatsapp.connect(org.id, { organizationId: org.id, lineId: org.id, isDefault: true, fresh: true });
  const defSock = mockSockets[mockSockets.length - 1];
  await whatsapp.connect(extra.sessionKey, { organizationId: org.id, lineId: extra.id, isDefault: false, fresh: true });
  const extraSock = mockSockets[mockSockets.length - 1];

  // Ambas vinculan el MISMO número.
  defSock.user.id = '595999888777@s.whatsapp.net';
  extraSock.user.id = '595999888777@s.whatsapp.net';
  defSock.ev.emit('connection.update', { connection: 'open' });
  extraSock.ev.emit('connection.update', { connection: 'open' });

  // La línea duplicada no debe ingerir: un inbound por ella no crea conversación con su lineId.
  extraSock.ev.emit('messages.upsert', { type: 'notify', messages: [{ key: { remoteJid: '595900000009@s.whatsapp.net', fromMe: false, id: 'dup-1' }, pushName: 'X', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'hola' } }] });

  await new Promise((r) => setTimeout(r, 1500));
  const dupConvs = await prisma.conversation.count({ where: { organizationId: org.id, lineId: extra.id } });
  expect(dupConvs).toBe(0);
  const status = whatsapp.getStatus(extra.sessionKey);
  expect(status.needsRelink).toBe(true);

  await whatsapp.suspendLine(org.id).catch(() => {});
});
