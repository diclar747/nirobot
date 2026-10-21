const request = require('supertest');
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const billing = require('../src/lib/billing');

// Página pública: planes reales por módulo, datos del programa de socios, pedido de demostración (con antispam y
// sin duplicados) y que pagar un plan habilite sus módulos.
// Los planes base (los de la migración) los usan otras pruebas: se guardan y se reponen al terminar.
let basePlans = [];
async function clearPlans() {
  await prisma.demoRequest.deleteMany();
  await prisma.billingPayment.deleteMany();
  await resetDb();
  await prisma.plan.deleteMany();
}
beforeAll(async () => { basePlans = await prisma.plan.findMany(); });
afterAll(async () => {
  await clearPlans();
  if (basePlans.length) await prisma.plan.createMany({ data: basePlans });
  await prisma.$disconnect();
});
beforeEach(clearPlans);

describe('página pública', () => {
  test('lista solo los planes activos, con su módulo, y el % de socios vigente', async () => {
    await prisma.plan.createMany({ data: [
      { name: 'WhatsApp Inicial', priceGs: 49000, maxAgents: 1, modules: 'whatsapp', sortOrder: 1 },
      { name: 'Redes', priceGs: 99000, maxAgents: 2, modules: 'social', sortOrder: 2 },
      { name: 'Todo Niro', priceGs: 149000, maxAgents: 3, modules: 'combined', popular: true, sortOrder: 3 },
      { name: 'Viejo', priceGs: 10000, maxAgents: 1, active: false, sortOrder: 4 }
    ] });
    const res = await request(app).get('/api/public/site/plans');
    expect(res.status).toBe(200);
    expect(res.body.plans.map((p) => [p.name, p.modules])).toEqual([['WhatsApp Inicial', 'whatsapp'], ['Redes', 'social'], ['Todo Niro', 'combined']]);
    expect(res.body.partner.rate).toBe(30);
    expect(res.body.trialHours).toBe(24);
    expect(res.body.plans[0]).not.toHaveProperty('createdAt');
  });

  test('pedido de demostración: valida, guarda y no duplica el mismo teléfono en el día', async () => {
    const bad = await request(app).post('/api/public/site/demo').send({ name: 'A', phone: '12' });
    expect(bad.status).toBe(400);
    const ok = await request(app).post('/api/public/site/demo').send({ name: 'Laura Benítez', company: 'Óptica Sur', phone: '+595 981 123 456', interest: 'social', message: 'Quiero programar publicaciones' });
    expect(ok.status).toBe(201);
    const again = await request(app).post('/api/public/site/demo').send({ name: 'Laura Benítez', phone: '+595981123456' });
    expect(again.body.duplicate).toBe(true);
    const rows = await prisma.demoRequest.findMany();
    expect(rows).toHaveLength(1); // antes del número local
    expect(rows[0]).toMatchObject({ name: 'Laura Benítez', company: 'Óptica Sur', phone: '+595981123456', interest: 'social', status: 'new' });
    const local = await request(app).post('/api/public/site/demo').send({ name: 'Rubén Ortiz', phone: '0982 333 444' });
    expect(local.status).toBe(201);
    expect((await prisma.demoRequest.findUnique({ where: { id: local.body.id } })).phone).toBe('+595982333444');
  });

  test('el campo trampa descarta bots sin avisarles', async () => {
    const res = await request(app).post('/api/public/site/demo').send({ name: 'Bot', phone: '595981000000', website: 'http://spam.example' });
    expect(res.status).toBe(201);
    expect(await prisma.demoRequest.count()).toBe(0);
  });

  test('el superadmin ve los pedidos y los marca como contactados', async () => {
    await prisma.demoRequest.create({ data: { name: 'Carlos', phone: '595981222333' } });
    await createUser(prisma, { organizationId: null, email: 'root-demo@test.local', role: 'SUPERADMIN' });
    const admin = await loginAgent(app, 'root-demo@test.local');
    const list = await admin.agent.get('/api/superadmin/demo-requests');
    expect(list.status).toBe(200);
    expect(list.body.requests).toHaveLength(1);
    expect(list.body.requests[0]).not.toHaveProperty('ip');
    const upd = await admin.agent.patch(`/api/superadmin/demo-requests/${list.body.requests[0].id}`).set('x-csrf-token', admin.csrfToken).send({ status: 'contacted', note: 'Lo llamé, agenda el jueves' });
    expect(upd.body.request).toMatchObject({ status: 'contacted', note: 'Lo llamé, agenda el jueves' });
    const org = await createOrganization(prisma, { slug: `nodemo-${Date.now()}` });
    await createUser(prisma, { organizationId: org.id, email: 'owner-demo@test.local', role: 'OWNER' });
    const owner = await loginAgent(app, 'owner-demo@test.local');
    expect((await owner.agent.get('/api/superadmin/demo-requests')).status).toBe(403);
  });

  test('pagar un plan habilita sus módulos y no apaga los que ya tenía', async () => {
    const social = await prisma.plan.create({ data: { name: 'Redes', priceGs: 99000, maxAgents: 2, modules: 'social' } });
    const org = await createOrganization(prisma, { slug: `mod-${Date.now()}` });
    await prisma.organization.update({ where: { id: org.id }, data: { whatsappEnabled: true, facebookEnabled: false } });
    const payment = await prisma.billingPayment.create({ data: { organizationId: org.id, amount: 99000, periodDays: 30, planId: social.id, planName: social.name } });
    await billing.activatePayment(payment);
    const after = await prisma.organization.findUnique({ where: { id: org.id } });
    expect(after).toMatchObject({ facebookEnabled: true, whatsappEnabled: true, planId: social.id });
  });
});
