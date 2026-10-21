// Un adjunto cuya descarga se cuelga (p. ej. WhatsApp pide que el teléfono lo vuelva a subir y nunca responde)
// no puede trabar la cola de mensajes de la empresa: los chats siguientes tienen que seguir entrando.
const os = require('os');
const path = require('path');

process.env.WHATSAPP_MEDIA_REUPLOAD_TIMEOUT_MS = '1000';
process.env.WHATSAPP_MEDIA_DOWNLOAD_TIMEOUT_MS = '1500';
process.env.STORAGE_ROOT = path.join(os.tmpdir(), `niro-media-timeout-${process.pid}`);

const baileys = require('@whiskeysockets/baileys');
baileys.downloadMediaMessage = jest.fn();

const { prisma, resetDb } = require('./helpers/testApp');
const { createOrganization } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');
const { contactAvatarUrlFor } = require('../src/lib/avatars');

beforeEach(async () => {
  await resetDb();
  baileys.downloadMediaMessage.mockReset();
});
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });

const JID = '595991000222@s.whatsapp.net';
const now = () => Math.floor(Date.now() / 1000);
const sticker = (id) => ({ key: { remoteJid: JID, fromMe: false, id }, pushName: 'Cliente', messageTimestamp: now(), message: { stickerMessage: { mimetype: 'image/webp' } } });
const text = (id, body) => ({ key: { remoteJid: JID, fromMe: false, id }, pushName: 'Cliente', messageTimestamp: now(), message: { conversation: body } });

function fakeSock() {
  return {
    profilePictureUrl: jest.fn().mockResolvedValue(null),
    // El teléfono nunca contesta el pedido de re-subida.
    updateMediaMessage: jest.fn(() => new Promise(() => {}))
  };
}

test('un sticker cuya re-subida nunca responde no bloquea los mensajes siguientes', async () => {
  const org = await createOrganization(prisma, { slug: 'media-reupload' });
  baileys.downloadMediaMessage.mockImplementation(async (message, _type, _opts, ctx) => {
    await ctx.reuploadRequest(message);
    return Buffer.from('nunca llega');
  });
  const sock = fakeSock();

  const started = Date.now();
  await whatsapp.ingestMessages(org.id, sock, [sticker('st-1'), text('tx-1', 'hola')], false);
  expect(Date.now() - started).toBeLessThan(8000);

  const stored = await prisma.message.findMany({ orderBy: { createdAt: 'asc' } });
  expect(stored.map((m) => [m.waMessageId, m.contentType])).toEqual([['st-1', 'sticker-failed'], ['tx-1', 'text']]);
  expect(sock.updateMediaMessage).toHaveBeenCalledTimes(1);
});

test('una descarga que no termina nunca se corta por tiempo y la cola sigue', async () => {
  const org = await createOrganization(prisma, { slug: 'media-hang' });
  baileys.downloadMediaMessage.mockImplementation(() => new Promise(() => {}));
  const sock = fakeSock();

  await whatsapp.ingestMessages(org.id, sock, [sticker('st-2')], false);
  await whatsapp.ingestMessages(org.id, sock, [text('tx-2', 'sigo acá')], false);

  const stored = await prisma.message.findMany({ orderBy: { createdAt: 'asc' } });
  expect(stored.map((m) => m.contentType)).toEqual(['sticker-failed', 'text']);
});

test('un sticker que baja bien queda guardado como adjunto', async () => {
  const org = await createOrganization(prisma, { slug: 'media-ok' });
  baileys.downloadMediaMessage.mockResolvedValue(Buffer.from('RIFF....WEBP'));

  await whatsapp.ingestMessages(org.id, fakeSock(), [sticker('st-3')], false);

  const stored = await prisma.message.findFirst({ include: { attachment: true } });
  expect(stored.contentType).toBe('sticker');
  expect(stored.attachment).toMatchObject({ mimeType: 'image/webp' });
});

test('los links vencidos del CDN de WhatsApp no se mandan como foto de perfil', () => {
  expect(contactAvatarUrlFor('https://pps.whatsapp.net/v/t61.24694-24/123_n.jpg?oe=abc')).toBeNull();
  expect(contactAvatarUrlFor('org1/foto.jpg')).toBe('/api/org/contacts/avatar/org1/foto.jpg');
  expect(contactAvatarUrlFor('https://example.com/foto.png')).toBe('https://example.com/foto.png');
  expect(contactAvatarUrlFor('')).toBeNull();
});
