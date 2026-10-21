const request = require('supertest');
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const { clearServicesCache } = require('../src/lib/orgServices');

// Servicios por cliente (superadmin → Clientes y cobros): WhatsApp, Facebook/Instagram o ambos.
const ENV = { ...process.env };

afterAll(async () => {
  process.env = ENV;
  await resetDb();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDb();
  clearServicesCache();
  process.env.FACEBOOK_PANEL_PASSWORD = 'panel-secret';
  process.env.FACEBOOK_PANEL_ORG_IDS = '*';
});

async function client(services = {}) {
  const suffix = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
  const organization = await createOrganization(prisma, { slug: `svc-${suffix}` });
  await prisma.organization.update({ where: { id: organization.id }, data: { trialEndsAt: new Date(Date.now() + 3600 * 1000), ...services } });
  const owner = await createUser(prisma, { organizationId: organization.id, email: `owner${suffix}@svc.test`, role: 'OWNER' });
  return { organization, ...(await loginAgent(app, owner.email)) };
}

async function superadmin() {
  await createUser(prisma, { organizationId: null, email: 'root@svc.test', role: 'SUPERADMIN' });
  return loginAgent(app, 'root@svc.test');
}

describe('servicios por cliente', () => {
  test('por defecto un cliente nuevo tiene solo WhatsApp', async () => {
    const { agent, user } = await client();
    expect(user.organization.services).toEqual({ whatsapp: true, facebook: false, affiliate: false });
    expect((await agent.get('/api/org/contacts')).status).toBe(200);
    expect((await agent.get('/api/org/facebook/status')).body).toEqual({ enabled: false });
    expect((await agent.get('/api/facebook/authz')).status).toBe(403);
  });

  test('solo Facebook: WhatsApp bloqueado (403 SERVICE_DISABLED), cuenta y Facebook abiertos', async () => {
    const { agent, user } = await client({ whatsappEnabled: false, facebookEnabled: true });
    expect(user.organization.services).toEqual({ whatsapp: false, facebook: true, affiliate: false });
    for (const path of ['/api/org/contacts', '/api/org/conversations', '/api/org/campaigns', '/api/org/dashboard-stats']) {
      const res = await agent.get(path);
      expect([path, res.status, res.body.code]).toEqual([path, 403, 'SERVICE_DISABLED']);
    }
    for (const path of ['/api/org/users', '/api/org/permissions', '/api/org/whatsapp/status', '/api/org/facebook/status', '/api/org/billing/status']) {
      const res = await agent.get(path);
      expect([path, res.status]).not.toEqual([path, 403]);
    }
    expect((await agent.get('/api/org/facebook/status')).body).toEqual({ enabled: true });
    expect((await agent.get('/api/facebook/authz')).status).toBe(204);
  });

  test('ambos servicios: todo abierto', async () => {
    const { agent } = await client({ whatsappEnabled: true, facebookEnabled: true });
    expect((await agent.get('/api/org/contacts')).status).toBe(200);
    expect((await agent.get('/api/facebook/authz')).status).toBe(204);
  });

  test('la API pública (WhatsApp) no trabaja para un cliente solo-Facebook', async () => {
    const { organization, agent, csrfToken } = await client();
    const created = await agent.post('/api/org/api-keys').set('X-CSRF-Token', csrfToken).send({ name: 'ERP' });
    const secret = created.body.secret;
    expect((await request(app).get('/api/v1/me').set('Authorization', `Bearer ${secret}`)).status).toBe(200);
    await prisma.organization.update({ where: { id: organization.id }, data: { whatsappEnabled: false, facebookEnabled: true } });
    clearServicesCache(organization.id);
    const blocked = await request(app).get('/api/v1/me').set('Authorization', `Bearer ${secret}`);
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe('SERVICE_DISABLED');
  });

  test('superadmin cambia los servicios; nunca puede dejarlo sin ninguno', async () => {
    const { organization, agent: owner } = await client();
    const sa = await superadmin();
    const patch = (body) => sa.agent.patch(`/api/superadmin/organizations/${organization.id}`).set('X-CSRF-Token', sa.csrfToken).send(body);

    const onlyFb = await patch({ whatsappEnabled: false, facebookEnabled: true });
    expect(onlyFb.status).toBe(200);
    expect(onlyFb.body.organization.services).toEqual({ whatsapp: false, facebook: true });
    // Se aplica al instante (caché limpiada): el cliente ya no ve WhatsApp.
    expect((await owner.get('/api/org/contacts')).status).toBe(403);

    expect((await patch({ whatsappEnabled: false, facebookEnabled: false })).status).toBe(400);
    expect((await patch({ facebookEnabled: false })).status).toBe(400); // quedaría sin ninguno

    const both = await patch({ whatsappEnabled: true, facebookEnabled: true });
    expect(both.body.organization.services).toEqual({ whatsapp: true, facebook: true });
    expect((await owner.get('/api/org/contacts')).status).toBe(200);

    const overview = await sa.agent.get('/api/superadmin/billing/overview');
    expect(overview.body.customers.find((c) => c.id === organization.id).services).toEqual({ whatsapp: true, facebook: true });

    const logs = await prisma.auditLog.findMany({ where: { organizationId: organization.id, action: 'organization.services_changed' } });
    expect(logs.length).toBeGreaterThanOrEqual(2);
  });

  test('supervisor de paneles: sin Facebook habilitado, su panel se apaga', async () => {
    const { organization } = await client({ facebookEnabled: false });
    const res = await request(app).post('/api/facebook/internal/plan-status').set('x-niro-internal', 'panel-secret').send({ orgIds: [organization.id] });
    expect(res.body.blocked).toEqual([organization.id]);
  });
});
