const { prisma, resetDb } = require('./helpers/testApp');
const { createOrganization } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');
const linesLib = require('../src/lib/whatsappLines');
const { sanitizeConversation } = require('../src/lib/conversations');

afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); });

const sock = { profilePictureUrl: async () => null };
const inbound = (text, id) => ({
  key: { remoteJid: '595985111222@s.whatsapp.net', fromMe: false, id },
  pushName: 'Cliente', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: text }
});

describe('Fase 3: cada conversación queda atada a su línea', () => {
  test('la línea por defecto deja lineId null; una línea adicional separa el chat del mismo contacto', async () => {
    const org = await createOrganization(prisma, { slug: `mli-${Date.now()}` });
    await linesLib.getOrCreateDefaultLine(org.id);
    const extra = await linesLib.createLine(org.id, { name: 'Ventas' });

    // Mensaje por la línea por defecto (sessionKey = organizationId): lineId null, como el historial de siempre.
    await whatsapp.ingestMessages(org.id, sock, [inbound('Hola a la principal', 'd1')], false);
    // Mismo contacto escribe al OTRO número (línea adicional): chat separado atado a esa línea.
    await whatsapp.ingestMessages(org.id, sock, [inbound('Hola a Ventas', 'e1')], false, [], extra.sessionKey);

    const convs = await prisma.conversation.findMany({ where: { organizationId: org.id }, orderBy: { createdAt: 'asc' } });
    expect(convs).toHaveLength(2);
    const byLine = convs.map((c) => c.lineId).sort();
    expect(byLine).toEqual([null, extra.id].sort());

    // Un segundo mensaje a la línea adicional reusa su mismo chat (no crea otro).
    await whatsapp.ingestMessages(org.id, sock, [inbound('Otra consulta a Ventas', 'e2')], false, [], extra.sessionKey);
    const extraConvs = await prisma.conversation.findMany({ where: { organizationId: org.id, lineId: extra.id } });
    expect(extraConvs).toHaveLength(1);
    expect(await prisma.message.count({ where: { conversationId: extraConvs[0].id } })).toBe(2);
  });

  test('sanitizeConversation expone lineId (null para la línea por defecto)', async () => {
    const org = await createOrganization(prisma, { slug: `mli-s-${Date.now()}` });
    await whatsapp.ingestMessages(org.id, sock, [inbound('Hola', 's1')], false);
    const conv = await prisma.conversation.findFirst({ where: { organizationId: org.id }, include: { contact: true } });
    expect(sanitizeConversation(conv)).toHaveProperty('lineId', null);
  });
});
