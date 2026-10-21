// Mi perfil y fotos de perfil del equipo (para identificar a cada agente en el chat interno, usuarios y la barra).
const os = require('os');
const path = require('path');
process.env.STORAGE_ROOT = path.join(os.tmpdir(), `niro-profile-${process.pid}`);
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');

afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(resetDb);

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
let seq = 0;
async function team() {
  seq += 1;
  const org = await createOrganization(prisma, { slug: `pf-${seq}-${Date.now()}` });
  await prisma.organization.update({ where: { id: org.id }, data: { trialEndsAt: new Date(Date.now() + 3600000) } });
  const owner = await createUser(prisma, { organizationId: org.id, email: `o${seq}@pf.test`, role: 'OWNER' });
  const admin = await createUser(prisma, { organizationId: org.id, email: `ad${seq}@pf.test`, role: 'ADMIN' });
  const agent = await createUser(prisma, { organizationId: org.id, email: `ag${seq}@pf.test`, role: 'AGENT' });
  return { org, owner, admin, agent, asOwner: await loginAgent(app, owner.email), asAdmin: await loginAgent(app, admin.email), asAgent: await loginAgent(app, agent.email) };
}
const photo = (s, url, buffer = PNG, name = 'yo.png', type = 'image/png') => s.agent.post(url).set('X-CSRF-Token', s.csrfToken).attach('file', buffer, { filename: name, contentType: type });

describe('Mi perfil y fotos del equipo', () => {
  test('cada persona edita su nombre, teléfono y foto; la foto se ve en la sesión y se puede quitar', async () => {
    const { asAgent } = await team();
    const edited = await asAgent.agent.patch('/api/org/profile').set('X-CSRF-Token', asAgent.csrfToken).send({ name: 'Carla Gómez', phone: '595981222333' });
    expect(edited.status).toBe(200);
    expect(edited.body.profile).toMatchObject({ name: 'Carla Gómez', phone: '595981222333', avatarUrl: null });
    expect((await asAgent.agent.patch('/api/org/profile').set('X-CSRF-Token', asAgent.csrfToken).send({ phone: 'abc' })).status).toBe(400);

    const uploaded = await photo(asAgent, '/api/org/profile/avatar');
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.profile.avatarUrl).toMatch(/^\/api\/org\/profile\/avatar\/.+\.png$/);
    const image = await asAgent.agent.get(uploaded.body.profile.avatarUrl);
    expect(image.status).toBe(200);
    expect((await asAgent.agent.get('/api/auth/me')).body.user.avatarUrl).toBe(uploaded.body.profile.avatarUrl);

    expect((await photo(asAgent, '/api/org/profile/avatar', Buffer.from('%PDF'), 'doc.pdf', 'application/pdf')).status).toBe(400);
    const removed = await asAgent.agent.delete('/api/org/profile/avatar').set('X-CSRF-Token', asAgent.csrfToken);
    expect(removed.body.profile.avatarUrl).toBeNull();
  });

  test('un administrador le pone foto a un agente; un agente no puede cambiar la de otros', async () => {
    const { owner, agent, asAdmin, asAgent } = await team();
    const set = await photo(asAdmin, `/api/org/profile/users/${agent.id}/avatar`);
    expect(set.status).toBe(200);
    expect((await asAgent.agent.get('/api/auth/me')).body.user.avatarUrl).toBe(set.body.profile.avatarUrl);
    expect((await photo(asAgent, `/api/org/profile/users/${owner.id}/avatar`)).status).toBe(403);
    // Un administrador no cambia la foto de un propietario.
    expect((await photo(asAdmin, `/api/org/profile/users/${owner.id}/avatar`)).status).toBe(403);
    const users = await asAdmin.agent.get('/api/org/users');
    expect(users.body.users.find((u) => u.id === agent.id)).toMatchObject({ avatarUrl: set.body.profile.avatarUrl, hasOwnAvatar: true });
  });

  test('el propietario sin foto propia usa la de la cuenta de WhatsApp conectada, también en el chat interno', async () => {
    const { org, owner, asOwner, asAgent } = await team();
    await prisma.organization.update({ where: { id: org.id }, data: { whatsappAvatarKey: `${org.id}/wa.jpg` } });
    expect((await asOwner.agent.get('/api/auth/me')).body.user.avatarUrl).toBe(`/api/org/profile/avatar/${org.id}/wa.jpg`);
    const colleagues = (await asAgent.agent.get('/api/org/internal-chat')).body.colleagues;
    expect(colleagues.find((c) => c.user.id === owner.id).user.avatarUrl).toBe(`/api/org/profile/avatar/${org.id}/wa.jpg`);
    // Los agentes sin foto no heredan la de WhatsApp de la empresa.
    expect((await asAgent.agent.get('/api/auth/me')).body.user.avatarUrl).toBeNull();
    // Una foto de otra empresa no se sirve.
    expect((await asAgent.agent.get('/api/org/profile/avatar/otra-org/wa.jpg')).status).toBe(404);
  });
});
