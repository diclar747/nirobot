const zlib = require('zlib');
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');
const notifications = require('../src/lib/crmNotifications');

// Importar contactos: lista pegada o archivo (CSV / Excel), números guardados con su código de país, etiqueta y
// etapa del CRM opcionales. Importar nunca envía mensajes.
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
let sendText;
beforeEach(async () => {
  await resetDb();
  sendText = jest.spyOn(whatsapp, 'sendText').mockImplementation(async () => 'WA-1');
  jest.spyOn(whatsapp, 'getStatus').mockImplementation(() => ({ status: 'connected', phone: '595980000000' }));
});
afterEach(() => jest.restoreAllMocks());

let seq = 0;
const post = (s, url, body) => s.agent.post(url).set('X-CSRF-Token', s.csrfToken).send(body || {});
const patch = (s, url, body) => s.agent.patch(url).set('X-CSRF-Token', s.csrfToken).send(body || {});
async function setup() {
  seq += 1;
  const org = await createOrganization(prisma, { slug: `imp-${Date.now()}-${seq}`, name: 'Pizzería Don Luis' });
  await prisma.organization.update({ where: { id: org.id }, data: { paidUntil: new Date(Date.now() + 20 * 24 * 3600 * 1000) } });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner${seq}@imp.test`, role: 'OWNER' });
  return { org, owner, s: await loginAgent(app, owner.email) };
}
const contactsOf = (org) => prisma.contact.findMany({ where: { organizationId: org.id }, orderBy: { phone: 'asc' }, select: { phone: true, name: true, tags: true } });

// Un .xlsx mínimo (ZIP con XML), como los que guarda Excel.
function zip(files) {
  const locals = []; const centrals = []; let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name); const raw = Buffer.from(content); const data = zlib.deflateRawSync(raw);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(nameBuf.length, 28); central.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data); centrals.push(central, nameBuf); offset += 30 + nameBuf.length + data.length;
  }
  const directory = Buffer.concat(centrals); const count = Object.keys(files).length;
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}
const XLSX = () => zip({
  '[Content_Types].xml': '<Types/>',
  'xl/sharedStrings.xml': '<sst><si><t>Teléfono</t></si><si><t>Nombre</t></si><si><r><t>Ana </t></r><r><t>Gómez &amp; Cía</t></r></si><si><t>0982 333 444</t></si><si><t>Carla</t></si></sst>',
  'xl/worksheets/sheet1.xml': '<worksheet><sheetData>'
    + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
    + '<row r="2"><c r="A2"><v>5.95981111222E11</v></c><c r="B2" t="s"><v>2</v></c></row>'
    + '<row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3" t="inlineStr"><is><t>Beto</t></is></c></row>'
    + '<row r="4"><c r="B4" t="s"><v>4</v></c><c r="C4"><v>983555666</v></c></row>'
    + '</sheetData></worksheet>'
});

describe('importar contactos', () => {
  test('lista pegada: los tres formatos del mismo número quedan como uno, con su código de país; sin nombre se guarda solo el número', async () => {
    const { org, s } = await setup();
    const text = ['0985768793,Claudio', '595985768793,Claudio', '985768793,Claudio', '0981 222 333', '+595 982-444-555 ; María José', 'Pedro Ruiz, 983666777', '5491155554444, Cliente Argentina', 'esto no es un número', '12345'].join('\n');
    const preview = await post(s, '/api/org/contacts/import/preview', { text });
    expect(preview.status).toBe(200);
    expect(preview.body.summary).toMatchObject({ total: 9, valid: 5, duplicates: 2, invalid: 2, existing: 0, fresh: 5 });
    expect(preview.body.recipients).toEqual([
      { phone: '595985768793', name: 'Claudio' }, { phone: '595981222333', name: null }, { phone: '595982444555', name: 'María José' },
      { phone: '595983666777', name: 'Pedro Ruiz' }, { phone: '5491155554444', name: 'Cliente Argentina' }
    ]);
    expect(preview.body.rows.find((r) => r.raw === '12345')).toMatchObject({ valid: false });
    expect(await prisma.contact.count({ where: { organizationId: org.id } })).toBe(0); // la vista previa no guarda nada

    const done = await post(s, '/api/org/contacts/import', { recipients: preview.body.recipients, tags: ['Lista octubre', ' lista octubre '.trim()] });
    expect(done.status).toBe(200);
    expect(done.body).toMatchObject({ total: 5, created: 5, existing: 0, stage: null });
    expect(await contactsOf(org)).toEqual([
      { phone: '5491155554444', name: 'Cliente Argentina', tags: ['Lista octubre'] },
      { phone: '595981222333', name: null, tags: ['Lista octubre'] },
      { phone: '595982444555', name: 'María José', tags: ['Lista octubre'] },
      { phone: '595983666777', name: 'Pedro Ruiz', tags: ['Lista octubre'] },
      { phone: '595985768793', name: 'Claudio', tags: ['Lista octubre'] }
    ]);
    expect(await prisma.conversation.count()).toBe(0); // sin etapa, no se crean chats
    expect(sendText).not.toHaveBeenCalled();
    // En la libreta se encuentran buscando como uno los escribe (con el 0 adelante), aunque estén guardados con 595.
    const search = async (q) => (await s.agent.get(`/api/org/contacts/directory?q=${encodeURIComponent(q)}`)).body.contacts.map((c) => c.phone);
    expect(await search('0985768793')).toEqual(['595985768793']);
    expect(await search('0981 222')).toEqual(['595981222333']);
    expect(await search('Pedro')).toEqual(['595983666777']);
  });

  test('volver a importar no duplica: completa el nombre que faltaba, no pisa el que ya estaba y suma etiquetas', async () => {
    const { org, s } = await setup();
    await prisma.contact.createMany({ data: [
      { organizationId: org.id, phone: '595981222333', name: null, tags: ['vip'] },
      { organizationId: org.id, phone: '595982444555', name: 'María (cargada a mano)', tags: [] }
    ] });
    const preview = await post(s, '/api/org/contacts/import/preview', { text: '0981222333, Juan Nuevo\n0982444555, Otro Nombre\n0983666777' });
    expect(preview.body.summary).toMatchObject({ valid: 3, existing: 2, fresh: 1 });
    expect(preview.body.rows.map((r) => r.exists)).toEqual([true, true, false]);
    const done = await post(s, '/api/org/contacts/import', { recipients: preview.body.recipients, tags: ['octubre'] });
    expect(done.body).toMatchObject({ total: 3, created: 1, existing: 2, updated: 2 });
    expect(await contactsOf(org)).toEqual([
      { phone: '595981222333', name: 'Juan Nuevo', tags: ['vip', 'octubre'] },
      { phone: '595982444555', name: 'María (cargada a mano)', tags: ['octubre'] },
      { phone: '595983666777', name: null, tags: ['octubre'] }
    ]);
    const again = await post(s, '/api/org/contacts/import', { recipients: preview.body.recipients, tags: ['octubre'] });
    expect(again.body).toMatchObject({ created: 0, existing: 3, updated: 0 });
    expect(await prisma.contact.count({ where: { organizationId: org.id } })).toBe(3);
    expect((await post(s, '/api/org/contacts/import', { recipients: [{ phone: '123' }] })).status).toBe(400);
  });

  test('archivos: CSV de Excel (punto y coma, acentos de Windows) y Excel .xlsx con el teléfono guardado como número', async () => {
    const { s } = await setup();
    const upload = (buffer, name) => s.agent.post('/api/org/contacts/import/preview').set('X-CSRF-Token', s.csrfToken).attach('file', buffer, name);
    const csv = await upload(Buffer.from('Nombre;Celular\r\nJosé Núñez;0981 222 333\r\nMaría;985768793\r\n', 'latin1'), 'contactos.csv');
    expect(csv.status).toBe(200);
    expect(csv.body.recipients).toEqual([{ phone: '595981222333', name: 'José Núñez' }, { phone: '595985768793', name: 'María' }]);

    const xlsx = await upload(XLSX(), 'contactos.xlsx');
    expect(xlsx.status).toBe(200);
    expect(xlsx.body.recipients).toEqual([
      { phone: '595981111222', name: 'Ana Gómez & Cía' }, { phone: '595982333444', name: 'Beto' }, { phone: '595983555666', name: 'Carla' }
    ]);
    expect(xlsx.body.summary).toMatchObject({ total: 3, valid: 3, invalid: 0 });

    const oldXls = await upload(Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.alloc(64)]), 'viejo.xls');
    expect(oldXls.status).toBe(400);
    expect(oldXls.body.error).toMatch(/\.xlsx o como \.csv/);
    expect((await upload(Buffer.from('PK\u0003\u0004 esto no es un excel'), 'roto.xlsx')).status).toBe(400);
    expect((await post(s, '/api/org/contacts/import/preview', { text: '   ' })).status).toBe(400);
  });

  test('con una etapa del embudo: entran a esa columna sin enviar avisos ni tapar la bandeja; los que ya estaban conservan su etapa', async () => {
    const { org, s } = await setup();
    const funnel = (await s.agent.get('/api/org/crm/boards')).body.boards[0];
    const pendientes = funnel.stages.find((x) => x.systemKey === 'pendientes');
    // Avisos prendidos en la etapa de destino: importar igual no envía nada.
    await patch(s, `/api/org/crm/stages/${pendientes.id}`, { notifyEnabled: true, messageTemplate: 'Hola {nombre_cliente}' });
    await patch(s, `/api/org/crm/boards/${funnel.id}`, { notifyEnabled: true });
    await patch(s, '/api/org/settings', { crmNotificationsEnabled: true });
    // Ya existían: uno con chat activo como cliente, otro archivado del tablero.
    const cliente = await prisma.contact.create({ data: { organizationId: org.id, phone: '595981000001', name: 'Ya Cliente' } });
    const chat = await prisma.conversation.create({ data: { organizationId: org.id, contactId: cliente.id, channel: 'whatsapp', tags: ['Clientes'] } });
    const archivado = await prisma.contact.create({ data: { organizationId: org.id, phone: '595981000002', name: 'Archivado' } });
    await prisma.conversation.create({ data: { organizationId: org.id, contactId: archivado.id, channel: 'whatsapp', crmArchivedAt: new Date() } });

    const recipients = [{ phone: '0981000001' }, { phone: '0981000002' }, { phone: '0981000003', name: 'Nuevo Uno' }, { phone: '981000004' }];
    const done = await post(s, '/api/org/contacts/import', { recipients, segment: 'crm:embudo:pendientes' });
    expect(done.status).toBe(200);
    expect(done.body.stage).toMatchObject({ label: 'Embudo de ventas · Pendientes', created: 2, moved: 1, kept: 1 });

    const audience = (await s.agent.get('/api/org/campaigns/audience')).body.contacts;
    const stageOf = (phone) => audience.find((c) => c.phone === phone).crmSegments;
    expect(stageOf('595981000001')).toEqual(['crm:embudo:clientes']);   // conserva la suya
    expect(stageOf('595981000002')).toEqual(['crm:embudo:pendientes']); // volvió al tablero en la etapa elegida
    expect(stageOf('595981000003')).toEqual(['crm:embudo:pendientes']);
    expect(stageOf('595981000004')).toEqual(['crm:embudo:pendientes']);
    // Los chats nuevos quedan detrás de los que ya tenían actividad.
    const created = await prisma.conversation.findFirst({ where: { contact: { phone: '595981000003' } } });
    expect(created).toMatchObject({ status: 'PENDING', tags: ['Pendientes'], channel: 'whatsapp' });
    expect(created.updatedAt.getTime()).toBeLessThan(chat.updatedAt.getTime());
    const inbox = (await s.agent.get('/api/org/conversations')).body.conversations;
    expect(inbox[0].contact.phone).not.toBe('595981000003');

    // Pidiéndolo expresamente, también se cambia la etapa de los que ya estaban (sin reordenar la bandeja).
    const moved = await post(s, '/api/org/contacts/import', { recipients: [{ phone: '0981000001' }], segment: 'crm:embudo:pendientes', moveExisting: true });
    expect(moved.body.stage).toMatchObject({ created: 0, moved: 1, kept: 0 });
    const after = await prisma.conversation.findUnique({ where: { id: chat.id } });
    expect(after).toMatchObject({ status: 'PENDING', tags: ['Pendientes'] });
    expect(after.updatedAt.getTime()).toBe(chat.updatedAt.getTime());

    await notifications.process(org.id);
    expect(sendText).not.toHaveBeenCalled();
    expect(await prisma.crmStageNotification.count()).toBe(0);
    // Si el contacto escribe, su chat importado se usa (no se crea otro).
    await whatsapp.ingestMessages(org.id, { profilePictureUrl: jest.fn().mockResolvedValue(null) }, [{ key: { remoteJid: '595981000003@s.whatsapp.net', fromMe: false, id: 'imp-1' }, pushName: 'Nuevo', messageTimestamp: Math.floor(Date.now() / 1000), message: { conversation: 'Hola' } }], false);
    expect(await prisma.conversation.count({ where: { contact: { phone: '595981000003' } } })).toBe(1);
  });

  test('con una etapa de un tablero propio: crea las tarjetas, no duplica y respeta permisos y empresas', async () => {
    const { org, s } = await setup();
    const board = (await post(s, '/api/org/crm/boards', { name: 'Pedida', stages: ['Pendiente', 'Aprobado'] })).body.board;
    const [pendiente, aprobado] = board.stages;
    const segment = (stage) => `crm:etapa:${stage.id}`;
    const recipients = [{ phone: '0981000010', name: 'Uno' }, { phone: '0981000011' }];
    const first = await post(s, '/api/org/contacts/import', { recipients, segment: segment(pendiente), tags: ['mayoristas'] });
    expect(first.body.stage).toMatchObject({ label: 'Pedida · Pendiente', created: 2, moved: 0, kept: 0 });
    expect(await prisma.conversation.count()).toBe(0); // un tablero propio no necesita chats
    const cards = () => prisma.crmCard.findMany({ where: { boardId: board.id }, select: { stageId: true, archivedAt: true } });
    expect((await cards()).map((c) => c.stageId)).toEqual([pendiente.id, pendiente.id]);

    // Importar de nuevo a otra etapa: sin pedirlo, las tarjetas quedan donde estaban.
    const kept = await post(s, '/api/org/contacts/import', { recipients: [...recipients, { phone: '0981000012' }], segment: segment(aprobado) });
    expect(kept.body.stage).toMatchObject({ created: 1, moved: 0, kept: 2 });
    const moved = await post(s, '/api/org/contacts/import', { recipients, segment: segment(aprobado), moveExisting: true });
    expect(moved.body.stage).toMatchObject({ created: 0, moved: 2, kept: 0 });
    expect((await cards()).map((c) => c.stageId)).toEqual([aprobado.id, aprobado.id, aprobado.id]);
    expect(await prisma.crmStageNotification.count()).toBe(0);
    const placements = (await s.agent.get('/api/org/crm/placements')).body.placements;
    expect(placements.map((p) => `${p.boardName}·${p.stageName}`)).toEqual(['Pedida·Aprobado', 'Pedida·Aprobado', 'Pedida·Aprobado']);

    // Una etapa que no existe (o de otra empresa) se rechaza; un agente sin CRM importa, pero sin elegir etapa.
    expect((await post(s, '/api/org/contacts/import', { recipients, segment: 'crm:etapa:noexiste' })).status).toBe(400);
    const other = await setup();
    expect((await post(other.s, '/api/org/contacts/import', { recipients, segment: segment(aprobado) })).status).toBe(400);
    expect(await prisma.contact.count({ where: { organizationId: other.org.id } })).toBe(0);
    const agent = await createUser(prisma, { organizationId: org.id, email: `agente${seq}@imp.test`, role: 'AGENT' });
    await prisma.user.update({ where: { id: agent.id }, data: { permissions: { crm: false } } });
    const a = await loginAgent(app, agent.email);
    expect((await post(a, '/api/org/contacts/import', { recipients: [{ phone: '0981000020' }], segment: segment(pendiente) })).status).toBe(403);
    expect((await post(a, '/api/org/contacts/import', { recipients: [{ phone: '0981000020' }] })).status).toBe(200);
    const log = await prisma.auditLog.findFirst({ where: { organizationId: org.id, action: 'contact.imported' }, orderBy: { createdAt: 'desc' } });
    expect(log.metadata).toMatchObject({ total: 1, created: 1, stage: null });
  });
});
