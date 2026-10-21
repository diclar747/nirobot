const fs = require('fs');
const path = require('path');
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const billing = require('../src/lib/billing');
const lines = require('../src/lib/whatsappLines');

afterAll(async () => {
  await resetDb();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDb();
});

// Statement de backfill extraído de la migración real (no una copia a mano): así el test cubre el SQL que corre en prod.
const MIGRATION_SQL = fs.readFileSync(
  path.join(__dirname, '..', 'prisma', 'migrations', '20261016140000_whatsapp_multiline', 'migration.sql'),
  'utf8'
);
const BACKFILL_INSERT = MIGRATION_SQL
  .split(';')
  .map((s) => s.trim())
  .find((s) => /INSERT INTO "WhatsappLine"/i.test(s));

describe('Migración retrocompatible: backfill de la línea por defecto', () => {
  test('el INSERT de la migración crea 1 línea por defecto por organización con WhatsApp', async () => {
    const withWa = await createOrganization(prisma, { slug: `ml-wa-${Date.now()}` });
    const fbOnly = await createOrganization(prisma, { slug: `ml-fb-${Date.now()}` });
    await prisma.organization.update({ where: { id: fbOnly.id }, data: { whatsappEnabled: false, facebookEnabled: true } });

    expect(BACKFILL_INSERT).toBeTruthy();
    await prisma.$executeRawUnsafe(BACKFILL_INSERT);

    const waLines = await prisma.whatsappLine.findMany({ where: { organizationId: withWa.id } });
    expect(waLines).toHaveLength(1);
    expect(waLines[0]).toMatchObject({ id: withWa.id, sessionKey: withWa.id, isDefault: true, position: 0, name: 'WhatsApp' });

    // Una organización solo-Facebook no recibe línea.
    expect(await prisma.whatsappLine.count({ where: { organizationId: fbOnly.id } })).toBe(0);
  });

  test('las conversaciones existentes no se tocan: lineId queda null y sigue perteneciendo a la organización', async () => {
    const org = await createOrganization(prisma, { slug: `ml-conv-${Date.now()}` });
    const contact = await prisma.contact.create({ data: { organizationId: org.id, phone: '595990000000' } });
    const conv = await prisma.conversation.create({ data: { organizationId: org.id, contactId: contact.id } });

    await prisma.$executeRawUnsafe(BACKFILL_INSERT);

    const after = await prisma.conversation.findUnique({ where: { id: conv.id } });
    expect(after.lineId).toBeNull();
    expect(after.organizationId).toBe(org.id);
  });
});

describe('getOrCreateDefaultLine / backfillDefaultLines (idempotentes)', () => {
  test('crea la línea por defecto con id=sessionKey=organizationId y no duplica', async () => {
    const org = await createOrganization(prisma, { slug: `ml-def-${Date.now()}` });
    const first = await lines.getOrCreateDefaultLine(org.id);
    expect(first).toMatchObject({ id: org.id, organizationId: org.id, sessionKey: org.id, isDefault: true });

    const second = await lines.getOrCreateDefaultLine(org.id);
    expect(second.id).toBe(first.id);
    expect(await prisma.whatsappLine.count({ where: { organizationId: org.id } })).toBe(1);
  });

  test('backfillDefaultLines solo cubre organizaciones con WhatsApp sin líneas y es idempotente', async () => {
    const a = await createOrganization(prisma, { slug: `ml-bf-a-${Date.now()}` });
    const b = await createOrganization(prisma, { slug: `ml-bf-b-${Date.now()}` });
    await prisma.organization.update({ where: { id: b.id }, data: { whatsappEnabled: false } });

    const created = await lines.backfillDefaultLines();
    expect(created).toBe(1);
    expect(await prisma.whatsappLine.count({ where: { organizationId: a.id } })).toBe(1);
    expect(await prisma.whatsappLine.count({ where: { organizationId: b.id } })).toBe(0);

    // Segunda corrida: no crea nada nuevo.
    expect(await lines.backfillDefaultLines()).toBe(0);
  });
});

describe('Límite de líneas por plan', () => {
  async function orgWithPlan({ maxLines, paid = true }) {
    const plan = await prisma.plan.create({ data: { name: `Plan ${maxLines}L`, priceGs: 50000, maxAgents: 2, maxLines } });
    const org = await createOrganization(prisma, { slug: `ml-plan-${maxLines}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` });
    await prisma.organization.update({
      where: { id: org.id },
      data: { planId: plan.id, paidUntil: paid ? new Date(Date.now() + 30 * 24 * 3600 * 1000) : null }
    });
    return org;
  }

  test('plan de 1 línea: la línea por defecto ya llena el cupo', async () => {
    const org = await orgWithPlan({ maxLines: 1 });
    await lines.getOrCreateDefaultLine(org.id);
    const info = await billing.lineLimitInfo(org.id);
    expect(info).toMatchObject({ maxLines: 1, linesUsed: 1, full: true });
    await expect(billing.assertCanAddLine(org.id)).rejects.toMatchObject({ status: 409 });
  });

  test('plan de 2 líneas: con una conectada todavía se puede agregar otra', async () => {
    const org = await orgWithPlan({ maxLines: 2 });
    await lines.getOrCreateDefaultLine(org.id);
    const info = await billing.lineLimitInfo(org.id);
    expect(info).toMatchObject({ maxLines: 2, linesUsed: 1, full: false });
    await expect(billing.assertCanAddLine(org.id)).resolves.toMatchObject({ full: false });
  });

  test('en prueba gratuita el tope es 1 línea aunque el plan permita más', async () => {
    const plan = await prisma.plan.create({ data: { name: 'Plan 5L', priceGs: 50000, maxAgents: 4, maxLines: 5 } });
    const org = await createOrganization(prisma, { slug: `ml-trial-${Date.now()}` });
    // Sin paidUntil y recién creada → en prueba.
    await prisma.organization.update({ where: { id: org.id }, data: { planId: plan.id, trialEndsAt: new Date(Date.now() + 3600 * 1000) } });
    await lines.getOrCreateDefaultLine(org.id);
    const info = await billing.lineLimitInfo(org.id);
    expect(info).toMatchObject({ state: 'trial', maxLines: billing.TRIAL_MAX_LINES, full: true });
  });
});

describe('Superadmin: maxLines en los planes', () => {
  async function superadminSession() {
    const sa = await createUser(prisma, { organizationId: null, email: `root-ml-${Date.now()}@niro.test`, role: 'SUPERADMIN' });
    return loginAgent(app, sa.email);
  }

  test('crea un plan con maxLines y lo devuelve en el listado', async () => {
    const { agent, csrfToken } = await superadminSession();
    const res = await agent.post('/api/superadmin/plans').set('X-CSRF-Token', csrfToken)
      .send({ name: 'Manager', priceGs: 90000, maxAgents: 5, maxLines: 5, modules: 'whatsapp' });
    expect(res.status).toBe(201);
    expect(res.body.plan.maxLines).toBe(5);

    const list = await agent.get('/api/superadmin/plans');
    expect(list.body.plans.find((p) => p.id === res.body.plan.id).maxLines).toBe(5);
  });

  test('rechaza maxLines menor a 1', async () => {
    const { agent, csrfToken } = await superadminSession();
    const res = await agent.post('/api/superadmin/plans').set('X-CSRF-Token', csrfToken)
      .send({ name: 'Malo', priceGs: 90000, maxAgents: 1, maxLines: 0, modules: 'whatsapp' });
    expect(res.status).toBe(400);
  });

  test('un plan creado sin maxLines queda en 1 (retrocompatible)', async () => {
    const { agent, csrfToken } = await superadminSession();
    const res = await agent.post('/api/superadmin/plans').set('X-CSRF-Token', csrfToken)
      .send({ name: 'Basico', priceGs: 49000, maxAgents: 1, modules: 'whatsapp' });
    expect(res.status).toBe(201);
    expect(res.body.plan.maxLines).toBe(1);
  });
});
