const request = require('supertest');
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization } = require('./helpers/auth');

// Puente panel de Facebook/Instagram → contactos de Niro: el prospecto que detecta la IA llega etiquetado.
const ENV = { ...process.env };
afterAll(async () => { process.env = ENV; await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); process.env.FACEBOOK_PANEL_PASSWORD = 'panel-secret'; });

async function orgFb(data = {}) {
  const org = await createOrganization(prisma, { slug: `fbct-${Date.now()}${Math.random().toString(36).slice(2, 6)}` });
  await prisma.organization.update({ where: { id: org.id }, data: { trialEndsAt: new Date(Date.now() + 3600 * 1000), facebookEnabled: true, ...data } });
  return org;
}
const BASE = '/api/facebook/internal/contacts';
const asPanel = (org, body) => request(app).post(BASE).set('x-niro-internal', 'panel-secret').set('x-niro-org', org.id).send(body);

test('sin la contraseña técnica, sin Facebook habilitado o con datos inválidos no crea nada', async () => {
  const org = await orgFb();
  expect((await request(app).post(BASE).set('x-niro-org', org.id).send({ phone: '0981123456' })).status).toBe(403);
  expect((await asPanel(await orgFb({ facebookEnabled: false }), { phone: '0981123456' })).status).toBe(403);
  expect((await asPanel(org, { phone: '12' })).status).toBe(400);
  expect((await asPanel(org, { name: 'Sin teléfono' })).status).toBe(400);
  expect(await prisma.contact.count()).toBe(0);
});

test('crea el contacto con el teléfono internacional y sus etiquetas; si ya existe, suma etiquetas sin pisar nada', async () => {
  const org = await orgFb();
  const created = await asPanel(org, { phone: '0981 123 456', name: 'María González', tags: ['Facebook', 'Prospecto IA', 'Consulta de precio'] });
  expect(created.status).toBe(201);
  expect(created.body).toMatchObject({ created: true, contact: { phone: '595981123456', name: 'María González', tags: ['Facebook', 'Prospecto IA', 'Consulta de precio'] } });

  // Mismo número escrito de otra forma: es el mismo contacto. Conserva nombre y etiquetas y suma las nuevas.
  await prisma.contact.update({ where: { id: created.body.contact.id }, data: { tags: { push: 'Cliente VIP' } } });
  const again = await asPanel(org, { phone: '+595 981 123456', name: 'Otro nombre', tags: ['Facebook', 'Interés de compra'] });
  expect(again.status).toBe(200);
  expect(again.body.created).toBe(false);
  expect(again.body.contact).toMatchObject({ id: created.body.contact.id, name: 'María González' });
  expect(again.body.contact.tags).toEqual(['Facebook', 'Prospecto IA', 'Consulta de precio', 'Cliente VIP', 'Interés de compra']);
  expect(await prisma.contact.count({ where: { organizationId: org.id } })).toBe(1);

  // Otra empresa con el mismo teléfono: contacto aparte.
  const other = await orgFb();
  expect((await asPanel(other, { phone: '981123456', tags: ['Facebook'] })).body).toMatchObject({ created: true, contact: { phone: '595981123456' } });
  expect(await prisma.contact.count()).toBe(2);
  expect(await prisma.auditLog.count({ where: { action: { in: ['contact.created_from_facebook', 'contact.tagged_from_facebook'] } } })).toBe(3);
});
