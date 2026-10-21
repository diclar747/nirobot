const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');
const linesLib = require('../src/lib/whatsappLines');
const chatAccess = require('../src/lib/chatAccess');

afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); });

describe('Fase 5: agentes por línea (canAgentSee)', () => {
  const org = 'org_1';
  const base = { userId: 'a1', organizationId: org, deptIds: [], autoChat: true, lineIds: [] };

  test('lineIds vacío = atiende todas las líneas', () => {
    expect(chatAccess.canAgentSee(base, { lineId: null })).toBe(true);
    expect(chatAccess.canAgentSee(base, { lineId: 'extra1' })).toBe(true);
  });

  test('restringido a una línea adicional: solo ve esa', () => {
    const acc = { ...base, lineIds: ['extra1'] };
    expect(chatAccess.canAgentSee(acc, { lineId: 'extra1' })).toBe(true);
    expect(chatAccess.canAgentSee(acc, { lineId: null })).toBe(false); // la por defecto
    expect(chatAccess.canAgentSee(acc, { lineId: 'extra2' })).toBe(false);
  });

  test('restringido a la línea por defecto (su id = organizationId): ve las de lineId null', () => {
    const acc = { ...base, lineIds: [org] };
    expect(chatAccess.canAgentSee(acc, { lineId: null })).toBe(true);
    expect(chatAccess.canAgentSee(acc, { lineId: 'extra1' })).toBe(false);
  });

  test('agentVisibilityWhere agrega el filtro de línea solo cuando hay restricción', () => {
    expect(JSON.stringify(chatAccess.agentVisibilityWhere(base))).not.toContain('AND');
    const w = chatAccess.agentVisibilityWhere({ ...base, lineIds: ['extra1', org] });
    expect(w.AND).toBeTruthy();
    // w.AND[0] = visibilidad (asignado/área/autoChat); w.AND[1] = restricción de línea.
    const ors = w.AND[1].OR;
    expect(ors).toEqual(expect.arrayContaining([{ lineId: { in: ['extra1'] } }, { lineId: null }]));
  });
});

const sock = { profilePictureUrl: async () => null };
const inbound = (jid, text, id) => ({ key: { remoteJid: jid, fromMe: false, id }, pushName: 'Cliente', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: text } });

describe('Fase 5: visibilidad por línea end-to-end', () => {
  test('un agente restringido a una línea solo ve los chats de esa línea', async () => {
    const organization = await createOrganization(prisma, { slug: `mla-${Date.now()}` });
    await linesLib.getOrCreateDefaultLine(organization.id);
    const extra = await linesLib.createLine(organization.id, { name: 'Ventas' });

    await whatsapp.ingestMessages(organization.id, sock, [inbound('595987000001@s.whatsapp.net', 'Principal', 'd1')], false);
    await whatsapp.ingestMessages(organization.id, sock, [inbound('595987000002@s.whatsapp.net', 'Ventas', 'e1')], false, [], extra.sessionKey);

    const agent = await createUser(prisma, { organizationId: organization.id, email: `ag-${organization.id}@mla.test`, role: 'AGENT', autoChat: true });
    await prisma.user.update({ where: { id: agent.id }, data: { lineIds: [extra.id] } });
    chatAccess.invalidateAgentCache(organization.id);

    const { agent: http } = await loginAgent(app, agent.email);
    const res = await http.get('/api/org/conversations');
    expect(res.status).toBe(200);
    // Solo la conversación de la línea "Ventas".
    expect(res.body.conversations).toHaveLength(1);
    expect(res.body.conversations[0].lineId).toBe(extra.id);

    // Sin restricción (todas las líneas) ve las dos.
    await prisma.user.update({ where: { id: agent.id }, data: { lineIds: [] } });
    chatAccess.invalidateAgentCache(organization.id);
    const all = await http.get('/api/org/conversations');
    expect(all.body.conversations).toHaveLength(2);
  });
});
