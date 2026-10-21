const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const microCache = require('../src/lib/microCache');

// Cachés de rendimiento: nunca deben dejar pasar a alguien desactivado ni con un rol viejo, y las estadísticas
// compartidas se calculan una sola vez aunque lleguen muchos pedidos a la vez.
beforeEach(async () => { await resetDb(); microCache.clear(); });
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });

async function setup() {
  const org = await createOrganization(prisma, { slug: `perf-${Date.now()}` });
  await prisma.organization.update({ where: { id: org.id }, data: { trialEndsAt: new Date(Date.now() + 3600 * 1000) } });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner-${org.slug}@p.test`, role: 'OWNER' });
  const agent = await createUser(prisma, { organizationId: org.id, email: `agent-${org.slug}@p.test`, role: 'AGENT' });
  return { org, owner, agent };
}

describe('cachés de sesión', () => {
  test('desactivar a un usuario corta su sesión en el acto', async () => {
    const { agent } = await setup();
    const s = await loginAgent(app, agent.email);
    expect((await s.agent.get('/api/org/conversations')).status).toBe(200);
    await prisma.user.update({ where: { id: agent.id }, data: { active: false } });
    expect((await s.agent.get('/api/org/conversations')).status).toBe(401);
  });

  test('cambiar el rol se aplica en el acto', async () => {
    const { agent } = await setup();
    const s = await loginAgent(app, agent.email);
    expect((await s.agent.get('/api/org/users')).status).toBe(403);
    await prisma.user.update({ where: { id: agent.id }, data: { role: 'ADMIN' } });
    expect((await s.agent.get('/api/org/users')).status).toBe(200);
  });

  test('desactivar la organización corta la sesión en el acto', async () => {
    const { org, owner } = await setup();
    const s = await loginAgent(app, owner.email);
    expect((await s.agent.get('/api/org')).status).toBe(200);
    await prisma.organization.update({ where: { id: org.id }, data: { active: false } });
    expect((await s.agent.get('/api/org')).status).toBe(401);
  });

  test('el plan vencido bloquea en el acto (no espera a que venza la caché)', async () => {
    const { org, owner } = await setup();
    const s = await loginAgent(app, owner.email);
    expect((await s.agent.get('/api/org/conversations')).status).toBe(200);
    await prisma.organization.update({ where: { id: org.id }, data: { trialEndsAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - 3 * 86400000) } });
    expect((await s.agent.get('/api/org/conversations')).status).toBe(402);
  });
});

describe('estadísticas compartidas', () => {
  test('pedidos simultáneos calculan una sola vez', async () => {
    let runs = 0;
    const compute = async () => { runs += 1; await new Promise((r) => setTimeout(r, 30)); return { n: runs }; };
    const results = await Promise.all(Array.from({ length: 10 }, () => microCache.cached('k', 5000, compute)));
    expect(runs).toBe(1);
    expect(results.every((r) => r.n === 1)).toBe(true);
    expect((await microCache.cached('k', 5000, compute)).n).toBe(1);
  });

  test('un error no queda guardado', async () => {
    let runs = 0;
    await expect(microCache.cached('e', 5000, async () => { runs += 1; throw new Error('falló'); })).rejects.toThrow('falló');
    expect(await microCache.cached('e', 5000, async () => { runs += 1; return 'ok'; })).toBe('ok');
    expect(runs).toBe(2);
  });

  test('el inicio y los reportes responden igual con la caché', async () => {
    const { owner } = await setup();
    const s = await loginAgent(app, owner.email);
    const a = await s.agent.get('/api/org/dashboard-stats');
    const b = await s.agent.get('/api/org/dashboard-stats');
    expect(a.status).toBe(200);
    expect(b.body).toEqual(a.body);
    const r = await s.agent.get('/api/org/reports/summary?days=7');
    expect(r.status).toBe(200);
  });
});
