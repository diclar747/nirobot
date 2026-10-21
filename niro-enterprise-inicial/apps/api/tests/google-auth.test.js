const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, extractCookieValue } = require('./helpers/auth');
const googleAuth = require('../src/lib/googleAuth');

// Par de claves RSA propio: firmamos un id_token de juguete y servimos un JWKS falso.
// NUNCA se usa Google real ni cuentas reales.
const KID = 'test-key-1';
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: KID, alg: 'RS256', use: 'sig' };

const CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
const ISSUER = 'https://accounts.google.com';

let certsServer;
let certsUrl;

// Firma un id_token con la clave de prueba. Los overrides permiten romper a propósito un claim.
function signToken({ email = 'nuevo@gmail.com', emailVerified = true, sub = 'google-sub-1', name = 'Persona Google', picture = 'https://lh3.googleusercontent.com/foto', audience = CLIENT_ID, issuer = ISSUER, expiresIn = '1h', kid = KID, key = privateKey } = {}) {
  return jwt.sign(
    { email, email_verified: emailVerified, name, picture },
    key,
    { algorithm: 'RS256', audience, issuer, subject: sub, expiresIn, keyid: kid }
  );
}

beforeAll(async () => {
  certsServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600' });
    res.end(JSON.stringify({ keys: [jwk] }));
  });
  await new Promise((resolve) => certsServer.listen(0, '127.0.0.1', resolve));
  certsUrl = `http://127.0.0.1:${certsServer.address().port}/certs`;
});

afterAll(async () => {
  await new Promise((resolve) => certsServer.close(resolve));
  await resetDb();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await resetDb();
  process.env.GOOGLE_CLIENT_ID = CLIENT_ID;
  process.env.GOOGLE_CERTS_URL = certsUrl;
  googleAuth._resetCertsCache();
});

afterEach(() => {
  delete process.env.GOOGLE_CLIENT_ID;
  delete process.env.GOOGLE_CERTS_URL;
});

describe('POST /api/auth/google (deshabilitado)', () => {
  test('sin GOOGLE_CLIENT_ID responde 404 y no hace nada', async () => {
    delete process.env.GOOGLE_CLIENT_ID;
    const res = await request(app).post('/api/auth/google').send({ credential: signToken() });
    expect(res.status).toBe(404);
    expect(await prisma.user.count()).toBe(0);
  });
});

describe('POST /api/auth/google (verificación)', () => {
  test('rechaza firma inválida', async () => {
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const res = await request(app).post('/api/auth/google').send({ credential: signToken({ key: other }) });
    expect(res.status).toBe(401);
  });

  test('rechaza audience incorrecto', async () => {
    const res = await request(app).post('/api/auth/google').send({ credential: signToken({ audience: 'otro-client-id' }) });
    expect(res.status).toBe(401);
  });

  test('rechaza emisor incorrecto', async () => {
    const res = await request(app).post('/api/auth/google').send({ credential: signToken({ issuer: 'https://evil.example.com' }) });
    expect(res.status).toBe(401);
  });

  test('rechaza token expirado', async () => {
    const res = await request(app).post('/api/auth/google').send({ credential: signToken({ expiresIn: '-10s' }) });
    expect(res.status).toBe(401);
  });

  test('rechaza correo no verificado', async () => {
    const res = await request(app).post('/api/auth/google').send({ credential: signToken({ emailVerified: false }) });
    expect(res.status).toBe(401);
  });

  test('rechaza kid desconocido (clave no está en el JWKS)', async () => {
    const res = await request(app).post('/api/auth/google').send({ credential: signToken({ kid: 'no-existe' }) });
    expect(res.status).toBe(401);
  });
});

describe('POST /api/auth/google (inicio de sesión)', () => {
  test('vincula un usuario existente por correo e inicia sesión', async () => {
    const org = await createOrganization(prisma, { slug: 'acme' });
    const owner = await createUser(prisma, { organizationId: org.id, email: 'owner@acme.test', role: 'OWNER' });

    const res = await request(app).post('/api/auth/google').send({ credential: signToken({ email: 'owner@acme.test', sub: 'sub-owner' }) });
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('owner@acme.test');
    expect(res.body.user.role).toBe('OWNER');
    expect(res.body.user.passwordHash).toBeUndefined();
    expect(res.body.needsWhatsapp).toBeUndefined();

    const cookies = res.headers['set-cookie'];
    expect(extractCookieValue(cookies, 'niro_at')).toBeTruthy();
    expect(extractCookieValue(cookies, 'niro_rt')).toBeTruthy();
    expect(extractCookieValue(cookies, 'niro_csrf')).toBeTruthy();

    const refreshed = await prisma.user.findUnique({ where: { id: owner.id } });
    expect(refreshed.googleId).toBe('sub-owner');
  });

  test('registra una cuenta nueva con su organización', async () => {
    const res = await request(app).post('/api/auth/google').send({ credential: signToken({ email: 'fundador@gmail.com', sub: 'sub-new', name: 'Fundador Uno' }) });
    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('fundador@gmail.com');
    expect(res.body.user.role).toBe('OWNER');
    expect(res.body.needsWhatsapp).toBe(true);
    expect(extractCookieValue(res.headers['set-cookie'], 'niro_rt')).toBeTruthy();

    const user = await prisma.user.findUnique({ where: { email: 'fundador@gmail.com' }, include: { organization: true } });
    expect(user).toBeTruthy();
    expect(user.googleId).toBe('sub-new');
    expect(user.organization.active).toBe(true);
    // Sin contraseña usable: no debe poder entrar por /login con una contraseña vacía o conocida.
    const passwordReused = await require('../src/lib/passwords').verifyPassword('', user.passwordHash).catch(() => false);
    expect(passwordReused).toBe(false);
  });

  test('un usuario inactivo no entra con Google', async () => {
    const org = await createOrganization(prisma, { slug: 'acme2' });
    await createUser(prisma, { organizationId: org.id, email: 'inactivo@acme.test', role: 'OWNER', active: false });
    const res = await request(app).post('/api/auth/google').send({ credential: signToken({ email: 'inactivo@acme.test' }) });
    expect(res.status).toBe(401);
  });

  test('un usuario de organización inactiva no entra con Google', async () => {
    const org = await createOrganization(prisma, { slug: 'acme3' });
    await prisma.organization.update({ where: { id: org.id }, data: { active: false } });
    await createUser(prisma, { organizationId: org.id, email: 'owner@acme3.test', role: 'OWNER' });
    const res = await request(app).post('/api/auth/google').send({ credential: signToken({ email: 'owner@acme3.test' }) });
    expect(res.status).toBe(401);
  });

  test('entrar con Google dos veces no crea una organización nueva ni cambia el rol', async () => {
    await request(app).post('/api/auth/google').send({ credential: signToken({ email: 'repite@gmail.com', sub: 'sub-rep' }) });
    const res2 = await request(app).post('/api/auth/google').send({ credential: signToken({ email: 'repite@gmail.com', sub: 'sub-rep' }) });
    expect(res2.status).toBe(200);
    expect(res2.body.needsWhatsapp).toBeUndefined();
    expect(await prisma.organization.count()).toBe(1);
    expect(await prisma.user.count()).toBe(1);
  });
});
