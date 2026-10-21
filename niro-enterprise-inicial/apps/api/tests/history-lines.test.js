const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');
const linesLib = require('../src/lib/whatsappLines');

afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); });

const sock = { profilePictureUrl: async () => null };
const inbound = (jid, text, id) => ({
  key: { remoteJid: jid, fromMe: false, id },
  pushName: 'Cliente', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: text }
});

describe('Fase 4: historial por número (filtro de línea)', () => {
  test('el historial se puede cargar de un número, de otro o de todos', async () => {
    const org = await createOrganization(prisma, { slug: `hl-${Date.now()}` });
    const owner = await createUser(prisma, { organizationId: org.id, email: `owner-${org.id}@hl.test`, role: 'OWNER' });
    await linesLib.getOrCreateDefaultLine(org.id);
    const extra = await linesLib.createLine(org.id, { name: 'Ventas' });

    // 2 mensajes en la línea por defecto (lineId null) y 1 en la línea adicional.
    await whatsapp.ingestMessages(org.id, sock, [inbound('595980000001@s.whatsapp.net', 'Hola principal', 'd1')], false);
    await whatsapp.ingestMessages(org.id, sock, [inbound('595980000001@s.whatsapp.net', 'Otra principal', 'd2')], false);
    await whatsapp.ingestMessages(org.id, sock, [inbound('595980000002@s.whatsapp.net', 'Hola Ventas', 'e1')], false, [], extra.sessionKey);

    const { agent } = await loginAgent(app, owner.email);

    const all = await agent.get('/api/org/history/messages');
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(3);

    const def = await agent.get('/api/org/history/messages?line=default');
    expect(def.body.total).toBe(2);

    const onlyExtra = await agent.get(`/api/org/history/messages?line=${extra.id}`);
    expect(onlyExtra.body.total).toBe(1);
  });
});
