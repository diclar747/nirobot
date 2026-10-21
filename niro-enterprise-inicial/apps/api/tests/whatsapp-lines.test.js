const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const lines = require('../src/lib/whatsappLines');

afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); });

async function ownerOrg({ maxLines } = {}) {
  const org = await createOrganization(prisma, { slug: `wl-${Date.now()}-${Math.random().toString(36).slice(2, 7)}` });
  const data = { paidUntil: new Date(Date.now() + 30 * 24 * 3600 * 1000) };
  if (maxLines) {
    const plan = await prisma.plan.create({ data: { name: `Plan ${maxLines}L`, priceGs: 50000, maxAgents: 2, maxLines } });
    data.planId = plan.id;
  }
  await prisma.organization.update({ where: { id: org.id }, data });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner-${org.id}@wl.test`, role: 'OWNER' });
  const session = await loginAgent(app, owner.email);
  return { org, ...session };
}

describe('whatsappLines: helper de líneas', () => {
  test('createLine crea una línea NO por defecto con sessionKey = id propio y posición creciente', async () => {
    const org = await createOrganization(prisma, { slug: `wl-h-${Date.now()}` });
    await lines.getOrCreateDefaultLine(org.id); // posición 0
    const a = await lines.createLine(org.id, { name: 'Ventas' });
    const b = await lines.createLine(org.id, {});
    expect(a).toMatchObject({ organizationId: org.id, name: 'Ventas', isDefault: false });
    expect(a.sessionKey).toBe(a.id);
    expect(a.position).toBe(1);
    expect(b.position).toBe(2);
    expect(b.name).toMatch(/WhatsApp/);
    // La por defecto sigue siendo la del organizationId.
    const def = await prisma.whatsappLine.findFirst({ where: { organizationId: org.id, isDefault: true } });
    expect(def.id).toBe(org.id);
  });

  test('lineForSessionKey resuelve el contexto y markLineConnected guarda el número', async () => {
    const org = await createOrganization(prisma, { slug: `wl-ctx-${Date.now()}` });
    const line = await lines.createLine(org.id, { name: 'Soporte' });
    const resolved = await lines.lineForSessionKey(line.sessionKey);
    expect(resolved).toMatchObject({ id: line.id, organizationId: org.id, isDefault: false });
    await lines.markLineConnected(line.sessionKey, { phone: '595991112233' });
    expect((await lines.getLine(org.id, line.id)).phone).toBe('595991112233');
  });

  test('renameLine valida nombre vacío', async () => {
    const org = await createOrganization(prisma, { slug: `wl-rn-${Date.now()}` });
    const line = await lines.createLine(org.id, { name: 'X' });
    await expect(lines.renameLine(org.id, line.id, '   ')).rejects.toMatchObject({ status: 400 });
    const ok = await lines.renameLine(org.id, line.id, 'Nuevo');
    expect(ok.name).toBe('Nuevo');
  });
});

describe('Rutas /api/org/whatsapp/lines', () => {
  test('GET /lines garantiza la línea por defecto y devuelve el tope del plan', async () => {
    const { agent } = await ownerOrg({ maxLines: 2 });
    const res = await agent.get('/api/org/whatsapp/lines');
    expect(res.status).toBe(200);
    expect(res.body.lines).toHaveLength(1);
    expect(res.body.lines[0]).toMatchObject({ isDefault: true, status: 'disconnected' });
    expect(res.body.limit).toMatchObject({ maxLines: 2, linesUsed: 1, full: false });
  });

  test('GET /lines lista también las líneas adicionales', async () => {
    const { agent, org } = await ownerOrg({ maxLines: 3 });
    await lines.getOrCreateDefaultLine(org.id);
    await lines.createLine(org.id, { name: 'Ventas' });
    const res = await agent.get('/api/org/whatsapp/lines');
    expect(res.body.lines).toHaveLength(2);
    expect(res.body.limit).toMatchObject({ maxLines: 3, linesUsed: 2, full: false });
    expect(res.body.lines.map((l) => l.name)).toContain('Ventas');
  });

  test('POST /lines rechaza con 409 cuando se llegó al tope del plan', async () => {
    const { agent, csrfToken } = await ownerOrg({ maxLines: 1 });
    // La línea por defecto ya llena el cupo de 1.
    const res = await agent.post('/api/org/whatsapp/lines').set('X-CSRF-Token', csrfToken).send({ name: 'Otra' });
    expect(res.status).toBe(409);
    expect(res.body.error || res.body.message).toMatch(/plan/i);
  });

  test('DELETE de la línea principal se rechaza (409) y una inexistente da 404', async () => {
    const { agent, csrfToken, org } = await ownerOrg({ maxLines: 3 });
    const def = await lines.getOrCreateDefaultLine(org.id);
    const resDefault = await agent.delete(`/api/org/whatsapp/lines/${def.id}`).set('X-CSRF-Token', csrfToken);
    expect(resDefault.status).toBe(409);
    const resMissing = await agent.delete('/api/org/whatsapp/lines/noexiste').set('X-CSRF-Token', csrfToken);
    expect(resMissing.status).toBe(404);
  });

  test('DELETE de una línea adicional la quita del listado', async () => {
    const { agent, csrfToken, org } = await ownerOrg({ maxLines: 3 });
    const line = await lines.createLine(org.id, { name: 'Temporal' });
    const res = await agent.delete(`/api/org/whatsapp/lines/${line.id}`).set('X-CSRF-Token', csrfToken);
    expect(res.status).toBe(200);
    expect(await prisma.whatsappLine.findUnique({ where: { id: line.id } })).toBeNull();
  });

  test('PATCH /lines/:id renombra la línea', async () => {
    const { agent, csrfToken, org } = await ownerOrg({ maxLines: 3 });
    const line = await lines.createLine(org.id, { name: 'Viejo' });
    const res = await agent.patch(`/api/org/whatsapp/lines/${line.id}`).set('X-CSRF-Token', csrfToken).send({ name: 'Marketing' });
    expect(res.status).toBe(200);
    expect(res.body.line.name).toBe('Marketing');
  });
});
