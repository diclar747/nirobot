const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');
const notifications = require('../src/lib/crmNotifications');

// Tableros del CRM: etapas y mensajes propios, aviso al contacto cuando su tarjeta cambia de etapa, y limpieza
// con archivo. Las pruebas siguen los criterios de aceptación de la mejora.
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => {
  await resetDb();
  sessions.clear();
  connected = true;
  sendText = jest.spyOn(whatsapp, 'sendText').mockImplementation(async () => `WA-${++waSeq}`);
  jest.spyOn(whatsapp, 'getStatus').mockImplementation(() => (connected ? { status: 'connected', phone: '595980000000' } : { status: 'disconnected', phone: null }));
});
afterEach(() => jest.restoreAllMocks());

const DAY = 24 * 3600 * 1000;
let seq = 0;
let waSeq = 0;
let connected = true;
let sendText;
const sessions = new Map();
async function as(user) {
  if (!sessions.has(user.email)) sessions.set(user.email, await loginAgent(app, user.email));
  return sessions.get(user.email);
}
const post = (s, url, body) => s.agent.post(url).set('X-CSRF-Token', s.csrfToken).send(body || {});
const patch = (s, url, body) => s.agent.patch(url).set('X-CSRF-Token', s.csrfToken).send(body || {});

async function mkOrg(name = 'Pizzería Don Luis') {
  seq += 1;
  const org = await createOrganization(prisma, { slug: `crm-${Date.now()}-${seq}`, name });
  await prisma.organization.update({ where: { id: org.id }, data: { paidUntil: new Date(Date.now() + 20 * DAY) } });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner${seq}@crm.test`, role: 'OWNER' });
  return { org, owner };
}
async function mkContact(org, { name = 'María González', phone = null } = {}) {
  seq += 1;
  return prisma.contact.create({ data: { organizationId: org.id, name, phone: phone === null ? `59598${1000000 + seq}` : phone } });
}
// Tablero "Pedidos" con avisos prendidos (general, tablero y etapas) y los mensajes del ejemplo de comidas.
async function pedidos(s, org, { on = true } = {}) {
  const board = (await post(s, '/api/org/crm/boards', { name: 'Pedidos', stages: ['Recibido', 'En cocina', 'Listo', 'En camino', 'Entregado'] })).body.board;
  const stage = (label) => board.stages.find((x) => x.name === label);
  const templates = {
    'En cocina': 'Hola, {nombre_cliente} 👋 Tu pedido #{numero_pedido} ya está en preparación. Te avisaremos cuando esté listo.',
    Listo: '¡Tu pedido #{numero_pedido} está listo, {nombre_cliente}! 🍽️ Ya podés pasar a retirarlo.',
    'En camino': '🛵 Tu pedido #{numero_pedido} está en camino. ¡Gracias por elegir {nombre_negocio}!'
  };
  for (const [label, messageTemplate] of Object.entries(templates)) {
    const res = await patch(s, `/api/org/crm/stages/${stage(label).id}`, { messageTemplate, notifyEnabled: true });
    if (res.status !== 200) throw new Error(`etapa ${label}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  if (on) {
    await patch(s, `/api/org/crm/boards/${board.id}`, { notifyEnabled: true });
    await patch(s, '/api/org/settings', { crmNotificationsEnabled: true });
  }
  return { board, stage };
}
async function cardWithOrder(s, org, board, stage, contactData = {}) {
  const contact = await mkContact(org, contactData);
  const order = await prisma.order.create({ data: { organizationId: org.id, contactId: contact.id, items: { create: [{ name: 'Pizza muzzarella', quantity: 1, unitPrice: 45000 }] } } });
  const created = await post(s, `/api/org/crm/boards/${board.id}/cards`, { contactId: contact.id, stageId: stage('Recibido').id, orderId: order.id });
  if (created.status !== 201) throw new Error(`tarjeta: ${created.status} ${JSON.stringify(created.body)}`);
  return { contact, order, card: created.body.card, number: order.id.slice(-6).toUpperCase() };
}
let moveSeq = 0;
const move = (s, cardId, stageId, moveId = `mv-${++moveSeq}`) => post(s, `/api/org/crm/cards/${cardId}/move`, { stageId, moveId });
const drain = (org) => notifications.process(org.id);
const history = async (s, query) => (await s.agent.get(`/api/org/crm/notifications?${query}`)).body.notifications;

describe('tableros, etapas y mensajes propios de cada negocio', () => {
  test('el embudo de ventas viene armado; se crean tableros y se renombran etapas sin enviar nada', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const first = (await s.agent.get('/api/org/crm/boards')).body;
    expect(first.boards).toHaveLength(1);
    expect(first.boards[0]).toMatchObject({ kind: 'funnel', name: 'Embudo de ventas', notifyEnabled: false });
    expect(first.boards[0].stages.map((x) => x.systemKey)).toEqual(['abiertas', 'pendientes', 'clientes', 'interesados', 'cerradas']);
    expect(first.notifications).toMatchObject({ enabled: false, account: { connected: true, phone: '+595980000000' } }); // apagadas al inicio
    expect(first.notifications.variables.map((v) => v.key)).toEqual(['nombre_cliente', 'nombre_tablero', 'etapa_anterior', 'etapa_actual', 'numero_pedido', 'nombre_negocio']);
    expect(first.canManage).toBe(true);

    expect((await post(s, '/api/org/crm/boards', { name: 'Ventas', stages: ['Solo una'] })).status).toBe(400);
    expect((await post(s, '/api/org/crm/boards', { name: 'Ventas', stages: ['Nuevo', 'nuevo'] })).status).toBe(400);
    const { board, stage } = await pedidos(s, org);
    expect(board.stages.map((x) => x.name)).toEqual(['Recibido', 'En cocina', 'Listo', 'En camino', 'Entregado']);
    const { card } = await cardWithOrder(s, org, board, stage);

    // Renombrar el tablero o una etapa, agregar etapas y reordenarlas no avisa a nadie.
    expect((await patch(s, `/api/org/crm/boards/${board.id}`, { name: 'Pedidos del local' })).body.board.name).toBe('Pedidos del local');
    expect((await patch(s, `/api/org/crm/stages/${stage('Recibido').id}`, { name: 'Pedido recibido', color: '#10B981' })).body.stage).toMatchObject({ name: 'Pedido recibido', color: '#10b981' });
    expect((await patch(s, `/api/org/crm/stages/${stage('Listo').id}`, { name: 'En cocina' })).status).toBe(409);
    const extra = await post(s, `/api/org/crm/boards/${board.id}/stages`, { name: 'Cancelado' });
    expect(extra.status).toBe(201);
    const order = [...board.stages.map((x) => x.id).reverse(), extra.body.stage.id];
    expect((await post(s, `/api/org/crm/boards/${board.id}/stages/reorder`, { stageIds: order })).body.board.stages[0].name).toBe('Entregado');
    await drain(org);
    expect(sendText).not.toHaveBeenCalled();
    expect(await prisma.crmStageNotification.count()).toBe(0);
    expect((await s.agent.get(`/api/org/crm/boards/${board.id}/cards`)).body.cards[0]).toMatchObject({ id: card.id, stageName: 'Pedido recibido' });

    // Una etapa con tarjetas no se borra; una vacía sí. El embudo no se toca.
    expect((await s.agent.delete(`/api/org/crm/stages/${stage('Recibido').id}`).set('X-CSRF-Token', s.csrfToken)).status).toBe(409);
    expect((await s.agent.delete(`/api/org/crm/stages/${extra.body.stage.id}`).set('X-CSRF-Token', s.csrfToken)).status).toBe(200);
    expect((await s.agent.delete(`/api/org/crm/boards/${first.boards[0].id}`).set('X-CSRF-Token', s.csrfToken)).status).toBe(409);
    expect((await post(s, `/api/org/crm/boards/${first.boards[0].id}/stages`, { name: 'Otra' })).status).toBe(409);
    // No se puede prender un aviso sin mensaje, ni con una variable que no existe.
    expect((await patch(s, `/api/org/crm/stages/${stage('Entregado').id}`, { notifyEnabled: true })).status).toBe(400);
    expect((await patch(s, `/api/org/crm/stages/${stage('Entregado').id}`, { notifyEnabled: true, messageTemplate: 'Gracias {cliente}' })).status).toBe(400);
    const preview = await post(s, `/api/org/crm/stages/${stage('Listo').id}/preview`, { template: '¡Listo, {nombre_cliente}! Pedido #{numero_pedido} de {nombre_negocio}' });
    expect(preview.body).toMatchObject({ text: '¡Listo, María González! Pedido #A1B2C3 de Pizzería Don Luis', usesOrder: true, problem: null });
  });
});

describe('aviso al cambiar de etapa', () => {
  test('de «En cocina» a «Listo»: el mensaje correcto, al contacto correcto, en su conversación y en el historial', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    const a = await cardWithOrder(s, org, board, stage, { name: 'María González', phone: '595981111111' });
    const b = await cardWithOrder(s, org, board, stage, { name: 'Pedro Sosa', phone: '595982222222' });

    const cooking = await move(s, a.card.id, stage('En cocina').id);
    expect(cooking.body).toMatchObject({ moved: true, card: { stageId: stage('En cocina').id }, notification: { status: 'pending', toStageName: 'En cocina', fromStageName: 'Recibido' } });
    await drain(org);
    const ready = await move(s, a.card.id, stage('Listo').id);
    await drain(org);

    expect(sendText).toHaveBeenCalledTimes(2);
    expect(sendText.mock.calls[0]).toEqual([org.id, '595981111111', `Hola, María González 👋 Tu pedido #${a.number} ya está en preparación. Te avisaremos cuando esté listo.`]);
    expect(sendText.mock.calls[1]).toEqual([org.id, '595981111111', `¡Tu pedido #${a.number} está listo, María González! 🍽️ Ya podés pasar a retirarlo.`]);

    // Historial de la tarjeta: quién la movió, de dónde a dónde, qué se envió, desde qué cuenta y en qué quedó.
    const rows = await history(s, `cardId=${a.card.id}`);
    expect(rows.map((r) => [r.fromStageName, r.toStageName, r.status])).toEqual([['En cocina', 'Listo', 'sent'], ['Recibido', 'En cocina', 'sent']]);
    expect(rows[0]).toMatchObject({ id: ready.body.notification.id, boardName: 'Pedidos', movedBy: owner.name, account: '+595980000000', phone: '595981111111', attempts: 1, canRetry: false });
    expect(rows[0].sentAt).toBeTruthy();
    // "Entregado" es otro estado: aparece recién cuando WhatsApp lo confirma en el mensaje.
    const stored = await prisma.crmStageNotification.findUnique({ where: { id: rows[0].id } });
    await prisma.message.update({ where: { id: stored.messageId }, data: { deliveryStatus: 'delivered' } });
    expect((await history(s, `cardId=${a.card.id}`))[0]).toMatchObject({ status: 'delivered', statusLabel: 'Entregado' });

    // En la conversación del contacto quedan los dos mensajes, marcados como avisos del CRM.
    const conversation = await prisma.conversation.findFirst({ where: { organizationId: org.id, contactId: a.contact.id, channel: 'whatsapp' } });
    const messages = await prisma.message.findMany({ where: { conversationId: conversation.id }, orderBy: { createdAt: 'asc' } });
    expect(messages.map((m) => [m.direction, m.senderKind, m.deliveryStatus])).toEqual([['OUTBOUND', 'crm', 'sent'], ['OUTBOUND', 'crm', 'delivered']]);
    expect((await history(s, `conversationId=${conversation.id}`))).toHaveLength(2);
    // Al otro contacto no le llegó nada.
    expect(await prisma.crmStageNotification.count({ where: { cardId: b.card.id } })).toBe(0);
    expect(await prisma.conversation.count({ where: { contactId: b.contact.id } })).toBe(0);
    expect(await prisma.auditLog.count({ where: { organizationId: org.id, action: 'crm.card_moved' } })).toBe(2);
  });

  test('el mismo movimiento repetido no duplica el mensaje; soltar en la misma columna o en una etapa sin aviso no envía nada', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    const { card } = await cardWithOrder(s, org, board, stage);

    // El navegador reintenta el mismo pedido por un corte de conexión: mismo moveId.
    const first = await move(s, card.id, stage('En cocina').id, 'gesto-1');
    const again = await move(s, card.id, stage('En cocina').id, 'gesto-1');
    expect(first.body.moved).toBe(true);
    expect(again.body).toMatchObject({ moved: false, notification: null });
    await drain(org);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(await prisma.crmStageNotification.count()).toBe(1);
    // Aun si el registro se pidiera dos veces con la misma clave, hay uno solo.
    const row = await prisma.crmStageNotification.findFirst();
    const cardRow = await prisma.crmCard.findUnique({ where: { id: card.id }, include: { contact: true, order: true, board: true } });
    const stages = await prisma.crmBoardStage.findMany({ where: { boardId: board.id } });
    const duplicate = await notifications.enqueueForMove({ organizationId: org.id, board: cardRow.board, fromStage: stages.find((x) => x.name === 'Recibido'), toStage: stages.find((x) => x.name === 'En cocina'), card: cardRow, contact: cardRow.contact, order: cardRow.order, actor: { id: owner.id, name: owner.name }, moveKey: row.moveKey });
    expect(duplicate.id).toBe(row.id);

    // "Entregado" no tiene aviso; y "Recibido" tampoco.
    expect((await move(s, card.id, stage('Entregado').id)).body).toMatchObject({ moved: true, notification: null });
    expect((await move(s, card.id, stage('Recibido').id)).body.notification).toBeNull();
    await drain(org);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect((await move(s, card.id, 'no-existe')).status).toBe(404);
  });

  test('si el envío falla la tarjeta queda en la nueva etapa, el error se ve y el reintento usa el mismo registro', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    const { card, number } = await cardWithOrder(s, org, board, stage, { phone: '595983333333' });
    sendText.mockRejectedValueOnce(new Error('Connection Closed'));

    const moved = await move(s, card.id, stage('Listo').id);
    await drain(org);
    expect((await prisma.crmCard.findUnique({ where: { id: card.id } })).stageId).toBe(stage('Listo').id);
    let [row] = await history(s, `cardId=${card.id}`);
    expect(row).toMatchObject({ id: moved.body.notification.id, status: 'failed', statusLabel: 'Fallido', canRetry: true, attempts: 1 });
    expect(row.reason).toMatch(/Connection Closed/);
    expect(row.sentAt).toBeNull();
    // El tablero marca la tarjeta mientras su último aviso no salió.
    const flags = () => s.agent.get(`/api/org/crm/boards/${board.id}/notification-flags`).then((r) => r.body.flags);
    expect(await flags()).toEqual([expect.objectContaining({ id: row.id, cardId: card.id, stageId: stage('Listo').id, status: 'failed' })]);

    const retried = await post(s, `/api/org/crm/notifications/${row.id}/retry`);
    expect(retried.status).toBe(200);
    expect(retried.body.notification).toMatchObject({ id: row.id, status: 'sent', attempts: 2, reason: null });
    expect(await flags()).toEqual([]);
    expect(await prisma.crmStageNotification.count()).toBe(1);
    expect(sendText).toHaveBeenLastCalledWith(org.id, '595983333333', `¡Tu pedido #${number} está listo, María González! 🍽️ Ya podés pasar a retirarlo.`);
    expect((await post(s, `/api/org/crm/notifications/${row.id}/retry`)).status).toBe(409); // ya enviado
  });

  test('sin dato obligatorio no sale un mensaje incompleto; sin teléfono válido queda «no enviado» con el motivo', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    // Tarjeta sin pedido: el mensaje de "En cocina" usa {numero_pedido}.
    const contact = await mkContact(org, { name: 'Ana Ruiz', phone: '595984444444' });
    const card = (await post(s, `/api/org/crm/boards/${board.id}/cards`, { contactId: contact.id })).body.card;
    await move(s, card.id, stage('En cocina').id);
    await drain(org);
    let [row] = await history(s, `cardId=${card.id}`);
    expect(row).toMatchObject({ status: 'failed', canRetry: true });
    expect(row.reason).toMatch(/no tiene un pedido asociado/);
    expect(sendText).not.toHaveBeenCalled();
    expect((await post(s, `/api/org/crm/notifications/${row.id}/retry`)).status).toBe(409); // sigue faltando el dato
    // Se asocia el pedido y el reintento sale completo.
    const order = await prisma.order.create({ data: { organizationId: org.id, contactId: contact.id } });
    const otherContact = await mkContact(org);
    const foreignOrder = await prisma.order.create({ data: { organizationId: org.id, contactId: otherContact.id } });
    expect((await patch(s, `/api/org/crm/cards/${card.id}`, { orderId: foreignOrder.id })).status).toBe(400);
    expect((await patch(s, `/api/org/crm/cards/${card.id}`, { orderId: order.id })).body.card.order.number).toBe(order.id.slice(-6).toUpperCase());
    expect((await post(s, `/api/org/crm/notifications/${row.id}/retry`)).body.notification.status).toBe('sent');
    expect(sendText.mock.calls[0][2]).toContain(`#${order.id.slice(-6).toUpperCase()}`);

    // Contacto sin nombre y contacto sin teléfono.
    const noName = await cardWithOrder(s, org, board, stage, { name: '', phone: '595985555555' });
    await prisma.contact.update({ where: { id: noName.contact.id }, data: { name: null } });
    await move(s, noName.card.id, stage('En cocina').id);
    const noPhone = await cardWithOrder(s, org, board, stage, { name: 'Sin Teléfono', phone: '' });
    await move(s, noPhone.card.id, stage('En cocina').id);
    await drain(org);
    expect((await history(s, `cardId=${noName.card.id}`))[0].reason).toMatch(/no tiene nombre/);
    expect((await history(s, `cardId=${noPhone.card.id}`))[0]).toMatchObject({ status: 'failed', statusLabel: 'No enviado', reason: 'El contacto no tiene un teléfono válido.' });
    expect(sendText).toHaveBeenCalledTimes(1);
  });

  test('WhatsApp desconectado: queda pendiente (no «enviado»); si la tarjeta avanza, el aviso viejo se omite por desactualizado', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    const { card, number } = await cardWithOrder(s, org, board, stage, { phone: '595986666666' });
    connected = false;
    await move(s, card.id, stage('En cocina').id);
    await drain(org);
    let rows = await history(s, `cardId=${card.id}`);
    expect(rows[0]).toMatchObject({ status: 'pending', reason: 'WhatsApp está desconectado: se envía al reconectar.', sentAt: null });
    expect(sendText).not.toHaveBeenCalled();

    // Mientras tanto el pedido avanza dos etapas.
    await move(s, card.id, stage('Listo').id);
    await move(s, card.id, stage('En camino').id);
    connected = true;
    await drain(org);
    rows = await history(s, `cardId=${card.id}`);
    expect(rows.map((r) => [r.toStageName, r.status])).toEqual([['En camino', 'sent'], ['Listo', 'skipped'], ['En cocina', 'skipped']]);
    expect(rows[1].reason).toBe('Desactualizado: la tarjeta ya pasó a «En camino».');
    // Solo salió el aviso vigente: nunca "sigue en preparación" después de estar en camino.
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText.mock.calls[0][2]).toBe(`🛵 Tu pedido #${number} está en camino. ¡Gracias por elegir Pizzería Don Luis!`);
  });

  test('desactivar las notificaciones impide nuevos envíos y cancela los pendientes (general, tablero o etapa)', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    const a = await cardWithOrder(s, org, board, stage);
    const b = await cardWithOrder(s, org, board, stage);
    const c = await cardWithOrder(s, org, board, stage);
    connected = false; // los tres quedan en cola
    await move(s, a.card.id, stage('En cocina').id);
    await move(s, b.card.id, stage('Listo').id);
    await move(s, c.card.id, stage('En camino').id);
    await drain(org);
    expect(await prisma.crmStageNotification.count({ where: { status: 'pending' } })).toBe(3);

    // Apagar una etapa cancela solo lo suyo.
    expect((await patch(s, `/api/org/crm/stages/${stage('En cocina').id}`, { notifyEnabled: false })).body.cancelled).toBe(1);
    // Apagar el interruptor general cancela el resto.
    await patch(s, '/api/org/settings', { crmNotificationsEnabled: false });
    const states = await prisma.crmStageNotification.findMany({ orderBy: { createdAt: 'asc' } });
    expect(states.map((r) => r.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(states[0].reason).toBe('Se desactivó el aviso de esta etapa.');
    expect(states[2].reason).toBe('Se desactivaron las notificaciones del CRM.');

    connected = true;
    await drain(org);
    // Con el general apagado, mover no registra ni envía nada.
    expect((await move(s, b.card.id, stage('En camino').id)).body).toMatchObject({ moved: true, notification: null });
    // Prendido el general pero apagado el tablero: tampoco.
    await patch(s, '/api/org/settings', { crmNotificationsEnabled: true });
    await patch(s, `/api/org/crm/boards/${board.id}`, { notifyEnabled: false });
    expect((await move(s, c.card.id, stage('Listo').id)).body.notification).toBeNull();
    await drain(org);
    expect(sendText).not.toHaveBeenCalled();
    expect(await prisma.crmStageNotification.count()).toBe(3);
  });

  test('«avisar solo la primera vez»: al volver a la etapa no se repite; sin esa opción, sí', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    const { card } = await cardWithOrder(s, org, board, stage);
    await patch(s, `/api/org/crm/stages/${stage('En cocina').id}`, { notifyOnce: true });

    for (const label of ['En cocina', 'Listo', 'En cocina', 'Listo']) { await move(s, card.id, stage(label).id); await drain(org); }
    const rows = (await history(s, `cardId=${card.id}`)).reverse();
    expect(rows.map((r) => [r.toStageName, r.status])).toEqual([['En cocina', 'sent'], ['Listo', 'sent'], ['En cocina', 'skipped'], ['Listo', 'sent']]);
    expect(rows[2].reason).toBe('Ya se le avisó la primera vez que entró a esta etapa.');
    expect(sendText).toHaveBeenCalledTimes(3);
  });

  test('crear una tarjeta o mover en bloque solo avisa si se pide expresamente', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    const contact = await mkContact(org, { phone: '595987777777' });
    const order = await prisma.order.create({ data: { organizationId: org.id, contactId: contact.id } });
    // Crear directo en "En cocina" sin pedir el aviso: no envía (lo mismo vale para una importación).
    const silent = await post(s, `/api/org/crm/boards/${board.id}/cards`, { contactId: contact.id, stageId: stage('En cocina').id, orderId: order.id });
    expect(silent.body.notification).toBeNull();
    expect((await post(s, `/api/org/crm/boards/${board.id}/cards`, { contactId: contact.id, orderId: order.id })).status).toBe(409); // ya tiene tarjeta
    const other = await cardWithOrder(s, org, board, stage);
    await move(s, other.card.id, stage('En cocina').id);
    await drain(org);
    expect(sendText).toHaveBeenCalledTimes(1);

    // Mover en bloque exige decir si se notifica.
    const base = { fromStageId: stage('En cocina').id, toStageId: stage('Listo').id };
    expect((await post(s, `/api/org/crm/boards/${board.id}/bulk-move`, base)).status).toBe(400);
    expect((await post(s, `/api/org/crm/boards/${board.id}/bulk-move`, { ...base, notify: false })).body).toEqual({ moved: 2, notifications: 0 });
    await drain(org);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect((await post(s, `/api/org/crm/boards/${board.id}/bulk-move`, { fromStageId: stage('Listo').id, toStageId: stage('En camino').id, notify: true })).body).toEqual({ moved: 2, notifications: 2 });
    await drain(org);
    expect(sendText).toHaveBeenCalledTimes(3);
    // Crear pidiendo el aviso.
    const third = await mkContact(org, { name: 'Luz Vera', phone: '595988888888' });
    const thirdOrder = await prisma.order.create({ data: { organizationId: org.id, contactId: third.id } });
    const loud = await post(s, `/api/org/crm/boards/${board.id}/cards`, { contactId: third.id, stageId: stage('En cocina').id, orderId: thirdOrder.id, notify: true, moveId: 'alta-1' });
    expect(loud.body.notification).toMatchObject({ status: 'pending', fromStageName: null, toStageName: 'En cocina' });
    await drain(org);
    expect(sendText).toHaveBeenLastCalledWith(org.id, '595988888888', expect.stringContaining('Hola, Luz Vera'));
  });
});

describe('embudo de ventas (las tarjetas son las conversaciones)', () => {
  test('mover desde el tablero avisa con el mensaje de la etapa; cambiar etiquetas en otro lado no', async () => {
    const { org, owner } = await mkOrg('Estudio Ríos');
    const s = await as(owner);
    const funnel = (await s.agent.get('/api/org/crm/boards')).body.boards[0];
    const clientes = funnel.stages.find((x) => x.systemKey === 'clientes');
    await patch(s, `/api/org/crm/stages/${clientes.id}`, { name: 'Clientes activos', notifyEnabled: true, messageTemplate: '¡Bienvenido a {nombre_negocio}, {nombre_cliente}! Ya sos cliente (antes: {etapa_anterior}).' });
    await patch(s, `/api/org/crm/boards/${funnel.id}`, { notifyEnabled: true });
    await patch(s, '/api/org/settings', { crmNotificationsEnabled: true });
    const contact = await mkContact(org, { name: 'Carla Méndez', phone: '595989999999' });
    const conversation = await prisma.conversation.create({ data: { organizationId: org.id, contactId: contact.id, channel: 'whatsapp' } });

    // Editar etiquetas desde la bandeja (sin crmMoveId) cambia la etapa pero no avisa.
    const tagged = await patch(s, `/api/org/conversations/${conversation.id}`, { tags: ['Interesados'] });
    expect(tagged.status).toBe(200);
    expect(tagged.body.crmNotification).toBeUndefined();
    // Arrastrar en el tablero (con crmMoveId) sí; repetido, una sola vez.
    const moved = await patch(s, `/api/org/conversations/${conversation.id}`, { tags: ['Clientes'], crmMoveId: 'drag-77' });
    expect(moved.body.crmNotification).toMatchObject({ status: 'pending', boardName: 'Embudo de ventas', fromStageName: 'Interesados', toStageName: 'Clientes activos', conversationId: conversation.id });
    const repeated = await patch(s, `/api/org/conversations/${conversation.id}`, { tags: ['Clientes'], crmMoveId: 'drag-77' });
    expect(repeated.body.crmNotification).toBeUndefined(); // no hubo cambio de etapa
    await drain(org);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith(org.id, '595989999999', '¡Bienvenido a Estudio Ríos, Carla Méndez! Ya sos cliente (antes: Interesados).');
    const messages = await prisma.message.findMany({ where: { conversationId: conversation.id } });
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ direction: 'OUTBOUND', senderKind: 'crm', content: expect.stringContaining('Carla Méndez') });
    expect((await history(s, `conversationId=${conversation.id}`))[0]).toMatchObject({ status: 'sent', movedBy: owner.name });
  });

  test('limpiar el embudo archiva las conversaciones del tablero sin sacarlas de la bandeja; restaurar no avisa', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const funnel = (await s.agent.get('/api/org/crm/boards')).body.boards[0];
    const pendientes = funnel.stages.find((x) => x.systemKey === 'pendientes');
    const mk = async (status) => prisma.conversation.create({ data: { organizationId: org.id, contactId: (await mkContact(org)).id, channel: 'whatsapp', status } });
    const open = await mk('OPEN');
    const pending = await mk('PENDING');
    const closed = await mk('CLOSED');

    expect((await s.agent.get(`/api/org/crm/boards/${funnel.id}/archive-count?scope=stage&stageId=${pendientes.id}`)).body.count).toBe(1);
    expect((await s.agent.get(`/api/org/crm/boards/${funnel.id}/archive-count?scope=board`)).body.count).toBe(3);
    const before = await prisma.conversation.findUnique({ where: { id: pending.id } });
    expect((await post(s, `/api/org/crm/boards/${funnel.id}/archive`, { scope: 'stage', stageId: pendientes.id, confirm: true })).body.archived).toBe(1);
    const after = await prisma.conversation.findUnique({ where: { id: pending.id } });
    expect(after.crmArchivedAt).toBeInstanceOf(Date);
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime()); // archivar no cuenta como actividad
    // Sigue en la bandeja, marcada como archivada para el tablero.
    const inbox = (await s.agent.get('/api/org/conversations')).body.conversations;
    expect(inbox).toHaveLength(3);
    expect(inbox.find((c) => c.id === pending.id).crmArchivedAt).toBeTruthy();
    expect(inbox.find((c) => c.id === open.id).crmArchivedAt).toBeNull();

    expect((await post(s, `/api/org/crm/boards/${funnel.id}/archive`, { scope: 'board', confirm: true })).body.archived).toBe(2);
    const archived = (await s.agent.get(`/api/org/crm/boards/${funnel.id}/archived`)).body;
    expect(archived.kind).toBe('funnel');
    expect(archived.conversations.map((c) => c.id).sort()).toEqual([open.id, pending.id, closed.id].sort());
    expect((await s.agent.get('/api/org/crm/boards')).body.boards[0].archivedCards).toBe(3);
    expect((await post(s, `/api/org/crm/boards/${funnel.id}/restore`, { ids: [open.id] })).body.restored).toBe(1);
    expect((await post(s, `/api/org/crm/boards/${funnel.id}/restore`, { all: true })).body.restored).toBe(2);
    expect(await prisma.conversation.count({ where: { organizationId: org.id, crmArchivedAt: { not: null } } })).toBe(0);
    expect(await prisma.conversation.count({ where: { organizationId: org.id } })).toBe(3);
    await drain(org);
    expect(sendText).not.toHaveBeenCalled();
  });
});

describe('desde el chat', () => {
  test('enviar el contacto a un tablero crea su tarjeta o mueve la que tiene, avisa con las reglas de siempre y queda como etiqueta', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    await patch(s, `/api/org/crm/stages/${stage('Recibido').id}`, { messageTemplate: 'Hola {nombre_cliente}, recibimos tu pedido en {nombre_negocio}.', notifyEnabled: true });
    const contact = await mkContact(org, { name: 'Elena Duarte', phone: '595987777777' });
    await prisma.conversation.create({ data: { organizationId: org.id, contactId: contact.id, channel: 'whatsapp' } });
    const chat = await prisma.conversation.create({ data: { organizationId: org.id, contactId: contact.id, channel: 'whatsapp' } });
    const place = (stageId, moveId, extra = {}) => post(s, `/api/org/crm/boards/${board.id}/place`, { contactId: contact.id, conversationId: chat.id, stageId, moveId, ...extra });

    // No tenía tarjeta: se crea en la etapa elegida, ligada a ESE chat, y entra avisando.
    const first = await place(stage('Recibido').id, 'chat-1');
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ created: true, moved: true, card: { stageId: stage('Recibido').id, conversationId: chat.id }, notification: { status: 'pending', toStageName: 'Recibido' } });
    await drain(org);
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenLastCalledWith(org.id, '595987777777', 'Hola Elena Duarte, recibimos tu pedido en Pizzería Don Luis.');
    let tags = (await s.agent.get('/api/org/crm/placements')).body.placements;
    expect(tags).toEqual([expect.objectContaining({ contactId: contact.id, conversationId: chat.id, boardName: 'Pedidos', stageName: 'Recibido', cardId: first.body.card.id })]);

    // Ya tiene tarjeta: se mueve la misma (no se duplica). Etapa sin aviso: no envía. Mismo gesto repetido: nada.
    const second = await place(stage('Entregado').id, 'chat-2');
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ created: false, moved: true, notification: null, card: { id: first.body.card.id, stageId: stage('Entregado').id } });
    expect((await place(stage('Entregado').id, 'chat-2')).body.moved).toBe(false);
    expect(await prisma.crmCard.count({ where: { boardId: board.id } })).toBe(1);
    await drain(org);
    expect(sendText).toHaveBeenCalledTimes(1);
    tags = (await s.agent.get('/api/org/crm/placements')).body.placements;
    expect(tags).toHaveLength(1);
    expect(tags[0]).toMatchObject({ stageName: 'Entregado' });

    // El embudo no se maneja por acá; un contacto de otra empresa no existe; un agente con permiso de CRM sí puede.
    const funnel = (await s.agent.get('/api/org/crm/boards')).body.boards.find((b) => b.kind === 'funnel');
    expect((await post(s, `/api/org/crm/boards/${funnel.id}/place`, { contactId: contact.id, stageId: funnel.stages[0].id, moveId: 'chat-3' })).status).toBe(400);
    const other = await mkOrg('Otra empresa');
    const foreign = await mkContact(other.org);
    expect((await post(s, `/api/org/crm/boards/${board.id}/place`, { contactId: foreign.id, stageId: stage('Recibido').id, moveId: 'chat-4' })).status).toBe(404);
    expect((await (await as(other.owner)).agent.get('/api/org/crm/placements')).body.placements).toEqual([]);
    const agent = await createUser(prisma, { organizationId: org.id, email: `agente-chat${seq}@crm.test`, role: 'AGENT' });
    const a = await as(agent);
    expect((await post(a, `/api/org/crm/boards/${board.id}/place`, { contactId: contact.id, conversationId: chat.id, stageId: stage('Listo').id, moveId: 'chat-5' })).status).toBe(200);
    // Archivada con «Limpiar tablero», deja de figurar como etiqueta.
    await post(s, `/api/org/crm/boards/${board.id}/archive`, { scope: 'board', confirm: true });
    expect((await s.agent.get('/api/org/crm/placements')).body.placements).toEqual([]);
  });
});

describe('limpiar tablero', () => {
  test('archiva todo, una etapa o por fecha; el tablero queda vacío sin borrar contactos, chats ni pedidos; no avisa y cancela lo pendiente', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    const a = await cardWithOrder(s, org, board, stage);
    const b = await cardWithOrder(s, org, board, stage);
    const c = await cardWithOrder(s, org, board, stage);
    const old = await cardWithOrder(s, org, board, stage);
    await prisma.crmCard.update({ where: { id: old.card.id }, data: { stageEnteredAt: new Date(Date.now() - 40 * DAY) } });
    // a y b avanzan con WhatsApp caído: sus avisos quedan en cola.
    connected = false;
    await move(s, a.card.id, stage('En cocina').id);
    await move(s, b.card.id, stage('Listo').id);
    await drain(org);

    const cutoff = new Date(Date.now() - 10 * DAY).toISOString().slice(0, 10);
    expect((await s.agent.get(`/api/org/crm/boards/${board.id}/archive-count?scope=before&before=${cutoff}`)).body.count).toBe(1);
    expect((await post(s, `/api/org/crm/boards/${board.id}/archive`, { scope: 'before', before: cutoff, confirm: true })).body).toEqual({ archived: 1, cancelledNotifications: 0 });
    expect((await post(s, `/api/org/crm/boards/${board.id}/archive`, { scope: 'stage', stageId: stage('En cocina').id, confirm: true })).body).toEqual({ archived: 1, cancelledNotifications: 1 });
    expect((await post(s, `/api/org/crm/boards/${board.id}/archive`, { scope: 'board' })).status).toBe(400); // falta confirmar
    expect((await s.agent.get(`/api/org/crm/boards/${board.id}/archive-count?scope=board`)).body.count).toBe(2);
    expect((await post(s, `/api/org/crm/boards/${board.id}/archive`, { scope: 'board', confirm: true })).body).toEqual({ archived: 2, cancelledNotifications: 1 });

    expect((await s.agent.get(`/api/org/crm/boards/${board.id}/cards`)).body.cards).toEqual([]);
    const fresh = (await s.agent.get('/api/org/crm/boards')).body.boards.find((x) => x.id === board.id);
    expect(fresh.stages.map((x) => [x.name, x.cards])).toEqual([['Recibido', 0], ['En cocina', 0], ['Listo', 0], ['En camino', 0], ['Entregado', 0]]);
    expect(fresh).toMatchObject({ archivedCards: 4, notifyEnabled: true }); // columnas y configuración intactas
    expect(await prisma.contact.count({ where: { organizationId: org.id } })).toBe(4);
    expect(await prisma.order.count({ where: { organizationId: org.id } })).toBe(4);
    expect(await prisma.crmCard.count({ where: { boardId: board.id } })).toBe(4);

    // Vuelve WhatsApp: lo cancelado no sale.
    connected = true;
    await drain(org);
    expect(sendText).not.toHaveBeenCalled();
    expect((await prisma.crmStageNotification.findMany()).map((r) => [r.status, r.reason])).toEqual([['cancelled', 'La tarjeta se archivó al limpiar el tablero.'], ['cancelled', 'La tarjeta se archivó al limpiar el tablero.']]);
    expect((await move(s, a.card.id, stage('Listo').id)).status).toBe(409); // archivada: no se mueve

    // Consultar y restaurar: vuelve a su etapa sin avisar.
    const archived = (await s.agent.get(`/api/org/crm/boards/${board.id}/archived`)).body.cards;
    expect(archived).toHaveLength(4);
    expect(archived.find((x) => x.id === b.card.id)).toMatchObject({ stageName: 'Listo' });
    expect((await post(s, `/api/org/crm/boards/${board.id}/restore`, { ids: [b.card.id] })).body.restored).toBe(1);
    expect((await post(s, `/api/org/crm/boards/${board.id}/restore`, {})).status).toBe(400);
    const cards = (await s.agent.get(`/api/org/crm/boards/${board.id}/cards`)).body.cards;
    expect(cards.map((x) => [x.id, x.stageId])).toEqual([[b.card.id, stage('Listo').id]]);
    await drain(org);
    expect(sendText).not.toHaveBeenCalled();
    // La limpieza y la restauración quedan en auditoría.
    expect(await prisma.auditLog.count({ where: { organizationId: org.id, action: 'crm.board_cleaned' } })).toBe(3);
    expect(await prisma.auditLog.count({ where: { organizationId: org.id, action: 'crm.cards_restored' } })).toBe(1);
    void c;
  });
});

describe('permisos y aislamiento entre empresas', () => {
  test('un agente mueve tarjetas pero no configura ni limpia; nadie toca los tableros de otra empresa', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);
    const { board, stage } = await pedidos(s, org);
    const { card } = await cardWithOrder(s, org, board, stage);
    const agent = await createUser(prisma, { organizationId: org.id, email: `agent${seq++}@crm.test`, role: 'AGENT' });
    const ag = await as(agent);

    expect((await ag.agent.get('/api/org/crm/boards')).body.canManage).toBe(false);
    expect((await move(ag, card.id, stage('En cocina').id)).body.moved).toBe(true);
    await drain(org);
    expect((await history(ag, `cardId=${card.id}`))[0]).toMatchObject({ status: 'sent', movedBy: agent.name });
    expect((await ag.agent.get('/api/org/crm/notifications')).status).toBe(400); // el historial general es del administrador
    for (const res of [
      await post(ag, '/api/org/crm/boards', { name: 'Otro', stages: ['A', 'B'] }),
      await patch(ag, `/api/org/crm/boards/${board.id}`, { notifyEnabled: false }),
      await patch(ag, `/api/org/crm/stages/${stage('Listo').id}`, { messageTemplate: 'x' }),
      await post(ag, `/api/org/crm/boards/${board.id}/archive`, { scope: 'board', confirm: true }),
      await post(ag, `/api/org/crm/boards/${board.id}/restore`, { all: true }),
      await post(ag, `/api/org/crm/boards/${board.id}/bulk-move`, { fromStageId: stage('En cocina').id, toStageId: stage('Listo').id, notify: false }),
      await patch(ag, '/api/org/settings', { crmNotificationsEnabled: false })
    ]) expect(res.status).toBe(403);
    // Sin el permiso "CRM" no entra a nada.
    await prisma.user.update({ where: { id: agent.id }, data: { permissions: { crm: false } } });
    sessions.delete(agent.email);
    expect((await (await as(agent)).agent.get('/api/org/crm/boards')).status).toBe(403);

    // Otra empresa: no ve, no mueve, no configura, no limpia, no reintenta.
    const other = await mkOrg('Otra Empresa');
    const o = await as(other.owner);
    const theirs = (await o.agent.get('/api/org/crm/boards')).body.boards;
    expect(theirs.map((x) => x.kind)).toEqual(['funnel']);
    const [row] = await prisma.crmStageNotification.findMany({ where: { organizationId: org.id } });
    const foreignContact = await mkContact(other.org);
    for (const res of [
      await o.agent.get(`/api/org/crm/boards/${board.id}/cards`),
      await move(o, card.id, stage('Listo').id),
      await patch(o, `/api/org/crm/boards/${board.id}`, { name: 'Robado' }),
      await patch(o, `/api/org/crm/stages/${stage('Listo').id}`, { messageTemplate: 'spam' }),
      await post(o, `/api/org/crm/boards/${board.id}/archive`, { scope: 'board', confirm: true }),
      await post(o, `/api/org/crm/boards/${board.id}/restore`, { all: true }),
      await post(o, `/api/org/crm/boards/${board.id}/cards`, { contactId: foreignContact.id }),
      await post(o, `/api/org/crm/notifications/${row.id}/retry`),
      await patch(o, `/api/org/crm/cards/${card.id}`, { title: 'x' })
    ]) expect(res.status).toBe(404);
    expect((await history(o, `cardId=${card.id}`))).toEqual([]);
    // Tampoco puede armar una tarjeta propia con un contacto ajeno.
    const ownBoard = (await post(o, '/api/org/crm/boards', { name: 'Servicios', stages: ['Solicitud', 'Finalizado'] })).body.board;
    expect((await post(o, `/api/org/crm/boards/${ownBoard.id}/cards`, { contactId: card.contact.id })).status).toBe(404);
    expect((await prisma.crmBoard.findUnique({ where: { id: board.id } })).name).toBe('Pedidos');
    expect(await prisma.crmCard.count({ where: { boardId: board.id, archivedAt: null } })).toBe(1);
  });
});
