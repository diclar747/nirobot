// Importar el historial de WhatsApp tiene que ser silencioso, liviano y progresivo: sin un aviso por mensaje a los
// navegadores, sin webhooks, sin contar como "no leído", sin volver a procesar lo ya guardado y sin acaparar el servidor.
process.env.WHATSAPP_HISTORY_PACE_MS = '25';

jest.mock('../src/lib/realtime', () => {
  const actual = jest.requireActual('../src/lib/realtime');
  const events = [];
  return { ...actual, emitToOrg: (organizationId, event, payload) => { events.push({ organizationId, event, payload }); }, __events: events };
});

const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');
const realtime = require('../src/lib/realtime');
const apiWebhooks = require('../src/lib/apiWebhooks');

let webhook;
beforeEach(async () => {
  await resetDb();
  realtime.__events.length = 0;
  webhook = jest.spyOn(apiWebhooks, 'emitWebhook').mockResolvedValue();
});
afterEach(() => jest.restoreAllMocks());
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });

const sock = () => ({ profilePictureUrl: jest.fn().mockResolvedValue(null) });
const stamp = (i) => 1700000000 + i;
const person = (id, i, phone = '595991000777', fromMe = false) => ({ key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe, id }, pushName: 'Cliente', messageTimestamp: stamp(i), message: { conversation: `mensaje ${id}` } });
const noise = [
  { key: { remoteJid: '120363000000000001@g.us', fromMe: false, id: 'g-1', participant: '595991000777@s.whatsapp.net' }, messageTimestamp: stamp(1), message: { conversation: 'mensaje de un grupo' } },
  { key: { remoteJid: 'status@broadcast', fromMe: false, id: 's-1', participant: '595991000777@s.whatsapp.net' }, messageTimestamp: stamp(2), message: { conversation: 'un estado' } },
  { key: { remoteJid: '595991000777@s.whatsapp.net', fromMe: false, id: 'p-1' }, messageTimestamp: stamp(3), message: { protocolMessage: { type: 0 } } },
  { key: { remoteJid: '120363000000000002@newsletter', fromMe: false, id: 'n-1' }, messageTimestamp: stamp(4), message: { conversation: 'un canal' } }
];
const eventsOf = (name) => realtime.__events.filter((e) => e.event === name);

async function setup({ history = true } = {}) {
  const org = await createOrganization(prisma, { slug: `silent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` });
  if (history) await prisma.organizationSettings.update({ where: { organizationId: org.id }, data: { syncMessageHistoryEnabled: true } });
  return org;
}

test('el historial entra en silencio: un solo aviso por tanda, sin notificaciones, webhooks ni "no leídos"', async () => {
  const org = await setup();
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner-${Date.now()}@silent.test`, role: 'OWNER' });
  // El usuario existía antes de esos mensajes: sin el arreglo, todos contaban como no leídos.
  await prisma.user.update({ where: { id: owner.id }, data: { createdAt: new Date(1600000000000) } });
  const batch = [...noise, ...Array.from({ length: 6 }, (_, i) => person(`h-${i}`, 10 + i, i < 3 ? '595991000777' : '595991000888'))];

  await whatsapp.ingestMessages(org.id, sock(), batch, true);

  expect(await prisma.message.count({ where: { imported: true } })).toBe(6); // grupos, estados, canales y vacíos no entran
  expect(await prisma.conversation.count()).toBe(2);
  expect(eventsOf('message:new')).toHaveLength(0);
  expect(eventsOf('conversation:new')).toHaveLength(0);
  expect(eventsOf('conversation:updated')).toHaveLength(0);
  expect(eventsOf('sync:history')).toEqual([{ organizationId: org.id, event: 'sync:history', payload: { stored: 6, conversations: 2 } }]);
  expect(webhook).not.toHaveBeenCalled();
  const s = await loginAgent(app, owner.email);
  const inbox = (await s.agent.get('/api/org/conversations')).body.conversations;
  expect(inbox.map((c) => c.unreadCount)).toEqual([0, 0]);
  expect((await s.agent.get('/api/org/conversations/unread-summary')).body).toMatchObject({ conversations: 0, messages: 0 });

  // Un mensaje EN VIVO sí avisa, sí dispara el webhook y sí queda como no leído.
  await whatsapp.ingestMessages(org.id, sock(), [{ ...person('live-1', 0), messageTimestamp: Math.floor(Date.now() / 1000) }], false);
  expect(eventsOf('message:new')).toHaveLength(1);
  expect(webhook).toHaveBeenCalledTimes(1);
  expect((await s.agent.get('/api/org/conversations')).body.conversations.map((c) => c.unreadCount).sort()).toEqual([0, 1]);
});

test('volver a vincular reenvía todo el historial: lo ya guardado no se duplica, no avisa y no abre otro trabajo', async () => {
  const org = await setup();
  const batch = Array.from({ length: 40 }, (_, i) => person(`r-${i}`, i, i % 2 ? '595991000777' : '595991000888', i % 3 === 0));
  await whatsapp.ingestMessages(org.id, sock(), batch, true);
  expect(await prisma.message.count()).toBe(40);
  const jobs = await prisma.whatsappSyncJob.count({ where: { organizationId: org.id, type: 'message_history' } });
  realtime.__events.length = 0;
  const lookups = jest.spyOn(prisma.message, 'findFirst');

  const started = Date.now();
  await whatsapp.ingestMessages(org.id, sock(), [...batch, ...noise], true);
  expect(await prisma.message.count()).toBe(40);
  expect(lookups).not.toHaveBeenCalled(); // se descartan por tanda, sin una consulta por mensaje
  expect(Date.now() - started).toBeLessThan(1500); // y sin la pausa de la importación
  expect(eventsOf('sync:history')).toHaveLength(0);
  expect(await prisma.whatsappSyncJob.count({ where: { organizationId: org.id, type: 'message_history' } })).toBe(jobs);

  // Con algunos nuevos mezclados, solo entran esos.
  await whatsapp.ingestMessages(org.id, sock(), [...batch.slice(0, 10), person('nuevo-1', 100), person('nuevo-2', 101)], true);
  expect(await prisma.message.count()).toBe(42);
  expect(eventsOf('sync:history')[0].payload).toEqual({ stored: 2, conversations: 1 });
});

test('la importación va de a poco (pausa entre mensajes) y sin autorización no se guarda nada', async () => {
  const org = await setup();
  const started = Date.now();
  await whatsapp.ingestMessages(org.id, sock(), Array.from({ length: 12 }, (_, i) => person(`pace-${i}`, i)), true);
  expect(Date.now() - started).toBeGreaterThanOrEqual(11 * 25); // 25 ms entre uno y otro en esta prueba
  expect(await prisma.message.count()).toBe(12);

  const off = await setup({ history: false });
  realtime.__events.length = 0;
  await whatsapp.ingestMessages(off.id, sock(), Array.from({ length: 5 }, (_, i) => person(`off-${i}`, i, '595991000999')), true);
  expect(await prisma.message.count({ where: { conversation: { organizationId: off.id } } })).toBe(0);
  expect(await prisma.contact.count({ where: { organizationId: off.id } })).toBe(0);
  expect(realtime.__events.filter((e) => e.organizationId === off.id)).toHaveLength(0);
});
