// Chat interno entre usuarios de la misma empresa (pestaña "Internas" del Inbox).
const os = require('os');
const path = require('path');
process.env.STORAGE_ROOT = path.join(os.tmpdir(), `niro-internal-chat-${process.pid}`);
jest.mock('../src/lib/realtime', () => ({ ...jest.requireActual('../src/lib/realtime'), emitToUser: jest.fn(), isUserOnline: jest.fn(() => false) }));
const realtime = require('../src/lib/realtime');
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');

afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); realtime.emitToUser.mockClear(); realtime.isUserOnline.mockReset().mockReturnValue(false); });

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const upload = (s, userId, file, fields = {}) => {
  let req = s.agent.post(`/api/org/internal-chat/${userId}/attachments`).set('X-CSRF-Token', s.csrfToken);
  for (const [key, value] of Object.entries(fields)) req = req.field(key, value);
  return req.attach('file', file.buffer, { filename: file.name, contentType: file.type });
};
const react = (s, messageId, emoji) => s.agent.post(`/api/org/internal-chat/messages/${messageId}/reactions`).set('X-CSRF-Token', s.csrfToken).send({ emoji });

let seq = 0;
async function team() {
  seq += 1;
  const org = await createOrganization(prisma, { slug: `ic-${seq}-${Date.now()}` });
  await prisma.organization.update({ where: { id: org.id }, data: { trialEndsAt: new Date(Date.now() + 3600000) } });
  const owner = await createUser(prisma, { organizationId: org.id, email: `o${seq}@ic.test`, role: 'OWNER' });
  const ana = await createUser(prisma, { organizationId: org.id, email: `ana${seq}@ic.test`, role: 'AGENT' });
  const beto = await createUser(prisma, { organizationId: org.id, email: `beto${seq}@ic.test`, role: 'AGENT' });
  return { org, owner, ana, beto, asAna: await loginAgent(app, ana.email), asBeto: await loginAgent(app, beto.email) };
}
const send = (s, userId, content) => s.agent.post(`/api/org/internal-chat/${userId}/messages`).set('X-CSRF-Token', s.csrfToken).send({ content });

describe('Chat interno entre agentes', () => {
  test('un agente le escribe a otro: llega en tiempo real, queda sin leer y se marca leído', async () => {
    const { ana, beto, owner, asAna, asBeto } = await team();
    const sent = await send(asAna, beto.id, '  Hola Beto, ¿podés tomar el chat de Pedro?\r\nGracias  ');
    expect(sent.status).toBe(201);
    expect(sent.body.message.content).toBe('Hola Beto, ¿podés tomar el chat de Pedro?\nGracias');
    expect(realtime.emitToUser).toHaveBeenCalledWith(beto.id, 'internal:message', expect.objectContaining({ recipientId: beto.id }));
    expect(realtime.emitToUser).toHaveBeenCalledWith(ana.id, 'internal:message', expect.anything());

    const betoList = await asBeto.agent.get('/api/org/internal-chat');
    expect(betoList.status).toBe(200);
    expect(betoList.body.unreadTotal).toBe(1);
    expect(betoList.body.colleagues[0]).toMatchObject({ user: { id: ana.id }, unread: 1, lastMessage: { senderUserId: ana.id } });
    // El resto del equipo aparece igual (sin chat todavía), para poder escribirle.
    expect(betoList.body.colleagues.map((c) => c.user.id)).toEqual(expect.arrayContaining([ana.id, owner.id]));

    const anaList = await asAna.agent.get('/api/org/internal-chat');
    expect(anaList.body.colleagues.find((c) => c.user.id === beto.id).unread).toBe(0);

    await send(asBeto, ana.id, 'Dale, lo tomo');
    const history = await asBeto.agent.get(`/api/org/internal-chat/${ana.id}/messages`);
    expect(history.body.messages.map((m) => m.content)).toEqual(['Hola Beto, ¿podés tomar el chat de Pedro?\nGracias', 'Dale, lo tomo']);

    expect((await asBeto.agent.get('/api/org/internal-chat')).body.unreadTotal).toBe(0); // responder marca leído
    expect((await asAna.agent.get('/api/org/internal-chat')).body.unreadTotal).toBe(1);
    const read = await asAna.agent.post(`/api/org/internal-chat/${beto.id}/read`).set('X-CSRF-Token', asAna.csrfToken).send({});
    expect(read.status).toBe(200);
    expect((await asAna.agent.get('/api/org/internal-chat')).body.unreadTotal).toBe(0);
  });

  test('no se puede escribir a otra empresa, a uno mismo, a un desactivado ni mandar vacío', async () => {
    const a = await team();
    const b = await team();
    expect((await send(a.asAna, b.beto.id, 'hola')).status).toBe(404);
    expect((await a.asAna.agent.get(`/api/org/internal-chat/${b.beto.id}/messages`)).status).toBe(404);
    expect((await send(a.asAna, a.ana.id, 'hola')).status).toBe(400);
    expect((await send(a.asAna, a.beto.id, '   ')).status).toBe(400);
    await prisma.user.update({ where: { id: a.beto.id }, data: { active: false } });
    expect((await send(a.asAna, a.beto.id, 'hola')).status).toBe(409);
    // Desactivado y sin historial: no aparece en la lista.
    expect((await a.asAna.agent.get('/api/org/internal-chat')).body.colleagues.map((c) => c.user.id)).not.toContain(a.beto.id);
  });

  test('un solo hilo por pareja aunque los dos escriban a la vez, y el historial se pagina', async () => {
    const { ana, beto, asAna, asBeto } = await team();
    await Promise.all([send(asAna, beto.id, 'uno'), send(asBeto, ana.id, 'dos')]);
    expect(await prisma.internalThread.count()).toBe(1);
    for (const text of ['tres', 'cuatro', 'cinco']) await send(asAna, beto.id, text);

    const last = await asBeto.agent.get(`/api/org/internal-chat/${ana.id}/messages?limit=2`);
    expect(last.body.messages.map((m) => m.content)).toEqual(['cuatro', 'cinco']);
    expect(last.body.hasMore).toBe(true);
    const older = await asBeto.agent.get(`/api/org/internal-chat/${ana.id}/messages?limit=10&before=${encodeURIComponent(last.body.messages[0].createdAt)}`);
    expect(older.body.messages).toHaveLength(3);
    expect(older.body.hasMore).toBe(false);
  });

  test('fotos, documentos y notas de voz: los abren las dos personas del chat y la administración, no otros agentes', async () => {
    const { org, ana, beto, asAna, asBeto, owner } = await team();
    const photo = await upload(asAna, beto.id, { buffer: PNG, name: 'stock.png', type: 'image/png' }, { content: 'Mirá el stock' });
    expect(photo.status).toBe(201);
    expect(photo.body.message).toMatchObject({ content: 'Mirá el stock', voice: false, attachment: { fileName: 'stock.png', mimeType: 'image/png' } });
    const voice = await upload(asBeto, ana.id, { buffer: Buffer.from('audio'), name: 'nota.webm', type: 'audio/webm' }, { ptt: 'true' });
    expect(voice.status).toBe(201);
    expect(voice.body.message).toMatchObject({ content: '', voice: true, attachment: { mimeType: 'audio/webm' } });
    expect((await upload(asAna, beto.id, { buffer: Buffer.from('MZ'), name: 'virus.exe', type: 'application/x-msdownload' })).status).toBeGreaterThanOrEqual(400);

    const file = await asBeto.agent.get(`/api/org/internal-chat/attachments/${photo.body.message.attachment.id}`);
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toContain('image/png');
    const asOwner = await loginAgent(app, owner.email); // administración: lo ve desde el Historial
    expect((await asOwner.agent.get(`/api/org/internal-chat/attachments/${photo.body.message.attachment.id}`)).status).toBe(200);
    const carla = await createUser(prisma, { organizationId: org.id, email: `carla${seq}@ic.test`, role: 'AGENT' });
    const asCarla = await loginAgent(app, carla.email);
    expect((await asCarla.agent.get(`/api/org/internal-chat/attachments/${photo.body.message.attachment.id}`)).status).toBe(404);

    const media = await asAna.agent.get(`/api/org/internal-chat/${beto.id}/media`);
    expect(media.body.items.map((i) => i.mimeType)).toEqual(['audio/webm', 'image/png']);
    const list = await asBeto.agent.get('/api/org/internal-chat');
    expect(list.body.colleagues[0].lastMessage.attachment.mimeType).toBe('audio/webm');
  });

  test('reacciones: una por persona, se cambian o se quitan y les llegan a los dos', async () => {
    const { ana, beto, owner, asAna, asBeto } = await team();
    const sent = await send(asAna, beto.id, '¿Cerramos el pedido?');
    const id = sent.body.message.id;
    realtime.emitToUser.mockClear();
    const liked = await react(asBeto, id, '👍');
    expect(liked.status).toBe(200);
    expect(liked.body.message.reactions).toEqual([{ userId: beto.id, emoji: '👍' }]);
    expect(realtime.emitToUser).toHaveBeenCalledWith(ana.id, 'internal:updated', expect.anything());
    expect(realtime.emitToUser).toHaveBeenCalledWith(beto.id, 'internal:updated', expect.anything());
    await react(asAna, id, '🙏');
    expect((await react(asBeto, id, '❤️')).body.message.reactions).toEqual([{ userId: ana.id, emoji: '🙏' }, { userId: beto.id, emoji: '❤️' }]);
    expect((await react(asBeto, id, null)).body.message.reactions).toEqual([{ userId: ana.id, emoji: '🙏' }]);
    const asOwner = await loginAgent(app, owner.email);
    expect((await react(asOwner, id, '👍')).status).toBe(404); // no es parte de ese chat
  });

  test('tildes: enviado, entregado cuando el otro tiene la app abierta y visto al abrir el chat', async () => {
    const { ana, beto, asAna, asBeto } = await team();
    // Beto sin la app abierta: queda ✓ (enviado).
    const first = await send(asAna, beto.id, 'Hola');
    expect(first.body.receipt).toMatchObject({ userId: beto.id, deliveredAt: null, readAt: null });
    // Beto abre la app (lista): le llegó, y Ana recibe el aviso para pintar ✓✓ gris.
    realtime.emitToUser.mockClear();
    await asBeto.agent.get('/api/org/internal-chat');
    expect(realtime.emitToUser).toHaveBeenCalledWith(ana.id, 'internal:receipt', expect.objectContaining({ userId: beto.id, deliveredAt: expect.any(Date), readAt: null }));
    // Con Beto en línea, el próximo mensaje ya sale entregado.
    realtime.isUserOnline.mockImplementation((_org, userId) => userId === beto.id);
    const second = await send(asAna, beto.id, '¿Estás?');
    expect(second.body.receipt.deliveredAt).not.toBeNull();
    // Beto abre el chat: ✓✓ azul para Ana.
    realtime.emitToUser.mockClear();
    await asBeto.agent.post(`/api/org/internal-chat/${ana.id}/read`).set('X-CSRF-Token', asBeto.csrfToken).send({});
    expect(realtime.emitToUser).toHaveBeenCalledWith(ana.id, 'internal:receipt', expect.objectContaining({ userId: beto.id, readAt: expect.any(Date) }));
    const history = await asAna.agent.get(`/api/org/internal-chat/${beto.id}/messages`);
    expect(new Date(history.body.receipt.readAt).getTime()).toBeGreaterThanOrEqual(new Date(second.body.message.createdAt).getTime());
  });
});
