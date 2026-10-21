const { prisma, resetDb } = require('./helpers/testApp');
const { createOrganization } = require('./helpers/auth');
const statuses = require('../src/lib/whatsappStatus');
const linesLib = require('../src/lib/whatsappLines');

afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); });

const helpers = {
  extractMedia: () => null,
  extractText: (m) => m.message?.extendedTextMessage?.text || m.message?.conversation || null,
  downloadInboundMedia: async () => null,
  resolvePhoneJid: async (_s, jid) => jid,
  phoneFromJid: (jid) => String(jid || '').split('@')[0]
};
const textStatus = (participant, text, id) => ({
  key: { remoteJid: 'status@broadcast', participant, id, fromMe: false },
  pushName: 'Contacto', messageTimestamp: Math.floor(Date.now() / 1000),
  message: { extendedTextMessage: { text } }
});
const sock = { user: { id: '595000000000@s.whatsapp.net' } };

describe('BUG A: estados por línea', () => {
  test('cada estado queda atado a la línea que lo vio y listActive filtra por línea', async () => {
    const org = await createOrganization(prisma, { slug: `sl-${Date.now()}` });
    await linesLib.getOrCreateDefaultLine(org.id);
    const extra = await linesLib.createLine(org.id, { name: 'Compras' });

    // Estado visto por la línea por defecto (sessionKey = organizationId) → lineId null.
    await statuses.handleStatusMessage(org.id, sock, textStatus('595900000001@s.whatsapp.net', 'Estado principal', 'st-def'), helpers, org.id);
    // Estado visto por la línea adicional → lineId = extra.id.
    await statuses.handleStatusMessage(org.id, sock, textStatus('595900000002@s.whatsapp.net', 'Estado compras', 'st-ext'), helpers, extra.sessionKey);

    const rows = await prisma.whatsappStatus.findMany({ where: { organizationId: org.id }, orderBy: { waMessageId: 'asc' } });
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.waMessageId === 'st-def').lineId).toBeNull();
    expect(rows.find((r) => r.waMessageId === 'st-ext').lineId).toBe(extra.id);

    // listActive filtra por línea.
    const all = await statuses.listActive(org.id);
    expect(all).toHaveLength(2);
    const def = await statuses.listActive(org.id, 'default');
    expect(def).toHaveLength(1);
    expect(def[0].items[0].lineId).toBeNull();
    const onlyExtra = await statuses.listActive(org.id, extra.id);
    expect(onlyExtra).toHaveLength(1);
    expect(onlyExtra[0].items[0].lineId).toBe(extra.id);
  });
});
