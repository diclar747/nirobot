const { prisma, resetDb } = require('./helpers/testApp');
const { createOrganization } = require('./helpers/auth');
const campaigns = require('../src/lib/campaigns');
const whatsapp = require('../src/lib/whatsapp');
const linesLib = require('../src/lib/whatsappLines');

// Se controla qué líneas están "conectadas" sin tocar Baileys: se sustituye getStatus (mismo objeto de módulo
// que usa campaigns.js vía require('./whatsapp')) y se restaura al final.
const realGetStatus = whatsapp.getStatus;
let connected = new Set();
beforeEach(async () => { connected = new Set(); whatsapp.getStatus = (key) => ({ status: connected.has(key) ? 'connected' : 'disconnected' }); await resetDb(); });
afterAll(async () => { whatsapp.getStatus = realGetStatus; await resetDb(); await prisma.$disconnect(); });

describe('Campañas: selección de línea y round-robin (campaignSendKeys)', () => {
  async function setup() {
    const org = await createOrganization(prisma, { slug: `cl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` });
    await linesLib.getOrCreateDefaultLine(org.id); // id = sessionKey = org.id, isDefault
    const a = await linesLib.createLine(org.id, { name: 'A' });
    const b = await linesLib.createLine(org.id, { name: 'B' });
    return { org, a, b };
  }

  test("'all' rota entre TODAS las líneas conectadas (la por defecto primero)", async () => {
    const { org, a, b } = await setup();
    connected = new Set([org.id, a.sessionKey, b.sessionKey]);
    expect(await campaigns.campaignSendKeys(org.id, 'all')).toEqual([org.id, a.sessionKey, b.sessionKey]);
  });

  test("'all' solo incluye las conectadas", async () => {
    const { org, a, b } = await setup();
    connected = new Set([a.sessionKey]); // ni la por defecto ni B
    expect(await campaigns.campaignSendKeys(org.id, 'all')).toEqual([a.sessionKey]);
    void b;
  });

  test("'all' sin ninguna conectada → [] (la campaña se pausa)", async () => {
    const { org } = await setup();
    connected = new Set();
    expect(await campaigns.campaignSendKeys(org.id, 'all')).toEqual([]);
  });

  test('línea puntual: solo si está conectada', async () => {
    const { org, a } = await setup();
    connected = new Set([a.sessionKey]);
    expect(await campaigns.campaignSendKeys(org.id, a.id)).toEqual([a.id]);
    connected = new Set();
    expect(await campaigns.campaignSendKeys(org.id, a.id)).toEqual([]);
  });

  test('vacío/null = línea por defecto (retrocompatible)', async () => {
    const { org } = await setup();
    connected = new Set([org.id]);
    expect(await campaigns.campaignSendKeys(org.id, null)).toEqual([org.id]);
    expect(await campaigns.campaignSendKeys(org.id, '')).toEqual([org.id]);
    connected = new Set();
    expect(await campaigns.campaignSendKeys(org.id, null)).toEqual([]);
  });

  test('subconjunto por ids separados por coma: rota SOLO entre esas, intersectadas con las conectadas', async () => {
    const { org, a, b } = await setup();
    const c = await linesLib.createLine(org.id, { name: 'C' });
    // Elige A y C (no B). Solo A y C conectadas.
    connected = new Set([a.sessionKey, c.sessionKey, b.sessionKey]);
    expect(await campaigns.campaignSendKeys(org.id, `${a.id},${c.id}`)).toEqual([a.sessionKey, c.sessionKey]);
    // Si C se desconecta, queda solo A.
    connected = new Set([a.sessionKey]);
    expect(await campaigns.campaignSendKeys(org.id, `${a.id},${c.id}`)).toEqual([a.sessionKey]);
    // Subconjunto con la por defecto incluida: va primero (isDefault→position).
    connected = new Set([org.id, b.sessionKey]);
    expect(await campaigns.campaignSendKeys(org.id, `${b.id},${org.id}`)).toEqual([org.id, b.sessionKey]);
    // Ninguna del subconjunto conectada → [] (pausa).
    connected = new Set([a.sessionKey]);
    expect(await campaigns.campaignSendKeys(org.id, `${b.id},${c.id}`)).toEqual([]);
  });

  test('el índice round-robin reparte por destinatario procesado', () => {
    const keys = ['k0', 'k1', 'k2'];
    expect([0, 1, 2, 3, 4].map((processed) => keys[processed % keys.length])).toEqual(['k0', 'k1', 'k2', 'k0', 'k1']);
  });
});
