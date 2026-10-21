const os = require('os');
const fs = require('fs');
const path = require('path');

// Biblioteca de imágenes: generar con IA (sin llamar a la IA real), subir, aprobar, identidad visual,
// límite diario, aislamiento entre empresas, uso en Estado de WhatsApp y puente con el panel de Facebook.
process.env.STORAGE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'niro-media-'));

const request = require('supertest');
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const niroAi = require('../src/lib/niroAi');
const whatsapp = require('../src/lib/whatsapp');
const media = require('../src/lib/mediaLibrary');

const ENV = { ...process.env };
const BASE = '/api/org/media-library';

// PNG mínimo con cabecera IHDR válida (ancho x alto), suficiente para leer medidas y tipo.
function fakePng(width, height) {
  const buf = Buffer.alloc(200, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

afterAll(async () => {
  process.env = ENV;
  await resetDb();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.aiUsageLog.deleteMany();
  await prisma.mediaAsset.deleteMany();
  await prisma.whatsappStatusPost.deleteMany();
  await resetDb();
  process.env.FACEBOOK_PANEL_PASSWORD = 'panel-secret';
  jest.spyOn(niroAi, 'isConfigured').mockReturnValue(true);
  jest.spyOn(niroAi, 'generateImage').mockImplementation(async (_prompt, opts) => {
    const [w, h] = opts.size.split('x').map(Number);
    return { buffer: fakePng(w, h), mimeType: 'image/png', model: 'niro-image', cost: 2500 };
  });
  jest.spyOn(whatsapp, 'getStatus').mockReturnValue({ status: 'connected', qr: null, phone: '595980000000' });
});
afterEach(() => jest.restoreAllMocks());

async function setup(role = 'OWNER', slug = `media-${Date.now()}${Math.random().toString(36).slice(2, 6)}`) {
  const org = await createOrganization(prisma, { slug });
  await prisma.organization.update({ where: { id: org.id }, data: { trialEndsAt: new Date(Date.now() + 3600 * 1000), facebookEnabled: true } });
  const email = `${role.toLowerCase()}-${slug}@test.local`;
  await createUser(prisma, { organizationId: org.id, email, role });
  const login = await loginAgent(app, email);
  return { org, ...login };
}
const post = (s, url) => s.agent.post(url).set('x-csrf-token', s.csrfToken);
const patch = (s, url) => s.agent.patch(url).set('x-csrf-token', s.csrfToken);

describe('biblioteca de imágenes', () => {
  test('genera con IA en el formato pedido, suma la identidad visual y queda pendiente de aprobación', async () => {
    const s = await setup();
    const brand = await s.agent.put(`${BASE}/brand`).set('x-csrf-token', s.csrfToken).send({ businessName: 'Pizzería Don Pepe', colors: ['#D32F2F', '#FFC107'], style: 'fotografía cálida', avoid: 'personas' });
    expect(brand.status).toBe(200);

    const res = await post(s, `${BASE}/generate`).send({ prompt: 'Pizza de muzzarella recién salida del horno', format: 'vertical' });
    expect(res.status).toBe(201);
    expect(res.body.asset).toMatchObject({ source: 'ai', format: 'vertical', width: 1024, height: 1792, approved: false, cost: 2500, mimeType: 'image/png' });
    const [prompt, opts] = niroAi.generateImage.mock.calls[0];
    expect(opts).toEqual({ size: '1024x1792', aspectRatio: '9:16' });
    expect(prompt).toContain('Pizzería Don Pepe');
    expect(prompt).toContain('#D32F2F');
    expect(prompt).toContain('Evitá: personas');
    expect(prompt).toContain('No inventes precios');
    expect(res.body.usage).toMatchObject({ today: 1, costToday: 2500 });

    const file = await s.agent.get(res.body.asset.fileUrl);
    expect(file.status).toBe(200);
    expect(file.headers['content-type']).toBe('image/png');
  });

  test('sin identidad visual si el usuario la apaga; el formato inválido se rechaza', async () => {
    const s = await setup();
    await s.agent.put(`${BASE}/brand`).set('x-csrf-token', s.csrfToken).send({ businessName: 'Marca X' });
    await post(s, `${BASE}/generate`).send({ prompt: 'Fondo abstracto azul', format: 'horizontal', useBrand: false });
    expect(niroAi.generateImage.mock.calls[0][0]).not.toContain('Marca X');
    expect((await post(s, `${BASE}/generate`).send({ prompt: 'Fondo abstracto azul', format: 'panorama' })).status).toBe(400);
    expect((await post(s, `${BASE}/generate`).send({ prompt: 'ab' })).status).toBe(400);
  });

  test('límite diario de imágenes por empresa', async () => {
    process.env.AI_IMAGE_DAILY_LIMIT_PER_ORG = '2';
    const s = await setup();
    expect((await post(s, `${BASE}/generate`).send({ prompt: 'Imagen número uno' })).status).toBe(201);
    expect((await post(s, `${BASE}/generate`).send({ prompt: 'Imagen número dos' })).status).toBe(201);
    const third = await post(s, `${BASE}/generate`).send({ prompt: 'Imagen número tres' });
    expect(third.status).toBe(429);
    expect(niroAi.generateImage).toHaveBeenCalledTimes(2);
    delete process.env.AI_IMAGE_DAILY_LIMIT_PER_ORG;
  });

  test('si la IA falla no se guarda nada ni se cobra', async () => {
    niroAi.generateImage.mockRejectedValueOnce(new niroAi.NiroAiError('Niro IA tardó demasiado en responder', 504));
    const s = await setup();
    const res = await post(s, `${BASE}/generate`).send({ prompt: 'Una imagen que falla' });
    expect(res.status).toBe(502);
    expect(await prisma.mediaAsset.count()).toBe(0);
    expect(await prisma.aiUsageLog.count()).toBe(0);
  });

  test('subir imágenes: detecta el formato y quedan aprobadas', async () => {
    const s = await setup();
    const res = await post(s, `${BASE}/upload`).attach('files', fakePng(1200, 628), { filename: 'portada.png', contentType: 'image/png' }).attach('files', fakePng(1080, 1080), { filename: 'feed.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    expect(res.body.assets.map((a) => [a.format, a.approved])).toEqual([['horizontal', true], ['square', true]]);
    const bad = await post(s, `${BASE}/upload`).attach('files', Buffer.from('hola'), { filename: 'x.txt', contentType: 'text/plain' });
    expect(bad.status).toBe(400);
  });

  test('aprobar: solo supervisor o administrador; publicar en Estado exige imagen aprobada', async () => {
    const owner = await setup('OWNER');
    const gen = await post(owner, `${BASE}/generate`).send({ prompt: 'Promo de fin de semana', format: 'vertical' });
    const id = gen.body.asset.id;
    await prisma.contact.create({ data: { organizationId: owner.org.id, name: 'Cliente', phone: '595981000001' } });
    const when = new Date(Date.now() + 3600 * 1000).toISOString();

    const sinAprobar = await post(owner, `${BASE}/${id}/whatsapp-status`).send({ mode: 'SCHEDULED', scheduledAt: when });
    expect(sinAprobar.status).toBe(409);

    const agentEmail = `agente-${owner.org.slug}@test.local`;
    await createUser(prisma, { organizationId: owner.org.id, email: agentEmail, role: 'AGENT' });
    const agent = { ...(await loginAgent(app, agentEmail)) };
    expect((await patch(agent, `${BASE}/${id}`).send({ approved: true })).status).toBe(403);

    const ok = await patch(owner, `${BASE}/${id}`).send({ approved: true });
    expect(ok.body.asset.approved).toBe(true);

    const pub = await post(owner, `${BASE}/${id}/whatsapp-status`).send({ mode: 'SCHEDULED', scheduledAt: when, caption: 'Este finde 2x1' });
    expect(pub.status).toBe(201);
    const saved = await prisma.whatsappStatusPost.findUnique({ where: { id: pub.body.post.id } });
    expect(saved).toMatchObject({ contentType: 'image', status: 'scheduled', caption: 'Este finde 2x1', mimeType: 'image/png' });
    expect((await prisma.mediaAsset.findUnique({ where: { id } })).usedCount).toBe(1);
  });

  test('una empresa no ve ni toca las imágenes de otra', async () => {
    const a = await setup();
    const b = await setup();
    const gen = await post(a, `${BASE}/generate`).send({ prompt: 'Imagen privada de A' });
    const id = gen.body.asset.id;
    expect((await b.agent.get(`${BASE}/${id}/file`)).status).toBe(404);
    expect((await patch(b, `${BASE}/${id}`).send({ title: 'robada' })).status).toBe(404);
    expect((await b.agent.delete(`${BASE}/${id}`).set('x-csrf-token', b.csrfToken)).status).toBe(404);
    expect((await b.agent.get(BASE)).body.assets).toHaveLength(0);
    expect((await a.agent.get(BASE)).body.assets).toHaveLength(1);
  });

  test('borrar elimina el registro y el archivo', async () => {
    const s = await setup();
    const gen = await post(s, `${BASE}/generate`).send({ prompt: 'Imagen para borrar' });
    const asset = await prisma.mediaAsset.findUnique({ where: { id: gen.body.asset.id } });
    const file = path.join(process.env.STORAGE_ROOT, asset.storageKey);
    expect(fs.existsSync(file)).toBe(true);
    expect((await s.agent.delete(`${BASE}/${asset.id}`).set('x-csrf-token', s.csrfToken)).status).toBe(200);
    expect(fs.existsSync(file)).toBe(false);
  });

  test('el panel de Facebook solo ve y descarga imágenes aprobadas de su empresa', async () => {
    const s = await setup();
    const pend = await post(s, `${BASE}/generate`).send({ prompt: 'Pendiente de revisar' });
    const up = await post(s, `${BASE}/upload`).attach('files', fakePng(1080, 1080), { filename: 'logo.png', contentType: 'image/png' });
    const panel = (req) => req.set('x-niro-internal', 'panel-secret').set('x-niro-org', s.org.id);
    const list = await panel(request(app).get('/api/facebook/internal/media'));
    expect(list.status).toBe(200);
    expect(list.body.assets.map((a) => a.id)).toEqual([up.body.assets[0].id]);
    expect((await panel(request(app).get(`/api/facebook/internal/media/${pend.body.asset.id}/file`))).status).toBe(409);
    const file = await panel(request(app).get(`/api/facebook/internal/media/${up.body.assets[0].id}/file`));
    expect(file.status).toBe(200);
    expect((await request(app).get('/api/facebook/internal/media').set('x-niro-org', s.org.id)).status).toBe(403);
  });

  test('lectura de medidas de JPEG y WebP', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(media.imageSize(jpeg)).toEqual({ width: 800, height: 600 });
    expect(media.formatFromSize(800, 600)).toBe('horizontal');
    expect(media.formatFromSize(1080, 1920)).toBe('vertical');
  });
});
