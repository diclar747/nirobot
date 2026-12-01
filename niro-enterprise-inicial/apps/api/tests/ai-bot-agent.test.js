// El bloque IA del flujo puede responder como un agente IA propio (pantalla Agentes IA).
const mockNiroAi = {
  isConfigured: jest.fn(() => true),
  chatCompletion: jest.fn(),
  transcribeAudio: jest.fn(),
  visionExtract: jest.fn(),
  analyzeDocument: jest.fn(),
  listAgents: jest.fn(async () => []),
  createAgent: jest.fn(),
  chatWithAgent: jest.fn(),
  NiroAiError: class NiroAiError extends Error {
    constructor(message, status) {
      super(message);
      this.status = status;
    }
  }
};

jest.mock('../src/lib/niroAi', () => mockNiroAi);

const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const { aiFlow } = require('./helpers/flows');
const { runBotFlow } = require('../src/lib/botFlow');

afterAll(async () => {
  await resetDb();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDb();
  jest.clearAllMocks();
  mockNiroAi.isConfigured.mockReturnValue(true);
  mockNiroAi.listAgents.mockResolvedValue([]);
});

function agentFlow(agentId, prompt = '') {
  const flow = aiFlow(prompt);
  flow.nodes = flow.nodes.map((node) => (node.type === 'ai' ? { ...node, data: { ...node.data, agentId } } : node));
  return flow;
}

async function setup({ slug = 'agente-bot' } = {}) {
  const org = await createOrganization(prisma, { slug });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner@${slug}.test`, role: 'OWNER' });
  const leticia = await prisma.aiAgent.create({
    data: {
      organizationId: org.id,
      upstreamId: `up-${slug}`,
      name: 'Leticia',
      systemPrompt: 'Sos Leticia, asesora de Nutra Caps.',
      knowledge: 'FLUIRIS cuesta 150.000 Gs.'
    }
  });
  const { agent, csrfToken } = await loginAgent(app, owner.email);
  return { org, owner, leticia, agent, csrfToken };
}

async function inbound(agent, csrfToken, content) {
  const conv = await agent.post('/api/org/conversations').set('X-CSRF-Token', csrfToken).send({ newContact: { name: 'Cliente' } });
  expect(conv.status).toBe(201);
  const res = await agent
    .post(`/api/org/conversations/${conv.body.conversation.id}/messages`)
    .set('X-CSRF-Token', csrfToken)
    .send({ content, type: 'inbound' });
  expect(res.status).toBe(201);
  return conv.body.conversation.id;
}

describe('Bloque IA con agente IA propio', () => {
  test('el flujo devuelve el agente elegido en el bloque IA', () => {
    const result = runBotFlow(agentFlow('agente-1', 'Sé breve'), { content: 'hola', isNewConversation: true });
    expect(result.useAi).toBe(true);
    expect(result.aiAgentId).toBe('agente-1');
    expect(result.aiPrompt).toBe('Sé breve');
    expect(runBotFlow(aiFlow(), { content: 'hola', isNewConversation: true }).aiAgentId).toBeNull();
  });

  test('responde con las instrucciones e información del agente y registra el uso a su nombre', async () => {
    const { org, leticia, agent, csrfToken } = await setup();
    await prisma.organizationSettings.update({ where: { organizationId: org.id }, data: { botFlow: agentFlow(leticia.id, 'Ofrecé el catálogo') } });
    mockNiroAi.chatCompletion.mockResolvedValue({ content: 'Hola, soy Leticia 😊', cost: 120 });

    const id = await inbound(agent, csrfToken, 'quiero algo para bajar de peso');

    expect(mockNiroAi.chatCompletion).toHaveBeenCalledTimes(1);
    const [messages] = mockNiroAi.chatCompletion.mock.calls[0];
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain('Sos Leticia, asesora de Nutra Caps.');
    expect(messages[0].content).toContain('FLUIRIS cuesta 150.000 Gs.');
    expect(messages[0].content).toContain('Ofrecé el catálogo');
    expect(messages[messages.length - 1]).toEqual({ role: 'user', content: 'quiero algo para bajar de peso' });

    const detail = await agent.get(`/api/org/conversations/${id}`);
    expect(detail.body.messages.map((m) => m.content)).toContain('Hola, soy Leticia 😊');

    const logs = await prisma.aiUsageLog.findMany({ where: { organizationId: org.id } });
    expect(logs).toHaveLength(1);
    expect(logs[0].agentId).toBe(leticia.id);

    const summary = await agent.get('/api/org/ai/usage/summary');
    expect(summary.body.byAgent).toEqual([expect.objectContaining({ agentId: leticia.id, name: 'Leticia', calls: 1 })]);
  });

  test('si el agente se eliminó, responde la IA general en vez de quedar mudo', async () => {
    const { org, leticia, agent, csrfToken } = await setup();
    await prisma.organizationSettings.update({ where: { organizationId: org.id }, data: { botFlow: agentFlow(leticia.id) } });
    await prisma.aiAgent.update({ where: { id: leticia.id }, data: { deletedAt: new Date() } });
    mockNiroAi.chatCompletion.mockResolvedValue({ content: 'Hola, ¿en qué te ayudo?', cost: null });

    const id = await inbound(agent, csrfToken, 'hola');

    const [messages] = mockNiroAi.chatCompletion.mock.calls[0];
    expect(messages[0].content).not.toContain('Leticia');
    expect(messages[0].content).toContain('asistente virtual');
    const detail = await agent.get(`/api/org/conversations/${id}`);
    expect(detail.body.messages.map((m) => m.content)).toContain('Hola, ¿en qué te ayudo?');
    const logs = await prisma.aiUsageLog.findMany({ where: { organizationId: org.id } });
    expect(logs[0].agentId).toBeNull();
  });

  test('no usa un agente de otra organización', async () => {
    const other = await setup({ slug: 'otra-org' });
    const { org, agent, csrfToken } = await setup({ slug: 'mi-org' });
    await prisma.organizationSettings.update({ where: { organizationId: org.id }, data: { botFlow: agentFlow(other.leticia.id) } });
    mockNiroAi.chatCompletion.mockResolvedValue({ content: 'Respuesta general', cost: null });

    await inbound(agent, csrfToken, 'hola');

    const [messages] = mockNiroAi.chatCompletion.mock.calls[0];
    expect(messages[0].content).not.toContain('Nutra Caps');
  });

  test('el simulador del flujo responde como el agente y lo informa', async () => {
    const { org, leticia, agent, csrfToken } = await setup();
    await prisma.organizationSettings.update({ where: { organizationId: org.id }, data: { botFlow: agentFlow(leticia.id) } });
    mockNiroAi.chatCompletion.mockResolvedValue({ content: 'Soy Leticia', cost: 50 });

    const res = await agent.post('/api/org/bot-flow/test').set('X-CSRF-Token', csrfToken).send({ message: 'hola' });
    expect(res.status).toBe(200);
    expect(res.body.aiAgentName).toBe('Leticia');
    expect(res.body.replies).toContain('Soy Leticia');
    const [messages] = mockNiroAi.chatCompletion.mock.calls[0];
    expect(messages[0].content).toContain('Sos Leticia, asesora de Nutra Caps.');
    const log = await prisma.aiUsageLog.findFirst({ where: { organizationId: org.id } });
    expect(log.agentId).toBe(leticia.id);
  });

  test('/ai/status muestra el estado real del bot y qué agente usa', async () => {
    const { org, leticia, agent } = await setup();
    await prisma.organizationSettings.update({
      where: { organizationId: org.id },
      data: { aiEnabled: false, botFlow: { ...agentFlow(leticia.id), enabledLineIds: [org.id], lineModes: { [org.id]: 'business' } } }
    });

    const res = await agent.get('/api/org/ai/status');
    expect(res.status).toBe(200);
    expect(res.body.bot).toEqual({ published: true, activeLines: 1, aiNodes: 1, generalAiNodes: 0, agentIds: [leticia.id] });

    await prisma.organizationSettings.update({
      where: { organizationId: org.id },
      data: { botFlow: { ...aiFlow(), published: false, enabledLineIds: [org.id], lineModes: { [org.id]: 'business' } } }
    });
    const off = await agent.get('/api/org/ai/status');
    expect(off.body.bot).toEqual({ published: false, activeLines: 0, aiNodes: 1, generalAiNodes: 1, agentIds: [] });
  });
});
