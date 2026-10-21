// Transferencias de chats internos (a un compañero o a un área) e Historial de chats internos.
const os = require('os');
const path = require('path');
process.env.STORAGE_ROOT = path.join(os.tmpdir(), `niro-internal-transfers-${process.pid}`);
jest.mock('../src/lib/realtime', () => ({ ...jest.requireActual('../src/lib/realtime'), emitToUser: jest.fn(), isUserOnline: jest.fn(() => false) }));
const realtime = require('../src/lib/realtime');
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');

afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); realtime.emitToUser.mockClear(); });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
let seq = 0;
async function team() {
  seq += 1;
  const org = await createOrganization(prisma, { slug: `it-${seq}-${Date.now()}` });
  await prisma.organization.update({ where: { id: org.id }, data: { trialEndsAt: new Date(Date.now() + 3600000) } });
  const mk = (name, role = 'AGENT') => createUser(prisma, { organizationId: org.id, email: `${name}${seq}@it.test`, role });
  const [owner, ana, beto, carla, dani] = await Promise.all([mk('owner', 'OWNER'), mk('ana'), mk('beto'), mk('carla'), mk('dani')]);
  const ventas = await prisma.department.create({ data: { organizationId: org.id, name: 'Ventas', members: { create: [{ userId: carla.id }, { userId: dani.id }] } } });
  // Sesión solo de quien usa cada prueba (el límite de intentos de login cuenta todas las del archivo).
  const sessions = new Map();
  const as = async (u) => { if (!sessions.has(u.id)) sessions.set(u.id, await loginAgent(app, u.email)); return sessions.get(u.id); };
  return { org, ventas, owner, ana, beto, carla, dani, as };
}
const post = (s, url, body = {}) => s.agent.post(url).set('X-CSRF-Token', s.csrfToken).send(body);
const send = (s, userId, content) => post(s, `/api/org/internal-chat/${userId}/messages`, { content });
const transfer = (s, userId, body) => post(s, `/api/org/internal-chat/${userId}/transfer`, body);
const photo = (s, userId) => s.agent.post(`/api/org/internal-chat/${userId}/attachments`).set('X-CSRF-Token', s.csrfToken).attach('file', PNG, { filename: 'precio.png', contentType: 'image/png' });

describe('Transferir un chat interno', () => {
  test('a un compañero: lo acepta y la conversación sigue entre ellos con el historial anterior', async () => {
    const { ana, beto, carla, as } = await team();
    await send((await as(ana)), beto.id, '¿Cuánto sale el cemento por mayor?');
    const before = await photo((await as(ana)), beto.id);
    const made = await transfer((await as(beto)), ana.id, { toUserId: carla.id, note: 'Carla maneja los precios' });
    expect(made.status).toBe(201);
    expect(made.body.transfer).toMatchObject({ status: 'pending', from: { id: beto.id }, requester: { id: ana.id }, to: { id: carla.id }, note: 'Carla maneja los precios' });
    expect(realtime.emitToUser).toHaveBeenCalledWith(carla.id, 'internal:transfer', expect.objectContaining({ action: 'created' }));
    expect((await transfer((await as(beto)), ana.id, { toUserId: carla.id })).status).toBe(409); // ya hay una pendiente

    const pending = await (await as(carla)).agent.get('/api/org/internal-chat/transfers/pending');
    expect(pending.body.transfers.map((t) => t.id)).toEqual([made.body.transfer.id]);
    const history = await (await as(carla)).agent.get(`/api/org/internal-chat/transfers/${made.body.transfer.id}/history`);
    expect(history.body.messages.map((m) => m.content)).toContain('¿Cuánto sale el cemento por mayor?');
    // Mientras la tiene pendiente ya puede abrir los adjuntos de antes de la transferencia.
    expect((await (await as(carla)).agent.get(`/api/org/internal-chat/attachments/${before.body.message.attachment.id}`)).status).toBe(200);

    expect((await post((await as(ana)), `/api/org/internal-chat/transfers/${made.body.transfer.id}/accept`)).status).toBe(403);
    const accepted = await post((await as(carla)), `/api/org/internal-chat/transfers/${made.body.transfer.id}/accept`);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ peerId: ana.id, transfer: { status: 'accepted', acceptedBy: { id: carla.id } } });
    expect((await post((await as(carla)), `/api/org/internal-chat/transfers/${made.body.transfer.id}/accept`)).status).toBe(409);

    // Ana ↔ Carla: arranca con la tarjeta de transferencia firmada por Beto.
    const followUp = await (await as(carla)).agent.get(`/api/org/internal-chat/${ana.id}/messages`);
    expect(followUp.body.messages[0]).toMatchObject({ kind: 'transfer', senderUserId: beto.id, transfer: { status: 'accepted', note: 'Carla maneja los precios' } });
    // Ana ↔ Beto: queda registrado.
    const source = await (await as(ana)).agent.get(`/api/org/internal-chat/${beto.id}/messages`);
    const events = source.body.messages.filter((m) => m.kind === 'event').map((m) => m.content);
    expect(events[0]).toMatch(/transfirió esta conversación a .*Nota: Carla maneja los precios/);
    expect(events[1]).toMatch(/aceptó la transferencia/);
    // Lo que Ana le mande a Beto después de la transferencia no lo ve Carla.
    const after = await photo((await as(ana)), beto.id);
    expect((await (await as(carla)).agent.get(`/api/org/internal-chat/attachments/${after.body.message.attachment.id}`)).status).toBe(404);
  });

  test('rechazar vuelve a quien transfirió; cancelar la anula; sin permiso no se transfiere', async () => {
    const { ana, beto, carla, as } = await team();
    await send((await as(ana)), beto.id, 'Hola');
    const first = await transfer((await as(beto)), ana.id, { toUserId: carla.id });
    const rejected = await post((await as(carla)), `/api/org/internal-chat/transfers/${first.body.transfer.id}/reject`, { reason: 'Estoy con otro cliente' });
    expect(rejected.body.transfer.status).toBe('rejected');
    const events = (await (await as(beto)).agent.get(`/api/org/internal-chat/${ana.id}/messages`)).body.messages.filter((m) => m.kind === 'event');
    expect(events.pop().content).toMatch(/rechazó la transferencia: Estoy con otro cliente/);

    const second = await transfer((await as(beto)), ana.id, { toUserId: carla.id });
    expect(second.status).toBe(201);
    expect((await post((await as(carla)), `/api/org/internal-chat/transfers/${second.body.transfer.id}/cancel`)).status).toBe(409); // solo quien la hizo
    expect((await post((await as(beto)), `/api/org/internal-chat/transfers/${second.body.transfer.id}/cancel`)).body.transfer.status).toBe('cancelled');
    expect((await post((await as(carla)), `/api/org/internal-chat/transfers/${second.body.transfer.id}/accept`)).status).toBe(409);

    expect((await transfer((await as(beto)), ana.id, { toUserId: ana.id })).status).toBe(400); // ya es parte del chat
    expect((await transfer((await as(beto)), carla.id, { toUserId: ana.id })).status).toBe(404); // con Carla no hay chat
    await prisma.user.update({ where: { id: beto.id }, data: { permissions: { transferChats: false } } });
    const asBeto = await loginAgent(app, beto.email);
    expect((await transfer(asBeto, ana.id, { toUserId: carla.id })).status).toBe(403);
  });

  test('a un área: les aparece a todos y la toma una sola persona', async () => {
    const { ana, beto, carla, dani, ventas, as } = await team();
    await send((await as(ana)), beto.id, 'Necesito una cotización');
    const made = await transfer((await as(beto)), ana.id, { departmentId: ventas.id, note: 'Cotización grande' });
    expect(made.body.transfer).toMatchObject({ department: { id: ventas.id, name: 'Ventas' }, to: null });
    expect(realtime.emitToUser).toHaveBeenCalledWith(carla.id, 'internal:transfer', expect.anything());
    expect(realtime.emitToUser).toHaveBeenCalledWith(dani.id, 'internal:transfer', expect.anything());
    expect((await (await as(carla)).agent.get('/api/org/internal-chat/transfers/pending')).body.transfers).toHaveLength(1);
    expect((await (await as(dani)).agent.get('/api/org/internal-chat/transfers/pending')).body.transfers).toHaveLength(1);
    expect((await post((await as(carla)), `/api/org/internal-chat/transfers/${made.body.transfer.id}/reject`)).status).toBe(403);

    const [first, second] = await Promise.all([
      post((await as(dani)), `/api/org/internal-chat/transfers/${made.body.transfer.id}/accept`),
      post((await as(carla)), `/api/org/internal-chat/transfers/${made.body.transfer.id}/accept`)
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 409]);
    expect((await (await as(carla)).agent.get('/api/org/internal-chat/transfers/pending')).body.transfers).toHaveLength(0);

    // Área sin otras personas activas: no se puede.
    const vacia = await prisma.department.create({ data: { organizationId: ventas.organizationId, name: 'Vacía', members: { create: [{ userId: beto.id }] } } });
    await send((await as(beto)), carla.id, 'hola');
    expect((await transfer((await as(beto)), carla.id, { departmentId: vacia.id })).status).toBe(409);
  });
});

describe('Historial de chats internos', () => {
  test('la administración ve todas las conversaciones; cada agente, solo las suyas', async () => {
    const { owner, ana, beto, carla, dani, as } = await team();
    await send((await as(ana)), beto.id, 'Pedido urgente de Luque');
    await send((await as(carla)), dani.id, 'Turno de mañana');
    const made = await transfer((await as(beto)), ana.id, { toUserId: carla.id });
    await post((await as(carla)), `/api/org/internal-chat/transfers/${made.body.transfer.id}/accept`);

    const all = await (await as(owner)).agent.get('/api/org/internal-chat/history');
    expect(all.status).toBe(200);
    expect(all.body.total).toBe(3); // Ana–Beto, Carla–Dani, Ana–Carla
    expect(all.body.summary).toMatchObject({ conversations: 3, messages: 2, transfers: 1 });
    const anaBeto = all.body.threads.find((t) => t.members.some((m) => m.id === beto.id));
    expect(anaBeto.transferCount).toBe(1);

    const search = await (await as(owner)).agent.get('/api/org/internal-chat/history?q=luque');
    expect(search.body.total).toBe(1);
    const byPerson = await (await as(owner)).agent.get(`/api/org/internal-chat/history?userId=${dani.id}`);
    expect(byPerson.body.total).toBe(1);

    const mine = await (await as(dani)).agent.get('/api/org/internal-chat/history');
    expect(mine.body.total).toBe(1);
    expect((await (await as(dani)).agent.get(`/api/org/internal-chat/history/${anaBeto.id}`)).status).toBe(404);
    const detail = await (await as(owner)).agent.get(`/api/org/internal-chat/history/${anaBeto.id}`);
    expect(detail.body.messages.map((m) => m.kind)).toEqual(['message', 'event', 'event']);
  });
});
