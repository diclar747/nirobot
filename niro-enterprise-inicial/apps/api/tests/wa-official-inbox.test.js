// Chat por el número de WhatsApp Oficial (Meta): mensajes entrantes a la bandeja, bot por número y respuestas.
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const inbox = require('../src/lib/waOfficialInbox');

const response = (data, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => data, arrayBuffer: async () => new ArrayBuffer(0) });
const CLOSED = { enabled: true, timezone: 'America/Asuncion', days: {}, message: 'Estamos cerrados.', pauseBot: true };
const flush = () => new Promise((r) => setTimeout(r, 50));

let originalFetch;
beforeAll(() => { originalFetch = global.fetch; });
afterAll(async () => { global.fetch = originalFetch; await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); global.fetch = jest.fn(async () => response({ messages: [{ id: 'wamid.OUT' }] })); });

async function setup({ botFlow = {}, businessHours = {} } = {}) {
  const org = await createOrganization(prisma, { slug: `meta-${Date.now()}` });
  await prisma.organizationSettings.update({ where: { organizationId: org.id }, data: { botFlow, businessHours } });
  const account = await prisma.waOfficialAccount.create({ data: {
    organizationId: org.id, wabaId: '111', phoneNumberId: `pn-${Date.now()}`, displayPhone: '+595 987 725285', accessToken: 'tok', status: 'connected', platformType: 'CLOUD_API', isCoexistence: false,
  } });
  return { org, account };
}
const textMsg = (id, body, from = '595981000222') => ({ id, from, type: 'text', timestamp: String(Math.floor(Date.now() / 1000)), text: { body } });
const value = (account) => ({ metadata: { phone_number_id: account.phoneNumberId }, contacts: [{ wa_id: '595981000222', profile: { name: 'Lucía' } }] });
const metaSends = () => fetch.mock.calls.filter(([url]) => /\/messages$/.test(url)).map(([, init]) => JSON.parse(init.body));

test('un mensaje al número de Meta entra a la bandeja como chat de WhatsApp Oficial (sin duplicar reintentos)', async () => {
  const { org, account } = await setup();
  await inbox.handleInbound(account, value(account), textMsg('wamid.IN1', 'Hola, ¿precio?'));
  await inbox.handleInbound(account, value(account), textMsg('wamid.IN1', 'Hola, ¿precio?')); // Meta reintenta
  const convs = await prisma.conversation.findMany({ where: { organizationId: org.id }, include: { contact: true, messages: true } });
  expect(convs).toHaveLength(1);
  expect(convs[0].channel).toBe('whatsapp_official');
  expect(convs[0].contact).toMatchObject({ phone: '595981000222', name: 'Lucía' });
  expect(convs[0].messages).toHaveLength(1);
  expect(convs[0].messages[0]).toMatchObject({ direction: 'INBOUND', content: 'Hola, ¿precio?', waMessageId: 'wamid.IN1' });
  // Bot apagado para este número: nadie le contesta solo.
  expect(metaSends()).toHaveLength(0);
});

test('con el bot encendido para el número de Meta, la respuesta sale por la API oficial', async () => {
  const botFlow = { published: true, enabledLineIds: ['meta'], lineModes: { meta: 'business' }, nodes: [], edges: [] };
  const { account } = await setup({ botFlow, businessHours: CLOSED });
  await inbox.handleInbound(account, value(account), textMsg('wamid.IN2', 'hola'));
  const sends = metaSends();
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ to: '595981000222', type: 'text', text: { body: 'Estamos cerrados.' } });
  const out = await prisma.message.findFirst({ where: { direction: 'OUTBOUND' } });
  expect(out).toMatchObject({ waMessageId: 'wamid.OUT', deliveryStatus: 'sent' });
});

test('el bot encendido solo en una línea QR no contesta por el número de Meta', async () => {
  const { org, account } = await setup({ businessHours: CLOSED });
  await prisma.organizationSettings.update({ where: { organizationId: org.id }, data: { botFlow: { published: true, enabledLineIds: [org.id], lineModes: { [org.id]: 'business' }, nodes: [], edges: [] } } });
  await inbox.handleInbound(account, value(account), textMsg('wamid.IN3', 'hola'));
  expect(metaSends()).toHaveLength(0);
});

test('el agente responde desde la bandeja y sale por Meta; los estados de Meta actualizan el mensaje', async () => {
  const { org, account } = await setup();
  await inbox.handleInbound(account, value(account), textMsg('wamid.IN4', 'hola'));
  const owner = await createUser(prisma, { organizationId: org.id, email: `own-${Date.now()}@meta.test`, role: 'OWNER' });
  const { agent, csrfToken } = await loginAgent(app, owner.email);
  const conv = await prisma.conversation.findFirst({ where: { organizationId: org.id } });
  const res = await agent.post(`/api/org/conversations/${conv.id}/messages`).set('x-csrf-token', csrfToken).send({ content: 'Sí, ¿qué necesitás?' });
  expect(res.status).toBe(201);
  // El envío a Meta corre en segundo plano (como con QR): se espera a que quede guardada la confirmación.
  let sent = null;
  for (let i = 0; i < 60 && !(sent && sent.waMessageId); i += 1) {
    await flush();
    sent = await prisma.message.findFirst({ where: { conversationId: conv.id, direction: 'OUTBOUND' } });
  }
  expect(metaSends()).toEqual([expect.objectContaining({ to: '595981000222', text: expect.objectContaining({ body: 'Sí, ¿qué necesitás?' }) })]);
  expect(sent).toMatchObject({ waMessageId: 'wamid.OUT', deliveryStatus: 'sent' });
  await inbox.applyStatus({ id: 'wamid.OUT', status: 'read' });
  await inbox.applyStatus({ id: 'wamid.OUT', status: 'delivered' }); // llega tarde: no baja de "leído"
  expect((await prisma.message.findUnique({ where: { id: sent.id } })).deliveryStatus).toBe('read');
});

test('el número de Meta aparece como línea para la bandeja y el bot', async () => {
  const { org } = await setup();
  expect(await inbox.metaLine(org.id)).toMatchObject({ id: 'meta', name: 'WhatsApp Oficial', phone: '595987725285', status: 'connected' });
});

test('reacciones y avisos del sistema no crean mensajes; ubicación y botones se ven como texto', () => {
  expect(inbox.parseIncoming({ type: 'reaction', reaction: { emoji: '👍' } })).toBeNull();
  expect(inbox.parseIncoming({ type: 'button', button: { text: 'Sí, quiero' } }).text).toBe('Sí, quiero');
  expect(inbox.parseIncoming({ type: 'location', location: { latitude: -25.3, longitude: -57.6, name: 'Local' } }).text).toContain('maps.google.com/?q=-25.3,-57.6');
});
