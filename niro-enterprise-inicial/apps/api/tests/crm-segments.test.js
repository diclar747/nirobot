const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');
const notifications = require('../src/lib/crmNotifications');
const whatsappSync = require('../src/lib/whatsappSync');

// La etapa del CRM de un contacto se calcula en un solo lugar (lib/crmSegments) e igual que el tablero. Estas
// pruebas cuidan que las demás pantallas (campañas, llamadas, contactos, exportación) muestren lo mismo que la
// columna del tablero, y que los cambios del CRM no rompan lo que ya existía.
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
let sendText;
beforeEach(async () => {
  await resetDb();
  sendText = jest.spyOn(whatsapp, 'sendText').mockImplementation(async () => `WA-${Date.now()}-${Math.random()}`);
  jest.spyOn(whatsapp, 'getStatus').mockImplementation(() => ({ status: 'connected', phone: '595980000000' }));
});
afterEach(() => jest.restoreAllMocks());

let seq = 0;
const post = (s, url, body) => s.agent.post(url).set('X-CSRF-Token', s.csrfToken).send(body || {});
const patch = (s, url, body) => s.agent.patch(url).set('X-CSRF-Token', s.csrfToken).send(body || {});
async function setup() {
  seq += 1;
  const org = await createOrganization(prisma, { slug: `seg-${Date.now()}-${seq}`, name: 'Pizzería Don Luis' });
  await prisma.organization.update({ where: { id: org.id }, data: { paidUntil: new Date(Date.now() + 20 * 24 * 3600 * 1000) } });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner${seq}@seg.test`, role: 'OWNER' });
  return { org, owner, s: await loginAgent(app, owner.email) };
}
// Un contacto con su conversación: `tags` y `status` son los de la conversación (como los deja el día a día).
async function person(org, name, { tags = [], status = 'OPEN', phone, contactTags = [], archived = false, chat = true } = {}) {
  seq += 1;
  const contact = await prisma.contact.create({ data: { organizationId: org.id, name, phone: phone === undefined ? `59598${2000000 + seq}` : phone, tags: contactTags } });
  const conversation = chat ? await prisma.conversation.create({ data: { organizationId: org.id, contactId: contact.id, channel: 'whatsapp', status, tags, crmArchivedAt: archived ? new Date() : null } }) : null;
  return { contact, conversation };
}
const names = (rows) => rows.map((r) => r.name).sort();

describe('audiencias por etapa del CRM: lo mismo que se ve en el tablero', () => {
  test('campañas: cada etapa trae a quien está HOY en esa columna (con o sin etiqueta), y las otras etiquetas van aparte', async () => {
    const { org, s } = await setup();
    const funnel = (await s.agent.get('/api/org/crm/boards')).body.boards[0];
    await patch(s, `/api/org/crm/stages/${funnel.stages.find((x) => x.systemKey === 'clientes').id}`, { name: 'Clientes activos' });
    const sinEtiqueta = await person(org, 'Ana Sin Etiqueta');                                   // abierta por estado
    const pendiente = await person(org, 'Beto Pendiente', { status: 'PENDING' });                // pendiente por estado
    const cliente = await person(org, 'Carla Cliente', { tags: ['Clientes', 'Bot'] });           // etapa por etiqueta + otra etiqueta
    const derivado = await person(org, 'Dario Derivado', { tags: ['Derivado'], contactTags: ['vip'] });
    const archivado = await person(org, 'Elsa Archivada', { tags: ['Clientes'], archived: true }); // limpiada del tablero
    const sinChat = await person(org, 'Fabi Sin Chat', { chat: false, contactTags: ['vip'] });
    // Tablero propio con una tarjeta.
    const board = (await post(s, '/api/org/crm/boards', { name: 'Pedida', stages: ['Pedido', 'Cosinando', 'Entregado'] })).body.board;
    const entregado = board.stages.find((x) => x.name === 'Entregado');
    await post(s, `/api/org/crm/boards/${board.id}/cards`, { contactId: sinChat.contact.id, stageId: entregado.id });

    const audience = (await s.agent.get('/api/org/campaigns/audience')).body;
    const id = (key) => `crm:embudo:${key}`;
    const inSegment = (segment) => names(audience.contacts.filter((c) => c.crmSegments.includes(segment)));
    expect(audience.segments.map((x) => `${x.boardName}/${x.stageName}`)).toEqual([
      'Embudo de ventas/Abiertas', 'Embudo de ventas/Pendientes', 'Embudo de ventas/Clientes activos', 'Embudo de ventas/Interesados', 'Embudo de ventas/Cerradas',
      'Pedida/Pedido', 'Pedida/Cosinando', 'Pedida/Entregado'
    ]);
    expect(inSegment(id('abiertas'))).toEqual(['Ana Sin Etiqueta', 'Dario Derivado']);
    expect(inSegment(id('pendientes'))).toEqual(['Beto Pendiente']);
    expect(inSegment(id('clientes'))).toEqual(['Carla Cliente']); // la archivada no está en el tablero
    expect(inSegment(`crm:etapa:${entregado.id}`)).toEqual(['Fabi Sin Chat']);
    // Coincide con lo que dibuja el tablero (conversaciones no archivadas, por etapa).
    const board5 = (await s.agent.get('/api/org/conversations')).body.conversations.filter((c) => !c.crmArchivedAt);
    expect(board5).toHaveLength(4);
    // Las etiquetas que no son etapa quedan como etiquetas, sin mezclarse con las etapas.
    const row = (name) => audience.contacts.find((c) => c.name === name);
    expect(row('Carla Cliente').crmTags).toEqual(['Bot']);
    expect(row('Dario Derivado').crmTags).toEqual(['Derivado']);
    expect(row('Ana Sin Etiqueta').crmTags).toEqual([]);
    expect(row('Elsa Archivada').crmSegments).toEqual([]);

    // Crear la campaña por etapa trae exactamente a esa gente.
    const create = (tagFilter, extra = {}) => post(s, '/api/org/campaigns', { name: 'Promo', message: 'Hola', tagFilter, speedProfile: 'CONSERVATIVE', campaignType: 'DIRECT', ...extra });
    const recipientsOf = async (res) => names(await prisma.contact.findMany({ where: { campaignRecipients: { some: { campaignId: res.body.campaign.id } } } }));
    const abiertas = await create([id('abiertas')]);
    expect(abiertas.status).toBe(201);
    expect(await recipientsOf(abiertas)).toEqual(['Ana Sin Etiqueta', 'Dario Derivado']);
    const mixta = await create([id('clientes'), `crm:etapa:${entregado.id}`, 'Derivado'], { contactIds: [pendiente.contact.id] });
    expect(await recipientsOf(mixta)).toEqual(['Beto Pendiente', 'Carla Cliente', 'Dario Derivado', 'Fabi Sin Chat']);
    // Etiqueta de contacto y etiqueta de texto heredada de campañas viejas ("Clientes" como etiqueta cruda) siguen andando.
    expect(await recipientsOf(await create(['vip']))).toEqual(['Dario Derivado', 'Fabi Sin Chat']);
    expect(await recipientsOf(await create(['Clientes']))).toEqual(['Carla Cliente', 'Elsa Archivada']);
    // Una etapa vacía no arma una campaña sin destinatarios.
    expect((await create([id('interesados')])).status).toBe(400);

    // El listado devuelve el nombre actual de las etapas usadas (se guardan por id).
    const list = (await s.agent.get('/api/org/campaigns')).body;
    expect(list.segmentLabels[id('clientes')]).toBe('Embudo de ventas · Clientes activos');
    expect(list.segmentLabels[`crm:etapa:${entregado.id}`]).toBe('Pedida · Entregado');
    expect(list.segmentLabels.vip).toBeUndefined();
    expect(archivado.conversation.id).toBeTruthy();
    expect(derivado.contact.id).toBeTruthy();
    expect(sinEtiqueta.contact.id).toBeTruthy();
    expect(cliente.contact.id).toBeTruthy();
  });

  test('llamadas: la audiencia trae las mismas etapas y no ve las de otra empresa', async () => {
    const { org, s } = await setup();
    await person(org, 'Ana Abierta');
    await person(org, 'Carla Cliente', { tags: ['Clientes', 'Bot'] });
    const audience = (await s.agent.get('/api/org/wa-calls/audience')).body;
    expect(audience.segments.filter((x) => x.kind === 'funnel').map((x) => x.systemKey)).toEqual(['abiertas', 'pendientes', 'clientes', 'interesados', 'cerradas']);
    expect(audience.contacts.find((c) => c.name === 'Ana Abierta').crmSegments).toEqual(['crm:embudo:abiertas']);
    expect(audience.contacts.find((c) => c.name === 'Carla Cliente')).toMatchObject({ crmSegments: ['crm:embudo:clientes'], crmTags: ['Bot'] });
    const other = await setup();
    const foreign = (await other.s.agent.get('/api/org/wa-calls/audience')).body;
    expect(foreign.contacts).toEqual([]);
    expect(foreign.segments.every((x) => x.boardName === 'Embudo de ventas')).toBe(true);
    expect((await other.s.agent.get('/api/org/campaigns/audience')).body.contacts).toEqual([]);
  });
});

describe('tablero del embudo con muchas conversaciones', () => {
  test('cada columna informa su total real y trae las tarjetas por páginas, sin límite de 100', async () => {
    const { org, s } = await setup();
    const base = Date.now();
    const contacts = Array.from({ length: 150 }, (_, i) => ({ id: `c-${seq}-${i}`, organizationId: org.id, name: `Contacto ${String(i).padStart(3, '0')}`, phone: `5959810${String(10000 + i)}` }));
    await prisma.contact.createMany({ data: contacts });
    // 130 abiertas (la mayoría sin etiqueta), 12 clientes, 5 pendientes, 2 cerradas y 1 archivada del tablero.
    await prisma.conversation.createMany({ data: contacts.map((c, i) => ({
      organizationId: org.id, contactId: c.id, channel: 'whatsapp', updatedAt: new Date(base - i * 60000),
      status: i >= 142 && i < 147 ? 'PENDING' : i >= 147 && i < 149 ? 'CLOSED' : 'OPEN',
      tags: i >= 130 && i < 142 ? ['Clientes'] : i === 0 ? ['Abiertas'] : [],
      crmArchivedAt: i === 149 ? new Date() : null
    })) });

    const funnel = (await s.agent.get('/api/org/crm/funnel')).body;
    expect(funnel.counts).toEqual({ abiertas: 130, pendientes: 5, clientes: 12, interesados: 0, cerradas: 2 });
    expect(funnel.pageSize).toBe(60);
    const names = (list) => list.map((c) => c.contact.name);
    const firstPage = funnel.conversations.filter((c) => c.status === 'OPEN' && !c.tags.includes('Clientes'));
    expect(firstPage).toHaveLength(60);
    expect(names(firstPage).slice(0, 2)).toEqual(['Contacto 000', 'Contacto 001']); // las más recientes primero
    expect(funnel.conversations).toHaveLength(60 + 5 + 12 + 2);

    const second = (await s.agent.get('/api/org/crm/funnel/abiertas?skip=60')).body.conversations;
    const third = (await s.agent.get('/api/org/crm/funnel/abiertas?skip=120')).body.conversations;
    expect(second).toHaveLength(60);
    expect(third).toHaveLength(10);
    expect(new Set([...names(firstPage), ...names(second), ...names(third)]).size).toBe(130);
    expect((await s.agent.get('/api/org/crm/funnel/noexiste')).status).toBe(404);

    // Los mismos números que campañas y que el filtro de contactos.
    const audience = (await s.agent.get('/api/org/campaigns/audience')).body.contacts;
    const inSegment = (key) => audience.filter((c) => c.crmSegments.includes(`crm:embudo:${key}`)).length;
    expect({ abiertas: inSegment('abiertas'), pendientes: inSegment('pendientes'), clientes: inSegment('clientes'), interesados: inSegment('interesados'), cerradas: inSegment('cerradas') }).toEqual(funnel.counts);
    expect((await s.agent.get('/api/org/contacts/directory?stage=crm:embudo:abiertas&limit=5')).body.total).toBe(130);

    // Mover una tarjeta cambia los totales; otra empresa no ve nada de esto.
    const moved = funnel.conversations.find((c) => c.contact.name === 'Contacto 003');
    await patch(s, `/api/org/conversations/${moved.id}`, { tags: ['Interesados'], crmMoveId: 'drag-big-1' });
    expect((await s.agent.get('/api/org/crm/funnel/counts')).body.counts).toMatchObject({ abiertas: 129, interesados: 1 });
    const other = await setup();
    expect((await other.s.agent.get('/api/org/crm/funnel')).body).toMatchObject({ counts: { abiertas: 0, pendientes: 0, clientes: 0, interesados: 0, cerradas: 0 }, conversations: [] });
  });
});

describe('contactos: etapa, filtro, exportación y «Enviar a CRM»', () => {
  test('el directorio muestra la etapa real (aunque no tenga etiqueta) y los tableros; se filtra por etapa', async () => {
    const { org, s } = await setup();
    const funnel = (await s.agent.get('/api/org/crm/boards')).body.boards[0];
    await patch(s, `/api/org/crm/stages/${funnel.stages.find((x) => x.systemKey === 'pendientes').id}`, { name: 'En espera' });
    const ana = await person(org, 'Ana Sin Etiqueta');
    await person(org, 'Beto Pendiente', { status: 'PENDING' });
    await person(org, 'Carla Cliente', { tags: ['Clientes'] });
    const sinChat = await person(org, 'Fabi Sin Chat', { chat: false });
    const board = (await post(s, '/api/org/crm/boards', { name: 'Pedida', stages: ['Pedido', 'Entregado'] })).body.board;
    await post(s, `/api/org/crm/boards/${board.id}/cards`, { contactId: ana.contact.id, stageId: board.stages[1].id });

    const dir = (await s.agent.get('/api/org/contacts/directory?limit=50')).body;
    const row = (name) => dir.contacts.find((c) => c.name === name);
    expect(row('Ana Sin Etiqueta')).toMatchObject({ crmStage: { key: 'abiertas', name: 'Abiertas' }, crmBoards: [{ boardName: 'Pedida', stageName: 'Entregado' }] });
    expect(row('Beto Pendiente').crmStage).toMatchObject({ key: 'pendientes', name: 'En espera' });
    expect(row('Carla Cliente').crmStage).toMatchObject({ key: 'clientes', name: 'Clientes' });
    expect(row('Fabi Sin Chat')).toMatchObject({ crmStage: null, crmBoards: [] });
    expect(dir.segments).toHaveLength(7);
    const filter = async (stage) => names((await s.agent.get(`/api/org/contacts/directory?stage=${encodeURIComponent(stage)}`)).body.contacts);
    expect(await filter('crm:embudo:abiertas')).toEqual(['Ana Sin Etiqueta']);
    expect(await filter('Pendientes')).toEqual(['Beto Pendiente']); // nombre de etiqueta de siempre
    expect(await filter(`crm:etapa:${board.stages[1].id}`)).toEqual(['Ana Sin Etiqueta']);
    expect(await filter('crm:embudo:cerradas')).toEqual([]);

    const csv = (await s.agent.get('/api/org/contacts/export.csv')).text;
    expect(csv.split('\r\n')[0]).toContain('Nombre,Teléfono,Email,Etiquetas,Etapa CRM,Creado,Tableros');
    expect(csv.split('\r\n').find((line) => line.includes('Ana Sin Etiqueta'))).toMatch(/Abiertas.*Pedida: Entregado/);
    expect(csv.split('\r\n').find((line) => line.includes('Beto Pendiente'))).toContain('En espera');
    expect(sinChat.contact.id).toBeTruthy();
  });

  test('«Enviar a CRM» mueve de etapa, devuelve al tablero lo archivado y avisa solo como movimiento hecho a mano', async () => {
    const { org, s } = await setup();
    const funnel = (await s.agent.get('/api/org/crm/boards')).body.boards[0];
    await patch(s, `/api/org/crm/stages/${funnel.stages.find((x) => x.systemKey === 'clientes').id}`, { notifyEnabled: true, messageTemplate: 'Gracias por tu compra, {nombre_cliente}.' });
    await patch(s, `/api/org/crm/boards/${funnel.id}`, { notifyEnabled: true });
    await patch(s, '/api/org/settings', { crmNotificationsEnabled: true });
    const ana = await person(org, 'Ana', { phone: '595981111111', archived: true });
    const nuevo = await person(org, 'Nico Nuevo', { phone: '595982222222', chat: false });

    // Sin moveId (automatizaciones, integraciones viejas): cambia la etapa y no avisa. Vuelve al tablero.
    const silent = await post(s, `/api/org/contacts/${ana.contact.id}/crm`, { stage: 'interesados' });
    expect(silent.status).toBe(200);
    expect(silent.body.crmNotification).toBeUndefined();
    let conversation = await prisma.conversation.findUnique({ where: { id: ana.conversation.id } });
    expect(conversation).toMatchObject({ tags: ['Interesados'], crmArchivedAt: null });
    // Con moveId: entra a «Clientes» y recibe el aviso de la etapa, una sola vez.
    const moved = await post(s, `/api/org/contacts/${ana.contact.id}/crm`, { stage: 'Clientes', moveId: 'contactos-1' });
    expect(moved.body.crmNotification).toMatchObject({ status: 'pending', fromStageName: 'Interesados', toStageName: 'Clientes' });
    expect((await post(s, `/api/org/contacts/${ana.contact.id}/crm`, { stage: 'Clientes', moveId: 'contactos-1' })).body.crmNotification).toBeUndefined();
    // Contacto sin conversación: se crea ya en la etapa y también es entrar a ella.
    const created = await post(s, `/api/org/contacts/${nuevo.contact.id}/crm`, { stage: 'clientes', moveId: 'contactos-2' });
    expect(created.body.crmNotification).toMatchObject({ status: 'pending', fromStageName: null, toStageName: 'Clientes' });
    await notifications.process(org.id);
    expect(sendText.mock.calls.map((call) => [call[1], call[2]]).sort()).toEqual([
      ['595981111111', 'Gracias por tu compra, Ana.'], ['595982222222', 'Gracias por tu compra, Nico Nuevo.']
    ]);
    expect((await post(s, `/api/org/contacts/${ana.contact.id}/crm`, { stage: 'Nada' })).status).toBe(400);
  });
});

describe('efectos cruzados del CRM', () => {
  test('cambiar la etapa a mano de una conversación archivada la devuelve al tablero; cambiar otra cosa, no', async () => {
    const { org, s } = await setup();
    const ana = await person(org, 'Ana', { archived: true });
    const other = await patch(s, `/api/org/conversations/${ana.conversation.id}`, { priority: 'HIGH' });
    expect(other.status).toBe(200);
    expect(other.body.conversation.crmArchivedAt).not.toBeNull();
    const staged = await patch(s, `/api/org/conversations/${ana.conversation.id}`, { tags: ['Interesados'], crmMoveId: 'chat-123' });
    expect(staged.status).toBe(200);
    expect(staged.body.conversation.crmArchivedAt).toBeNull();
    expect((await s.agent.get('/api/org/campaigns/audience')).body.contacts[0].crmSegments).toEqual(['crm:embudo:interesados']);
  });

  test('la etapa sigue al estado real del chat: se cerró y el cliente volvió a escribir → vuelve a «Abiertas»', async () => {
    const { org, s } = await setup();
    // Cerrada con su etiqueta, y asignada a un agente (el caso que dejaba la etiqueta vieja).
    const owner = await prisma.user.findFirst({ where: { organizationId: org.id } });
    const ana = await person(org, 'Ana', { phone: '595981444555', status: 'CLOSED', tags: ['Derivado', 'Cerradas'] });
    await prisma.conversation.update({ where: { id: ana.conversation.id }, data: { assignedToId: owner.id } });
    const stageOf = async (name) => (await s.agent.get('/api/org/campaigns/audience')).body.contacts.find((c) => c.name === name).crmSegments;
    expect(await stageOf('Ana')).toEqual(['crm:embudo:cerradas']);

    const sock = { profilePictureUrl: jest.fn().mockResolvedValue(null) };
    await whatsapp.ingestMessages(org.id, sock, [{ key: { remoteJid: '595981444555@s.whatsapp.net', fromMe: false, id: 'reopen-1' }, pushName: 'Ana', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'Hola de nuevo' } }], false);
    const reopened = await prisma.conversation.findUnique({ where: { id: ana.conversation.id } });
    expect(reopened).toMatchObject({ status: 'OPEN', tags: ['Derivado'] }); // sigue con su agente, ya sin «Cerradas»
    expect(await stageOf('Ana')).toEqual(['crm:embudo:abiertas']);

    // Aunque la etiqueta haya quedado vieja por otro camino, manda el estado; Clientes/Interesados valen por su etiqueta.
    const vieja = await person(org, 'Beto Etiqueta Vieja', { status: 'OPEN', tags: ['Cerradas'] });
    const resuelta = await person(org, 'Caro Resuelta', { status: 'RESOLVED', tags: ['Abiertas'] });
    const cliente = await person(org, 'Dani Cliente', { status: 'CLOSED', tags: ['Clientes'] });
    expect(await stageOf('Beto Etiqueta Vieja')).toEqual(['crm:embudo:abiertas']);
    expect(await stageOf('Caro Resuelta')).toEqual(['crm:embudo:cerradas']);
    expect(await stageOf('Dani Cliente')).toEqual(['crm:embudo:clientes']);
    const dir = (await s.agent.get('/api/org/contacts/directory?limit=50')).body.contacts;
    expect(dir.find((c) => c.name === 'Beto Etiqueta Vieja').crmStage.key).toBe('abiertas');
    expect(vieja.contact.id && resuelta.contact.id && cliente.contact.id).toBeTruthy();
  });

  test('borrar los contactos importados no se lleva a quien tiene una tarjeta en un tablero', async () => {
    const { org, owner, s } = await setup();
    const conTarjeta = await person(org, 'Importado Con Tarjeta', { chat: false, contactTags: [whatsappSync.IMPORTED_TAG] });
    await person(org, 'Importado Suelto', { chat: false, contactTags: [whatsappSync.IMPORTED_TAG] });
    const board = (await post(s, '/api/org/crm/boards', { name: 'Pedidos', stages: ['Recibido', 'Entregado'] })).body.board;
    await post(s, `/api/org/crm/boards/${board.id}/cards`, { contactId: conTarjeta.contact.id });
    await whatsappSync.deleteImported(org.id, 'contacts', owner.id);
    expect(names(await prisma.contact.findMany({ where: { organizationId: org.id } }))).toEqual(['Importado Con Tarjeta']);
    expect(await prisma.crmCard.count({ where: { boardId: board.id } })).toBe(1);
  });
});
