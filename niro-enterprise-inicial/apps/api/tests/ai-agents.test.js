class MockNiroAiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'NiroAiError';
    this.status = status;
  }
}

const mockNiroAi = {
  isConfigured: jest.fn(() => true),
  chatCompletion: jest.fn(),
  transcribeAudio: jest.fn(),
  visionExtract: jest.fn(),
  analyzeDocument: jest.fn(),
  listAgents: jest.fn(),
  createAgent: jest.fn(),
  chatWithAgent: jest.fn(),
  NiroAiError: MockNiroAiError
};

jest.mock('../src/lib/niroAi', () => mockNiroAi);

const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');

afterAll(async () => {
  await resetDb();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDb();
  jest.clearAllMocks();
  mockNiroAi.isConfigured.mockReturnValue(true);
});

async function setupOrg(role = 'OWNER') {
  const org = await createOrganization(prisma, { slug: 'ai-agents-co' });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner-${Date.now()}@ai.test`, role });
  const { agent, csrfToken } = await loginAgent(app, owner.email);
  return { org, owner, agent, csrfToken };
}

function createLocalAgent(organizationId, upstreamId, extra = {}) {
  return prisma.aiAgent.create({
    data: { organizationId, upstreamId, name: 'Asesor', category: 'CHAT', systemPrompt: 'Sos un asesor.', ...extra }
  });
}

describe('Agentes IA — crear, editar y eliminar', () => {
  test('POST /agents envía la información adicional dentro del prompt y acepta prompts largos', async () => {
    const { agent, csrfToken } = await setupOrg('OWNER');
    mockNiroAi.createAgent.mockResolvedValue({ id: 'agent-long' });
    const systemPrompt = 'Sos Leticia. '.repeat(1200); // ~15.600 caracteres (antes el tope era 8.000)
    const knowledge = 'Precio: 150.000 Gs. '.repeat(1200); // ~24.000 caracteres

    const res = await agent.post('/api/org/ai/agents').set('X-CSRF-Token', csrfToken).send({ name: 'Leticia', systemPrompt, knowledge });
    expect(res.status).toBe(201);
    const sent = mockNiroAi.createAgent.mock.calls[0][0].systemPrompt;
    expect(sent.startsWith(systemPrompt.trim())).toBe(true);
    expect(sent).toContain('Información de referencia');
    expect(sent).toContain(knowledge.trim());
    expect(res.body.agent.knowledge).toBe(knowledge.trim());
    expect(res.body.agent.promptChars).toBe(sent.length);
  });

  test('POST /agents rechaza instrucciones más largas que el tope con un mensaje claro', async () => {
    const { agent, csrfToken } = await setupOrg('OWNER');
    const res = await agent
      .post('/api/org/ai/agents')
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'X1', systemPrompt: 'a'.repeat(20001) });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/no pueden superar/);
    expect(mockNiroAi.createAgent).not.toHaveBeenCalled();
  });

  test('PATCH /agents/:id cambia nombre/descripción sin crear otro agente en Niro IA', async () => {
    const { org, agent, csrfToken } = await setupOrg('ADMIN');
    const local = await createLocalAgent(org.id, 'up-1');
    const res = await agent
      .patch(`/api/org/ai/agents/${local.id}`)
      .set('X-CSRF-Token', csrfToken)
      .send({ name: 'Asesora Nueva', description: 'Otra descripción' });
    expect(res.status).toBe(200);
    expect(res.body.agent.name).toBe('Asesora Nueva');
    expect(mockNiroAi.createAgent).not.toHaveBeenCalled();
    const stored = await prisma.aiAgent.findUnique({ where: { id: local.id } });
    expect(stored.upstreamId).toBe('up-1');
  });

  test('PATCH /agents/:id con instrucciones nuevas crea el agente actualizado en Niro IA y lo usa en el chat', async () => {
    const { org, agent, csrfToken } = await setupOrg('OWNER');
    const local = await createLocalAgent(org.id, 'up-1');
    mockNiroAi.createAgent.mockResolvedValue({ id: 'up-2' });
    mockNiroAi.chatWithAgent.mockResolvedValue({ content: 'ok', cost: 10 });

    const res = await agent
      .patch(`/api/org/ai/agents/${local.id}`)
      .set('X-CSRF-Token', csrfToken)
      .send({ systemPrompt: 'Instrucciones nuevas', knowledge: 'Horario: 8 a 17' });
    expect(res.status).toBe(200);
    expect(mockNiroAi.createAgent.mock.calls[0][0].systemPrompt).toContain('Horario: 8 a 17');
    const stored = await prisma.aiAgent.findUnique({ where: { id: local.id } });
    expect(stored.upstreamId).toBe('up-2');
    expect(stored.retiredUpstreamIds).toEqual(['up-1']);

    await agent.post(`/api/org/ai/agents/${local.id}/chat`).set('X-CSRF-Token', csrfToken).send({ messages: [{ role: 'user', content: 'hola' }] });
    expect(mockNiroAi.chatWithAgent).toHaveBeenCalledWith('up-2', expect.anything(), expect.anything());
  });

  test('PATCH /agents/:id no toca el agente si Niro IA falla al crear la versión nueva', async () => {
    const { org, agent, csrfToken } = await setupOrg('OWNER');
    const local = await createLocalAgent(org.id, 'up-1');
    mockNiroAi.createAgent.mockRejectedValue(new MockNiroAiError('Sin créditos', 402));
    const res = await agent.patch(`/api/org/ai/agents/${local.id}`).set('X-CSRF-Token', csrfToken).send({ systemPrompt: 'Otra cosa' });
    expect(res.status).toBe(402);
    const stored = await prisma.aiAgent.findUnique({ where: { id: local.id } });
    expect(stored.systemPrompt).toBe('Sos un asesor.');
    expect(stored.upstreamId).toBe('up-1');
  });

  test('DELETE /agents/:id lo saca de la lista, impide usarlo y no lo vuelve a importar', async () => {
    const { org, agent, csrfToken } = await setupOrg('SUPERVISOR');
    const local = await createLocalAgent(org.id, 'up-1');
    await prisma.auditLog.create({ data: { organizationId: org.id, action: 'ai_agent.created', entityType: 'AiAgent', entityId: 'up-1' } });
    mockNiroAi.listAgents.mockResolvedValue([{ id: 'up-1', name: 'Asesor', category: 'CHAT', systemPrompt: 'x' }]);

    const del = await agent.delete(`/api/org/ai/agents/${local.id}`).set('X-CSRF-Token', csrfToken);
    expect(del.status).toBe(200);

    const list = await agent.get('/api/org/ai/agents');
    expect(list.body.agents).toHaveLength(0);

    const chat = await agent.post(`/api/org/ai/agents/${local.id}/chat`).set('X-CSRF-Token', csrfToken).send({ messages: [{ role: 'user', content: 'hola' }] });
    expect(chat.status).toBe(404);
    expect(mockNiroAi.chatWithAgent).not.toHaveBeenCalled();

    const logs = await prisma.auditLog.findMany({ where: { organizationId: org.id, action: 'ai_agent.deleted' } });
    expect(logs).toHaveLength(1);
  });

  test('editar y eliminar: un AGENT no puede, y nadie puede tocar agentes de otra organización', async () => {
    const { org, agent, csrfToken } = await setupOrg('AGENT');
    const own = await createLocalAgent(org.id, 'up-1');
    const other = await createOrganization(prisma, { slug: 'ai-otra' });
    const foreign = await createLocalAgent(other.id, 'up-foreign');

    expect((await agent.patch(`/api/org/ai/agents/${own.id}`).set('X-CSRF-Token', csrfToken).send({ name: 'Nuevo' })).status).toBe(403);
    expect((await agent.delete(`/api/org/ai/agents/${own.id}`).set('X-CSRF-Token', csrfToken)).status).toBe(403);

    const owner = await createUser(prisma, { organizationId: org.id, email: `owner2-${Date.now()}@ai.test`, role: 'OWNER' });
    const ownerSession = await loginAgent(app, owner.email);
    const res = await ownerSession.agent.delete(`/api/org/ai/agents/${foreign.id}`).set('X-CSRF-Token', ownerSession.csrfToken);
    expect(res.status).toBe(404);
    expect((await prisma.aiAgent.findUnique({ where: { id: foreign.id } })).deletedAt).toBeNull();
  });
});
