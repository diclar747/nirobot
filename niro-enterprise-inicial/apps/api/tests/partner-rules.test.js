const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const billing = require('../src/lib/billing');
const affiliates = require('../src/lib/affiliates');
const partners = require('./helpers/partners');

// Programa de socios — reglas: garantía, renovaciones, devoluciones, ajustes, atribución, reportes.
// (Archivo aparte: el límite de intentos de login por IP corta un archivo con demasiados inicios de sesión.)
// Programa de afiliados: solicitud → activación del superadmin → referidos por enlace → comisión del 30 % SOLO si el
// afiliado tiene su plan al día → retiros que deposita el superadmin.
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
// La mayoría de estas pruebas miran el cálculo, no el período de garantía: arrancan con 0 días (aprobación inmediata).
// El período de garantía (7 días por defecto) se prueba aparte, más abajo.
beforeEach(async () => { await resetDb(); await affiliates.updateSettings({ holdDays: 0 }); });

const DAY = 24 * 3600 * 1000;
let seq = 0;

async function mkOrg({ paid = true, name } = {}) {
  seq += 1;
  const org = await createOrganization(prisma, { slug: `af-${Date.now()}-${seq}`, name: name || `Org ${seq}` });
  await prisma.organization.update({ where: { id: org.id }, data: paid ? { paidUntil: new Date(Date.now() + 20 * DAY) } : { trialEndsAt: new Date(Date.now() + 3600 * 1000) } });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner${seq}@af.test`, role: 'OWNER' });
  await prisma.callAccount.create({ data: { organizationId: org.id, name: 'WhatsApp principal', phoneNumber: `59598${String(1000000 + seq)}`, status: 'CONNECTED', createdByUserId: owner.id } });
  return { org, owner };
}
async function session(email) { return loginAgent(app, email); }
async function superadmin() {
  const admin = await createUser(prisma, { organizationId: null, email: `sa${Date.now()}${seq++}@af.test`, role: 'SUPERADMIN' });
  return session(admin.email);
}
async function pay(orgId, amount = 49000) {
  const payment = await prisma.billingPayment.create({ data: { organizationId: orgId, amount, periodDays: 30, planName: 'Plan Niro', status: 'pending' } });
  return billing.activatePayment(payment, { paymentMethod: 'card' });
}
// Deja a `org` como socio aprobado y verificado (lo que queda al aprobar su solicitud) y devuelve su código.
const makeAffiliate = (org, rate = null) => partners.approvePartner(prisma, org, { rate });

describe('reglas del programa de socios', () => {
  async function partnerWithClient({ amount = 49000, payments = 1 } = {}) {
    const a = await mkOrg(); const code = await makeAffiliate(a.org);
    const c = await mkOrg({ paid: false, name: 'Cliente Demo' });
    await affiliates.attachReferral(c.org.id, code);
    const paid = [];
    for (let i = 0; i < payments; i += 1) paid.push(await pay(c.org.id, amount));
    return { a, c, paid };
  }

  test('garantía: la comisión nace pendiente, no se puede retirar y se aprueba al vencer el plazo', async () => {
    await affiliates.updateSettings({ holdDays: 7 });
    const { a } = await partnerWithClient({ amount: 200000 }); // 60.000 de comisión (> mínimo)
    const [c1] = await prisma.affiliateCommission.findMany({ where: { affiliateOrgId: a.org.id } });
    expect(c1.status).toBe('pending');
    expect(c1.availableAt.getTime()).toBeGreaterThan(Date.now() + 6.9 * DAY);
    expect(await affiliates.balances(a.org.id)).toMatchObject({ pending: 60000, available: 0, earned: 60000 });
    const s = await session(a.owner.email);
    expect((await partners.requestPayout(s)).status).toBe(409);
    await prisma.affiliateCommission.update({ where: { id: c1.id }, data: { availableAt: new Date(Date.now() - 1000) } });
    expect(await affiliates.balances(a.org.id)).toMatchObject({ pending: 0, available: 60000 });
    expect((await partners.requestPayout(s)).status).toBe(201);
  });

  test('renovaciones apagadas: solo el primer pago del cliente comisiona', async () => {
    await affiliates.updateSettings({ renewals: false });
    const { a } = await partnerWithClient({ payments: 3 });
    expect(await prisma.affiliateCommission.count({ where: { affiliateOrgId: a.org.id } })).toBe(1);
    await affiliates.updateSettings({ renewals: true });
    const c = await prisma.organization.findFirst({ where: { referredByOrgId: a.org.id } });
    await pay(c.id);
    expect(await prisma.affiliateCommission.count({ where: { affiliateOrgId: a.org.id } })).toBe(2);
  });

  test('devolución: sin depositar se revierte; depositada se descuenta una sola vez; en retiro pendiente se bloquea', async () => {
    const { a } = await partnerWithClient({ amount: 200000, payments: 2 }); // 2 × 60.000
    const sa = await superadmin();
    const [first, second] = await prisma.affiliateCommission.findMany({ where: { affiliateOrgId: a.org.id }, orderBy: { createdAt: 'asc' } });

    const reversed = await sa.agent.post(`/api/superadmin/affiliates/commissions/${first.id}/refund`).set('X-CSRF-Token', sa.csrfToken).send({ note: 'Cliente pidió reembolso' });
    expect(reversed.status).toBe(200);
    expect(reversed.body.commission).toMatchObject({ status: 'reversed' });
    expect((await affiliates.balances(a.org.id)).available).toBe(60000);

    const s = await session(a.owner.email);
    const payout = await partners.requestPayout(s);
    expect((await sa.agent.post(`/api/superadmin/affiliates/commissions/${second.id}/refund`).set('X-CSRF-Token', sa.csrfToken).send({})).status).toBe(409);
    expect((await partners.payPayout(sa, payout.body.payout.id)).status).toBe(200);

    const discount = await sa.agent.post(`/api/superadmin/affiliates/commissions/${second.id}/refund`).set('X-CSRF-Token', sa.csrfToken).send({ note: 'Devolución tardía' });
    expect(discount.body.commission).toMatchObject({ kind: 'refund', amount: -60000, status: 'available' });
    expect((await sa.agent.post(`/api/superadmin/affiliates/commissions/${second.id}/refund`).set('X-CSRF-Token', sa.csrfToken).send({})).status).toBe(409);
    expect(await affiliates.balances(a.org.id)).toMatchObject({ available: -60000, paid: 60000 });
    // El descuento se compensa con ventas futuras: una nueva de 60.000 deja el neto en 0 (no se puede retirar).
    const c = await prisma.organization.findFirst({ where: { referredByOrgId: a.org.id } });
    await pay(c.id, 200000);
    expect((await affiliates.balances(a.org.id)).available).toBe(0);
    expect((await partners.requestPayout(s)).status).toBe(409);
    expect(await prisma.auditLog.count({ where: { action: 'affiliate.commission_refunded' } })).toBe(2);
  });

  test('ajustes manuales: con motivo; se suman al neto del próximo retiro', async () => {
    const { a } = await partnerWithClient({ amount: 200000 }); // 60.000
    const sa = await superadmin();
    expect((await sa.agent.post(`/api/superadmin/affiliates/${a.org.id}/adjustments`).set('X-CSRF-Token', sa.csrfToken).send({ amount: 5000, note: '' })).status).toBe(400);
    expect((await sa.agent.post(`/api/superadmin/affiliates/${a.org.id}/adjustments`).set('X-CSRF-Token', sa.csrfToken).send({ amount: 0, note: 'nada' })).status).toBe(400);
    expect((await sa.agent.post(`/api/superadmin/affiliates/${a.org.id}/adjustments`).set('X-CSRF-Token', sa.csrfToken).send({ amount: -10000, note: 'Cargo por comisión bancaria' })).status).toBe(200);
    const s = await session(a.owner.email);
    const payout = await partners.requestPayout(s);
    expect(payout.body.payout.amount).toBe(50000);
    const earnings = (await s.agent.get('/api/org/affiliate/earnings')).body.items;
    expect(earnings.find((e) => e.kind === 'adjustment')).toMatchObject({ amount: -10000, note: 'Cargo por comisión bancaria', status: 'requested' });
  });

  test('atribución: el superadmin puede reasignar o quitar el socio de un cliente (solo a un socio activo)', async () => {
    const { a, c } = await partnerWithClient({ payments: 0 });
    const b = await mkOrg(); await makeAffiliate(b.org);
    const inactive = await mkOrg();
    const sa = await superadmin();
    expect((await sa.agent.patch(`/api/superadmin/affiliates/referrals/${c.org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ affiliateOrgId: inactive.org.id })).status).toBe(400);
    expect((await sa.agent.patch(`/api/superadmin/affiliates/referrals/${c.org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ affiliateOrgId: c.org.id })).status).toBe(400);
    expect((await sa.agent.patch(`/api/superadmin/affiliates/referrals/${c.org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ affiliateOrgId: b.org.id })).body.referredByOrgId).toBe(b.org.id);
    await pay(c.org.id);
    expect(await prisma.affiliateCommission.count({ where: { affiliateOrgId: b.org.id } })).toBe(1);
    expect(await prisma.affiliateCommission.count({ where: { affiliateOrgId: a.org.id } })).toBe(0);
    expect((await sa.agent.patch(`/api/superadmin/affiliates/referrals/${c.org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ affiliateOrgId: null })).body.referredByOrgId).toBeNull();
    expect(await prisma.auditLog.count({ where: { action: 'affiliate.referral_changed' } })).toBe(2);
  });

  test('pago repetido al mismo tiempo: suma 30 días una sola vez y genera una sola comisión', async () => {
    const a = await mkOrg(); const code = await makeAffiliate(a.org);
    const c = await mkOrg({ paid: false });
    await affiliates.attachReferral(c.org.id, code);
    const payment = await prisma.billingPayment.create({ data: { organizationId: c.org.id, amount: 49000, periodDays: 30, planName: 'Plan Niro', status: 'pending' } });
    const results = await Promise.all([billing.activatePayment(payment), billing.activatePayment(payment), billing.activatePayment({ ...payment })]);
    expect(results.every((r) => r.status === 'paid')).toBe(true);
    const org = await prisma.organization.findUnique({ where: { id: c.org.id } });
    const days = (org.paidUntil.getTime() - Date.now()) / DAY;
    expect(days).toBeGreaterThan(29.9);
    expect(days).toBeLessThan(30.1);
    expect(await prisma.affiliateCommission.count({ where: { paymentId: payment.id } })).toBe(1);
  });

  test('exportación CSV (superadmin y socio) con protección contra fórmulas', async () => {
    const a = await mkOrg(); const code = await makeAffiliate(a.org);
    const evil = await mkOrg({ paid: false, name: '=HYPERLINK("http://x","clic")' });
    await affiliates.attachReferral(evil.org.id, code);
    await pay(evil.org.id);
    const sa = await superadmin();
    const csv = await sa.agent.get('/api/superadmin/affiliates/export/commissions.csv');
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toContain('Comisión (Gs)');
    expect(csv.text).toContain("\"'=HYPERLINK(\"\"http://x\"\",\"\"clic\"\")\"");
    expect(csv.text).toContain(',14700,');
    expect((await sa.agent.get('/api/superadmin/affiliates/export/payouts.csv')).status).toBe(200);
    const s = await session(a.owner.email);
    const mine = await s.agent.get('/api/org/affiliate/earnings.csv');
    expect(mine.status).toBe(200);
    expect(mine.text.split('\n').filter(Boolean)).toHaveLength(2);
    // un socio no ve el reporte general
    expect((await s.agent.get('/api/superadmin/affiliates/export/commissions.csv')).status).toBe(403);
  });

  test('material comercial: QR del enlace del socio', async () => {
    const a = await mkOrg(); await makeAffiliate(a.org);
    const s = await session(a.owner.email);
    const qr = await s.agent.get('/api/org/affiliate/qr.png').buffer(true).parse((res, cb) => { const chunks = []; res.on('data', (d) => chunks.push(d)); res.on('end', () => cb(null, Buffer.concat(chunks))); });
    expect(qr.status).toBe(200);
    expect(qr.headers['content-type']).toBe('image/png');
    expect(qr.body.slice(1, 4).toString()).toBe('PNG');
  });

  test('reglas editables por el superadmin (plazo, renovaciones, mínimo) con validación y auditoría', async () => {
    const sa = await superadmin();
    expect((await sa.agent.patch('/api/superadmin/affiliates/settings').set('X-CSRF-Token', sa.csrfToken).send({})).status).toBe(400);
    expect((await sa.agent.patch('/api/superadmin/affiliates/settings').set('X-CSRF-Token', sa.csrfToken).send({ holdDays: 91 })).status).toBe(400);
    const res = await sa.agent.patch('/api/superadmin/affiliates/settings').set('X-CSRF-Token', sa.csrfToken).send({ holdDays: 14, renewals: false, minPayoutGs: 100000 });
    expect(res.body.settings).toMatchObject({ rate: 30, holdDays: 14, renewals: false, minPayoutGs: 100000 });
    const overview = (await sa.agent.get('/api/superadmin/affiliates')).body.settings;
    expect(overview).toMatchObject({ defaultRate: 30, holdDays: 14, renewals: false, minPayoutGs: 100000 });
    const policy = await affiliates.policy();
    expect(policy.rules.join(' ')).toMatch(/solo el primer pago|el primer pago de plan/);
    expect(policy.rules.join(' ')).toMatch(/14 día/);
    expect(await prisma.auditLog.count({ where: { action: 'affiliate.settings_changed' } })).toBe(1);
  });
});
