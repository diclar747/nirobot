const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');

// Una transferencia se responde una sola vez: tocar Aceptar en el aviso de arriba y en el del chat (o doble clic,
// o dos pedidos a la vez) deja UNA nota "aceptó" y la administración se entera una vez. El agente ve su propia
// nota, así el aviso de su chat se cierra solo.
beforeEach(async () => { await resetDb(); });
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });

const post = (s, path, body = {}) => s.agent.post(path).set('X-CSRF-Token', s.csrfToken).send(body);

async function transferred() {
  const org = await createOrganization(prisma, { slug: `tr-${Date.now()}` });
  await createUser(prisma, { organizationId: org.id, email: `admin-${org.slug}@t.test`, role: 'ADMIN' });
  const agent = await createUser(prisma, { organizationId: org.id, email: `agente-${org.slug}@t.test`, role: 'AGENT' });
  const contact = await prisma.contact.create({ data: { organizationId: org.id, name: 'Myriam', phone: '595994717539' } });
  const conversation = await prisma.conversation.create({ data: { organizationId: org.id, contactId: contact.id, channel: 'whatsapp' } });
  const admin = await loginAgent(app, `admin-${org.slug}@t.test`);
  const res = await post(admin, `/api/org/conversations/${conversation.id}/transfer`, { targetUserId: agent.id });
  expect(res.status).toBe(200);
  const agentSession = await loginAgent(app, `agente-${org.slug}@t.test`);
  return { conversation, agent, admin, agentSession };
}

const acceptNotes = (conversationId) => prisma.message.count({ where: { conversationId, direction: 'NOTE', content: { contains: 'aceptó la transferencia' } } });

describe('transferencia: una sola respuesta', () => {
  test('aceptar dos veces deja una sola nota', async () => {
    const { conversation, agent, agentSession } = await transferred();
    const first = await post(agentSession, `/api/org/conversations/${conversation.id}/transfer-response`, { action: 'accept' });
    const second = await post(agentSession, `/api/org/conversations/${conversation.id}/transfer-response`, { action: 'accept' });
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ alreadyResolved: true, accepted: true });
    expect(await acceptNotes(conversation.id)).toBe(1);
    expect((await prisma.conversation.findUnique({ where: { id: conversation.id } })).assignedToId).toBe(agent.id);
  });

  test('dos pedidos simultáneos tampoco duplican', async () => {
    const { conversation, agentSession } = await transferred();
    const results = await Promise.all([1, 2, 3].map(() => post(agentSession, `/api/org/conversations/${conversation.id}/transfer-response`, { action: 'accept' })));
    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await acceptNotes(conversation.id)).toBe(1);
  });

  test('después de aceptar, rechazar no hace nada', async () => {
    const { conversation, agent, agentSession } = await transferred();
    await post(agentSession, `/api/org/conversations/${conversation.id}/transfer-response`, { action: 'accept' });
    const reject = await post(agentSession, `/api/org/conversations/${conversation.id}/transfer-response`, { action: 'reject' });
    expect(reject.body.alreadyResolved).toBe(true);
    const current = await prisma.conversation.findUnique({ where: { id: conversation.id } });
    expect(current.assignedToId).toBe(agent.id);
    expect(await prisma.message.count({ where: { conversationId: conversation.id, content: { contains: 'rechazó' } } })).toBe(0);
  });

  test('una transferencia nueva se puede volver a responder', async () => {
    const { conversation, agent, admin, agentSession } = await transferred();
    await post(agentSession, `/api/org/conversations/${conversation.id}/transfer-response`, { action: 'accept' });
    await new Promise((r) => setTimeout(r, 15));
    expect((await post(admin, `/api/org/conversations/${conversation.id}/transfer`, { targetUserId: agent.id })).status).toBe(200);
    const again = await post(agentSession, `/api/org/conversations/${conversation.id}/transfer-response`, { action: 'accept' });
    expect(again.body.alreadyResolved).toBeUndefined();
    expect(await acceptNotes(conversation.id)).toBe(2);
  });

  test('el agente ve su propia nota de aceptación (y no las de administración de otros)', async () => {
    const { conversation, agentSession, admin } = await transferred();
    await post(agentSession, `/api/org/conversations/${conversation.id}/transfer-response`, { action: 'accept' });
    await post(admin, `/api/org/conversations/${conversation.id}/messages`, { content: 'nota interna del admin', type: 'note' });
    await prisma.message.updateMany({ where: { conversationId: conversation.id, content: 'nota interna del admin' }, data: { staffOnly: true } });
    const view = await agentSession.agent.get(`/api/org/conversations/${conversation.id}`);
    const notes = view.body.messages.filter((m) => m.direction === 'NOTE').map((m) => m.content);
    expect(notes.some((c) => c.includes('aceptó la transferencia'))).toBe(true);
    expect(notes).not.toContain('nota interna del admin');
  });
});
