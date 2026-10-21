const request = require('supertest');
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');

// Puente panel de Facebook/Instagram → WhatsApp de Niro: Estado y grupos desde "Crear publicación".
const ENV = { ...process.env };
const GROUPS = [
  { id: '120363000000000001@g.us', name: 'Clientes VIP', size: 12, announce: false, canSend: true },
  { id: '120363000000000002@g.us', name: 'Avisos (solo admins)', size: 40, announce: true, canSend: false }
];

afterAll(async () => {
  process.env = ENV;
  await resetDb();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDb();
  process.env.FACEBOOK_PANEL_PASSWORD = 'panel-secret';
  jest.spyOn(whatsapp, 'getStatus').mockReturnValue({ status: 'connected', qr: null, phone: '595980000000' });
  jest.spyOn(whatsapp, 'listGroups').mockResolvedValue(GROUPS);
  jest.spyOn(whatsapp, 'sendText').mockResolvedValue('WAMSG1');
  jest.spyOn(whatsapp, 'sendMedia').mockResolvedValue('WAMSG2');
  jest.spyOn(whatsapp, 'sendStatusBroadcast').mockResolvedValue('WASTATUS1');
});
afterEach(() => jest.restoreAllMocks());

async function orgFb(data = {}) {
  const slug = `fbwa-${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  const org = await createOrganization(prisma, { slug });
  await prisma.organization.update({ where: { id: org.id }, data: { trialEndsAt: new Date(Date.now() + 3600 * 1000), facebookEnabled: true, ...data } });
  return org;
}
const asPanel = (req, org) => req.set('x-niro-internal', 'panel-secret').set('x-niro-org', org.id);
const BASE = '/api/facebook/internal/whatsapp';

describe('puente del panel de Facebook hacia WhatsApp', () => {
  test('sin la contraseña técnica o sin Facebook habilitado no entra nadie', async () => {
    const org = await orgFb();
    expect((await request(app).get(`${BASE}/state`).set('x-niro-org', org.id)).status).toBe(403);
    expect((await request(app).get(`${BASE}/state`).set('x-niro-internal', 'otra').set('x-niro-org', org.id)).status).toBe(403);
    const sinFb = await orgFb({ facebookEnabled: false });
    expect((await asPanel(request(app).get(`${BASE}/state`), sinFb)).status).toBe(403);
  });

  test('/state devuelve la conexión y los grupos de la cuenta conectada', async () => {
    const org = await orgFb();
    const res = await asPanel(request(app).get(`${BASE}/state`), org);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ enabled: true, connected: true, phone: '595980000000' });
    expect(res.body.groups.map((g) => g.name)).toEqual(['Clientes VIP', 'Avisos (solo admins)']);
    expect(res.body.groups[1].canSend).toBe(false);
  });

  test('cliente sin WhatsApp habilitado: state avisa que no está disponible', async () => {
    const org = await orgFb({ whatsappEnabled: false });
    const res = await asPanel(request(app).get(`${BASE}/state`), org);
    expect(res.body).toMatchObject({ enabled: false, connected: false, groups: [] });
    const envio = await asPanel(request(app).post(`${BASE}/group`), org).send({ groupId: GROUPS[0].id, text: 'hola' });
    expect(envio.status).toBe(403);
  });

  test('mensaje de texto a un grupo usa la conexión de WhatsApp de la organización', async () => {
    const org = await orgFb();
    const res = await asPanel(request(app).post(`${BASE}/group`), org).field('groupId', GROUPS[0].id).field('text', '¡Nueva promo!');
    expect(res.status).toBe(201);
    expect(res.body.group.name).toBe('Clientes VIP');
    expect(whatsapp.sendText).toHaveBeenCalledWith(org.id, GROUPS[0].id, '¡Nueva promo!');
  });

  test('imagen a un grupo: el texto va como pie de foto', async () => {
    const org = await orgFb();
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
    const res = await asPanel(request(app).post(`${BASE}/group`), org).field('groupId', GROUPS[0].id).field('text', 'Mirá esto').attach('file', png, { filename: 'promo.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    expect(whatsapp.sendMedia).toHaveBeenCalledWith(org.id, GROUPS[0].id, expect.objectContaining({ mimetype: 'image/png', caption: 'Mirá esto', fileName: 'promo.png' }));
  });

  test('grupos ajenos, inválidos o de solo administradores se rechazan sin enviar', async () => {
    const org = await orgFb();
    const ajeno = await asPanel(request(app).post(`${BASE}/group`), org).field('groupId', '999@g.us').field('text', 'x');
    expect(ajeno.status).toBe(404);
    const invalido = await asPanel(request(app).post(`${BASE}/group`), org).field('groupId', '595981000111@s.whatsapp.net').field('text', 'x');
    expect(invalido.status).toBe(400);
    const soloAdmins = await asPanel(request(app).post(`${BASE}/group`), org).field('groupId', GROUPS[1].id).field('text', 'x');
    expect(soloAdmins.status).toBe(409);
    expect(whatsapp.sendText).not.toHaveBeenCalled();
  });

  test('WhatsApp desconectado: 409 claro y no se envía nada', async () => {
    const org = await orgFb();
    whatsapp.getStatus.mockReturnValue({ status: 'disconnected', qr: null, phone: null });
    const res = await asPanel(request(app).post(`${BASE}/group`), org).field('groupId', GROUPS[0].id).field('text', 'hola');
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/no está conectado/i);
    expect(whatsapp.sendText).not.toHaveBeenCalled();
  });

  test('Estado de texto: se publica para los contactos y responde publicado', async () => {
    const org = await orgFb();
    await prisma.contact.createMany({ data: [
      { organizationId: org.id, name: 'Ana', phone: '595981000001' },
      { organizationId: org.id, name: 'Beto', phone: '595981000002' }
    ] });
    const res = await asPanel(request(app).post(`${BASE}/status`), org).field('text', 'Abrimos hasta las 20 hs');
    expect(res.status).toBe(201);
    expect(res.body.post).toMatchObject({ status: 'published', contentType: 'text', audienceCount: 2 });
    const [content, , jids] = whatsapp.sendStatusBroadcast.mock.calls[0].slice(1);
    expect(content).toEqual({ text: 'Abrimos hasta las 20 hs' });
    expect(jids).toEqual(expect.arrayContaining(['595981000001@s.whatsapp.net', '595981000002@s.whatsapp.net']));
  });

  test('Estado: el texto largo se recorta a 700 caracteres', async () => {
    const org = await orgFb();
    await prisma.contact.create({ data: { organizationId: org.id, name: 'Ana', phone: '595981000001' } });
    const res = await asPanel(request(app).post(`${BASE}/status`), org).field('text', 'a'.repeat(900));
    expect(res.status).toBe(201);
    expect(res.body.post.textContent.length).toBe(700);
  });

  test('Estado que WhatsApp rechaza: el panel recibe el error (no queda como publicado)', async () => {
    const org = await orgFb();
    await prisma.contact.create({ data: { organizationId: org.id, name: 'Ana', phone: '595981000001' } });
    whatsapp.sendStatusBroadcast.mockRejectedValue(new Error('WhatsApp cerró la conexión'));
    const res = await asPanel(request(app).post(`${BASE}/status`), org).field('text', 'Hola');
    expect(res.status).toBe(502);
    expect(res.body.error).toMatch(/cerró la conexión/);
    const posts = await prisma.whatsappStatusPost.findMany({ where: { organizationId: org.id } });
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ status: 'failed', nextAttemptAt: null });
  }, 30000);
});
