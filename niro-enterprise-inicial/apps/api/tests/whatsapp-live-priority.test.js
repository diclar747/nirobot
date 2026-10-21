// Al vincular un teléfono, WhatsApp manda miles de mensajes viejos. Lo que llega EN VIVO no puede esperar detrás de
// esa importación: tiene que entrar enseguida, y el historial seguir después sin perderse ni duplicarse.
process.env.WHATSAPP_HISTORY_PACE_MS = '0'; // la pausa del historial se prueba aparte
const { prisma, resetDb } = require('./helpers/testApp');
const { createOrganization } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');

beforeEach(resetDb);
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });

const sock = () => ({ profilePictureUrl: jest.fn().mockResolvedValue(null) });
const old = (i, phone = '595991000444') => ({ key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: i % 2 === 1, id: `old-${phone}-${i}` }, pushName: 'Cliente', messageTimestamp: 1700000000 + i, message: { conversation: `mensaje viejo ${i}` } });
const live = (id, body, phone = '595991000444') => ({ key: { remoteJid: `${phone}@s.whatsapp.net`, fromMe: false, id }, pushName: 'Cliente', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: body } });

test('un mensaje en vivo pasa antes que el historial que se está importando, y el historial termina completo', async () => {
  const org = await createOrganization(prisma, { slug: `prio-${Date.now()}` });
  await prisma.organizationSettings.update({ where: { organizationId: org.id }, data: { syncMessageHistoryEnabled: true } });
  const s = sock();
  const TOTAL = 40; // por tanda: alcanza para ver la prioridad sin acercarse al límite de tiempo de la prueba

  // Dos tandas de historial ya en cola (como al vincular) y, mientras se importan, llegan mensajes nuevos.
  const first = whatsapp.ingestMessages(org.id, s, Array.from({ length: TOTAL }, (_, i) => old(i)), true);
  const second = whatsapp.ingestMessages(org.id, s, Array.from({ length: TOTAL }, (_, i) => old(TOTAL + i)), true);
  await whatsapp.ingestMessages(org.id, s, [live('live-1', 'hola, ¿están?')], false);
  const importedWhenLiveArrived = await prisma.message.count({ where: { imported: true } });
  expect(await prisma.message.count({ where: { waMessageId: 'live-1' } })).toBe(1);
  expect(importedWhenLiveArrived).toBeLessThan(10); // no esperó a los 80 del historial

  // Otro en vivo, de otro contacto, también pasa mientras sigue la importación.
  await whatsapp.ingestMessages(org.id, s, [live('live-2', 'buenas', '595991000555')], false);
  expect(await prisma.message.count({ where: { imported: true } })).toBeLessThan(TOTAL * 2);

  // El historial sigue donde quedó: completo, sin duplicados, y en un solo chat por contacto.
  await Promise.all([first, second]);
  expect(await prisma.message.count({ where: { imported: true } })).toBe(TOTAL * 2);
  expect(await prisma.message.count()).toBe(TOTAL * 2 + 2);
  expect(await prisma.conversation.count()).toBe(2);
  expect(await prisma.contact.count()).toBe(2);
});

test('las tandas del mismo tipo conservan su orden y una tanda rota no traba la cola', async () => {
  const org = await createOrganization(prisma, { slug: `prio-order-${Date.now()}` });
  const s = sock();
  const a = whatsapp.ingestMessages(org.id, s, [live('a-1', 'uno'), live('a-2', 'dos')], false);
  const broken = whatsapp.ingestMessages(org.id, s, [null, { key: null }, live('b-1', 'tres')], false);
  const c = whatsapp.ingestMessages(org.id, s, [live('c-1', 'cuatro')], false);
  await Promise.all([a, broken, c]);
  const stored = await prisma.message.findMany({ orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], select: { waMessageId: true } });
  expect(stored.map((m) => m.waMessageId)).toEqual(['a-1', 'a-2', 'b-1', 'c-1']);
  // La cola quedó libre: un mensaje posterior entra normalmente.
  await whatsapp.ingestMessages(org.id, s, [live('d-1', 'cinco')], false);
  expect(await prisma.message.count()).toBe(5);
});
