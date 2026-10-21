const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const billing = require('../src/lib/billing');
const affiliates = require('../src/lib/affiliates');
const partners = require('./helpers/partners');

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

describe('solicitud y activación', () => {
  test('el panel no existe hasta que se aprueba la solicitud; el interruptor del superadmin solo suspende o reactiva', async () => {
    const { org, owner } = await mkOrg();
    const a = await session(owner.email);
    expect((await a.agent.get('/api/org/affiliate/status')).body).toMatchObject({ enabled: false, state: 'none' });
    const denied = await a.agent.get('/api/org/affiliate/overview');
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('PARTNER_NOT_APPROVED');
    expect((await a.agent.get('/api/org/affiliate/dashboard')).status).toBe(403);

    // Sin solicitud aprobada el superadmin no puede activar el programa a mano.
    const sa = await superadmin();
    expect((await sa.agent.patch(`/api/superadmin/affiliates/${org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ enabled: true })).status).toBe(409);
    expect((await prisma.organization.findUnique({ where: { id: org.id } })).affiliateEnabled).toBe(false);

    const code = await makeAffiliate(org);
    expect(code).toMatch(/^[A-Z0-9]{8}$/);
    const me = await a.agent.get('/api/auth/me');
    expect(me.body.user.organization.services.affiliate).toBe(true);
    expect(me.body.user.partnerVerified).toBe(true);
    const overview = await a.agent.get('/api/org/affiliate/overview');
    expect(overview.status).toBe(200);
    expect(overview.body).toMatchObject({ enabled: true, verified: true, rate: 30, planActive: true, balance: { available: 0 } });
    expect(overview.body.link).toContain(`/r/${code}`);

    // Suspender quita el panel y la estrella; reactivar los devuelve (la solicitud sigue aprobada).
    const off = await sa.agent.patch(`/api/superadmin/affiliates/${org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ enabled: false });
    expect(off.body.enabled).toBe(false);
    expect((await a.agent.get('/api/org/affiliate/overview')).status).toBe(403);
    expect((await a.agent.get('/api/org/affiliate/status')).body.state).toBe('suspended');
    expect((await a.agent.get('/api/auth/me')).body.user.partnerVerified).toBe(false);
    const on = await sa.agent.patch(`/api/superadmin/affiliates/${org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ enabled: true });
    expect(on.body).toMatchObject({ enabled: true, code });
    expect((await a.agent.get('/api/auth/me')).body.user.partnerVerified).toBe(true);
    expect(await prisma.auditLog.count({ where: { organizationId: org.id, action: { in: ['affiliate.enabled', 'affiliate.disabled'] } } })).toBe(2);
    expect((await prisma.partnerApplicationEvent.findMany({ where: { application: { organizationId: org.id } }, orderBy: { createdAt: 'asc' } })).map((e) => e.type)).toEqual(['suspended', 'reactivated']);
  });

  test('solo dueño/admin ven el panel; los agentes y otras organizaciones no', async () => {
    const { org, owner } = await mkOrg();
    await makeAffiliate(org);
    const agentUser = await createUser(prisma, { organizationId: org.id, email: `ag${seq++}@af.test`, role: 'AGENT' });
    const ag = await session(agentUser.email);
    expect((await ag.agent.get('/api/org/affiliate/overview')).status).toBe(403);
    const other = await mkOrg();
    const o = await session(other.owner.email);
    expect((await o.agent.get('/api/org/affiliate/overview')).status).toBe(403);
    expect((await (await session(owner.email)).agent.get('/api/org/affiliate/overview')).status).toBe(200);
  });
});

describe('referidos por enlace', () => {
  test('el código solo vale si el afiliado está habilitado; no se pisa ni se auto-refiere', async () => {
    const a = await mkOrg();
    const code = await affiliates.ensureCode(a.org.id); // el código existe pero la solicitud todavía no está aprobada
    const c1 = await mkOrg();
    expect(await affiliates.attachReferral(c1.org.id, code)).toBe(false);
    await makeAffiliate(a.org);
    expect(await affiliates.attachReferral(c1.org.id, 'ZZZZZZZZ')).toBe(false);
    expect(await affiliates.attachReferral(c1.org.id, 'ab')).toBe(false);
    expect(await affiliates.attachReferral(a.org.id, code)).toBe(false); // uno mismo
    expect(await affiliates.attachReferral(c1.org.id, code.toLowerCase())).toBe(true);
    const b = await mkOrg();
    await makeAffiliate(b.org);
    expect(await affiliates.attachReferral(c1.org.id, b.org.affiliateCode || (await affiliates.ensureCode(b.org.id)))).toBe(false); // ya tiene afiliado
    const saved = await prisma.organization.findUnique({ where: { id: c1.org.id } });
    expect(saved.referredByOrgId).toBe(a.org.id);
  });
});

describe('comisiones', () => {
  test('cada pago del referido comisiona el 30 %; el mismo pago no comisiona dos veces', async () => {
    const a = await mkOrg(); const code = await makeAffiliate(a.org);
    const c = await mkOrg({ paid: false });
    await affiliates.attachReferral(c.org.id, code);
    const paid = await pay(c.org.id);
    let commissions = await prisma.affiliateCommission.findMany({ where: { affiliateOrgId: a.org.id } });
    expect(commissions).toHaveLength(1);
    expect(commissions[0]).toMatchObject({ amount: 14700, rate: 30, baseAmount: 49000, status: 'available', paymentId: paid.id });
    expect(await affiliates.onPaymentPaid(paid)).toBeNull();
    await pay(c.org.id, 90000); // renovación: otra comisión
    commissions = await prisma.affiliateCommission.findMany({ where: { affiliateOrgId: a.org.id }, orderBy: { amount: 'asc' } });
    expect(commissions.map((x) => x.amount)).toEqual([14700, 27000]);
    expect((await affiliates.balances(a.org.id)).available).toBe(41700);
  });

  test('si el plan del afiliado está vencido cuando el referido paga, la comisión se pierde', async () => {
    const a = await mkOrg(); const code = await makeAffiliate(a.org);
    await prisma.organization.update({ where: { id: a.org.id }, data: { paidUntil: new Date(Date.now() - DAY) } });
    const c = await mkOrg({ paid: false });
    await affiliates.attachReferral(c.org.id, code);
    await pay(c.org.id);
    const [commission] = await prisma.affiliateCommission.findMany({ where: { affiliateOrgId: a.org.id } });
    expect(commission).toMatchObject({ status: 'lost', reason: 'plan_vencido', amount: 14700 });
    expect(await affiliates.balances(a.org.id)).toMatchObject({ available: 0, lost: 14700, earned: 0 });
    // Renovar después no la recupera.
    await prisma.organization.update({ where: { id: a.org.id }, data: { paidUntil: new Date(Date.now() + 10 * DAY) } });
    expect((await affiliates.balances(a.org.id)).available).toBe(0);
  });

  test('la prueba gratuita del afiliado no cuenta como plan al día; una cuenta sin cargo sí', async () => {
    const a = await mkOrg({ paid: false }); const code = await makeAffiliate(a.org);
    const c = await mkOrg({ paid: false });
    await affiliates.attachReferral(c.org.id, code);
    await pay(c.org.id);
    expect((await prisma.affiliateCommission.findFirst({ where: { affiliateOrgId: a.org.id } })).status).toBe('lost');
    await prisma.organization.update({ where: { id: a.org.id }, data: { billingExempt: true } });
    await pay(c.org.id);
    expect((await affiliates.balances(a.org.id)).available).toBe(14700);
  });

  test('% propio del afiliado (distinto del general), y sin comisión si el programa se desactivó o el cliente no es referido', async () => {
    const a = await mkOrg(); const code = await makeAffiliate(a.org, 45);
    const c = await mkOrg({ paid: false });
    await affiliates.attachReferral(c.org.id, code);
    await pay(c.org.id);
    expect((await prisma.affiliateCommission.findFirst({ where: { affiliateOrgId: a.org.id } })).amount).toBe(22050);
    await prisma.organization.update({ where: { id: a.org.id }, data: { affiliateEnabled: false } });
    await pay(c.org.id);
    expect(await prisma.affiliateCommission.count({ where: { affiliateOrgId: a.org.id } })).toBe(1);
    const loose = await mkOrg({ paid: false });
    await pay(loose.org.id);
    expect(await prisma.affiliateCommission.count()).toBe(1);
  });

  test('un fallo del programa de afiliados nunca frena la activación del plan', async () => {
    const c = await mkOrg({ paid: false });
    const spy = jest.spyOn(affiliates, 'onPaymentPaid').mockRejectedValue(new Error('boom'));
    const paid = await pay(c.org.id);
    expect(paid.status).toBe('paid');
    expect((await prisma.organization.findUnique({ where: { id: c.org.id } })).paidUntil.getTime()).toBeGreaterThan(Date.now());
    spy.mockRestore();
  });
});

describe('panel del afiliado', () => {
  test('clientes, pedidos, ganancias y resumen con lo que corresponde', async () => {
    const a = await mkOrg(); const code = await makeAffiliate(a.org);
    const c = await mkOrg({ paid: false, name: 'Ferretería Sol' });
    await affiliates.attachReferral(c.org.id, code);
    await prisma.billingPayment.create({ data: { organizationId: c.org.id, amount: 49000, status: 'pending', planName: 'Plan Niro' } });
    await pay(c.org.id);
    const other = await mkOrg({ paid: false }); await pay(other.org.id); // no referido: no aparece
    const s = await session(a.owner.email);

    const overview = (await s.agent.get('/api/org/affiliate/overview')).body;
    expect(overview.counts).toMatchObject({ referrals: 1, activeReferrals: 1, total: 1, active: 1, inactive: 0 });
    expect(overview.balance).toMatchObject({ available: 14700, earned: 14700 });
    expect(overview.policy.rules.length).toBeGreaterThan(3);

    const referrals = (await s.agent.get('/api/org/affiliate/referrals')).body.referrals;
    expect(referrals).toHaveLength(1);
    expect(referrals[0]).toMatchObject({ name: 'Ferretería Sol', state: 'active', totalPaid: 49000, payments: 1, commission: 14700 });
    expect(referrals[0].phone).toMatch(/•/); // el teléfono del cliente sale enmascarado

    const orders = (await s.agent.get('/api/org/affiliate/orders')).body.orders;
    expect(orders).toHaveLength(2);
    expect(orders.find((o) => o.status === 'paid').commission).toMatchObject({ amount: 14700, status: 'available' });
    expect(orders.find((o) => o.status === 'pending').commission).toBeNull();

    const earnings = (await s.agent.get('/api/org/affiliate/earnings')).body;
    expect(earnings).toMatchObject({ total: 1, page: 1, sum: 14700 });
    expect(earnings.items[0]).toMatchObject({ client: 'Ferretería Sol', amount: 14700, baseAmount: 49000, rate: 30, payment: { planName: 'Plan Niro' } });
  });
});

describe('retiros', () => {
  // Pagos de 90.000 (27.000 de comisión al 30 %) para pasar el mínimo de retiro (50.000) con pocos pagos.
  async function setup(payments = 3) {
    const a = await mkOrg(); const code = await makeAffiliate(a.org);
    const c = await mkOrg({ paid: false });
    await affiliates.attachReferral(c.org.id, code);
    for (let i = 0; i < payments; i += 1) await pay(c.org.id, 90000);
    const s = await session(a.owner.email);
    const sa = await superadmin();
    return { a, c, s, sa };
  }

  test('mínimo, cuenta de cobro cargada, importe confirmado y un solo retiro en curso', async () => {
    const { a, s } = await setup(1); // 27.000 < 50.000
    expect((await partners.requestPayout(s)).status).toBe(409);
    const client = await prisma.organization.findFirst({ where: { referredByOrgId: a.org.id } });
    await pay(client.id, 90000);
    await pay(client.id, 90000);
    // Sin cuenta de cobro no se puede pedir.
    await prisma.organization.update({ where: { id: a.org.id }, data: { affiliatePayoutProfile: null } });
    expect((await partners.requestPayout(s)).status).toBe(409);
    const badProfile = await s.agent.put('/api/org/affiliate/payout-profile').set('X-CSRF-Token', s.csrfToken).send({ bank: 'Banco Familiar', accountType: 'savings', accountNumber: '12', holderName: 'Ana', holderDocument: '1' });
    expect(badProfile.status).toBe(400);
    const profile = await s.agent.put('/api/org/affiliate/payout-profile').set('X-CSRF-Token', s.csrfToken).send(partners.BANK);
    expect(profile.status).toBe(200);
    expect(profile.body.profile).toMatchObject({ bank: 'Banco Familiar', accountTypeLabel: 'Caja de ahorro', holderName: 'Ana Gómez' });
    // El importe confirmado tiene que ser el disponible real.
    const stale = await s.agent.post('/api/org/affiliate/payouts').set('X-CSRF-Token', s.csrfToken).send({ expectedAmount: 27000, confirm: true });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('AMOUNT_CHANGED');
    expect((await s.agent.post('/api/org/affiliate/payouts').set('X-CSRF-Token', s.csrfToken).send({ expectedAmount: 81000 })).status).toBe(400); // sin confirmar
    const ok = await partners.requestPayout(s);
    expect(ok.status).toBe(201);
    expect(ok.body.payout.amount).toBe(81000);
    expect((await partners.requestPayout(s)).status).toBe(409);
    expect(await affiliates.balances(a.org.id)).toMatchObject({ available: 0, requested: 81000, paid: 0 });
    // La solicitud conserva los datos bancarios confirmados aunque el socio los cambie después.
    await s.agent.put('/api/org/affiliate/payout-profile').set('X-CSRF-Token', s.csrfToken).send({ ...partners.BANK, bank: 'Banco Otro', accountNumber: '999999' });
    const [payout] = (await s.agent.get('/api/org/affiliate/payouts')).body.items;
    expect(payout.bank).toMatchObject({ bank: 'Banco Familiar', accountNumber: '1234567' });
    expect(payout.details).toContain('Banco Familiar');
  });

  test('pendiente → aprobado → pagado (con fecha, referencia y comprobante); rechazar devuelve el importe al saldo', async () => {
    const { a, s, sa } = await setup(3);
    const payoutId = (await partners.requestPayout(s)).body.payout.id;

    const admin = await sa.agent.get('/api/superadmin/affiliates');
    expect(admin.body.summary).toMatchObject({ pendingPayouts: 1, pendingAmount: 81000 });

    // Rechazar exige motivo y devuelve el importe reservado.
    expect((await sa.agent.post(`/api/superadmin/affiliates/payouts/${payoutId}/reject`).set('X-CSRF-Token', sa.csrfToken).send({ note: '' })).status).toBe(400);
    const rejected = await sa.agent.post(`/api/superadmin/affiliates/payouts/${payoutId}/reject`).set('X-CSRF-Token', sa.csrfToken).send({ note: 'Datos incompletos' });
    expect(rejected.status).toBe(200);
    expect(await affiliates.balances(a.org.id)).toMatchObject({ available: 81000, requested: 0 });
    expect((await partners.approvePayout(sa, payoutId)).status).toBe(409);

    const again = (await partners.requestPayout(s)).body.payout.id;
    // No se puede marcar pagado sin aprobar antes.
    expect((await partners.registerPayment(sa, again)).status).toBe(409);
    expect((await partners.approvePayout(sa, again)).status).toBe(200);
    // Aprobado no es pagado: el importe sigue reservado y el socio no puede pedir otro retiro.
    expect(await affiliates.balances(a.org.id)).toMatchObject({ available: 0, requested: 81000, paid: 0 });
    expect((await s.agent.get('/api/org/affiliate/payouts')).body.items[0]).toMatchObject({ status: 'approved', receipt: null });
    expect((await partners.requestPayout(s)).status).toBe(409);
    // Para marcarlo pagado hacen falta la referencia, la fecha y el comprobante.
    expect((await partners.registerPayment(sa, again, { receipt: false })).status).toBe(400);
    expect((await partners.registerPayment(sa, again, { reference: '' })).status).toBe(400);
    expect((await partners.registerPayment(sa, again, { transferDate: '2999-01-01' })).status).toBe(400);
    expect(await affiliates.balances(a.org.id)).toMatchObject({ requested: 81000, paid: 0 });
    const paid = await partners.registerPayment(sa, again, { reference: 'Transferencia 0099' });
    expect(paid.status).toBe(200);
    expect((await partners.registerPayment(sa, again)).status).toBe(409); // no se paga dos veces
    expect(await affiliates.balances(a.org.id)).toMatchObject({ available: 0, requested: 0, paid: 81000 });

    const payouts = (await s.agent.get('/api/org/affiliate/payouts')).body.items;
    expect(payouts.map((p) => p.status).sort()).toEqual(['paid', 'rejected']);
    const done = payouts.find((p) => p.status === 'paid');
    expect(done).toMatchObject({ reference: 'Transferencia 0099', amount: 81000, receipt: { mime: 'image/png' } });
    expect(done.paidAt).toBeTruthy();
    expect(payouts.find((p) => p.status === 'rejected').note).toBe('Datos incompletos');
    // El comprobante lo abre el socio dueño del retiro y el superadmin; otra cuenta, no.
    expect((await s.agent.get(done.receipt.url)).status).toBe(200);
    expect((await sa.agent.get(`/api/superadmin/affiliates/payouts/${again}/receipt`)).status).toBe(200);
    const other = await mkOrg(); await makeAffiliate(other.org);
    const o = await session(other.owner.email);
    expect((await o.agent.get(done.receipt.url)).status).toBe(404);
    // Filtros del historial de retiros y exportación.
    expect((await s.agent.get('/api/org/affiliate/payouts?status=paid')).body).toMatchObject({ total: 1 });
    expect((await s.agent.get('/api/org/affiliate/payouts?from=2000-01-01&to=2000-12-31')).body.total).toBe(0);
    const csv = await s.agent.get('/api/org/affiliate/payouts.csv?status=paid');
    expect(csv.status).toBe(200);
    expect(csv.text).toContain('Transferencia 0099');
    expect(csv.text).not.toContain('Datos incompletos');
    // Avisos al socio: rechazado, aprobado y pagado.
    expect(await prisma.platformNotice.count({ where: { organizationId: a.org.id } })).toBe(3);
    expect(await prisma.auditLog.count({ where: { organizationId: a.org.id, action: { in: ['affiliate.payout_approved', 'affiliate.payout_paid', 'affiliate.payout_rejected'] } } })).toBe(3);
  });

  test('anular una comisión disponible; no una ya pedida', async () => {
    const { a, sa } = await setup(1);
    const [c1] = await prisma.affiliateCommission.findMany({ where: { affiliateOrgId: a.org.id } });
    expect((await sa.agent.post(`/api/superadmin/affiliates/commissions/${c1.id}/void`).set('X-CSRF-Token', sa.csrfToken)).status).toBe(200);
    expect((await affiliates.balances(a.org.id)).available).toBe(0);
    expect((await sa.agent.post(`/api/superadmin/affiliates/commissions/${c1.id}/void`).set('X-CSRF-Token', sa.csrfToken)).status).toBe(409);
  });

  test('desactivar el programa y cambiar el %; solo el superadmin puede', async () => {
    const { a, s, sa } = await setup(0);
    expect((await s.agent.patch(`/api/superadmin/affiliates/${a.org.id}`).set('X-CSRF-Token', s.csrfToken).send({ enabled: false })).status).toBe(403);
    const rate = await sa.agent.patch(`/api/superadmin/affiliates/${a.org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ rate: 40 });
    expect(rate.body.rate).toBe(40);
    const off = await sa.agent.patch(`/api/superadmin/affiliates/${a.org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ enabled: false });
    expect(off.body.enabled).toBe(false);
    expect((await s.agent.get('/api/org/affiliate/overview')).status).toBe(403);
    const detail = await sa.agent.get(`/api/superadmin/affiliates/${a.org.id}`);
    expect(detail.status).toBe(200);
  });
});

describe('captura en el inicio por QR', () => {
  test('el enlace del afiliado (ref) queda guardado en el espacio nuevo del cliente; un código inválido se ignora', async () => {
    const request = require('supertest');
    const whatsappQr = require('../src/lib/whatsappQr');
    jest.spyOn(whatsappQr, 'start').mockResolvedValue({ status: 'qr', qr: 'data:image/png;base64,AAAA', phone: null });
    jest.spyOn(whatsappQr, 'getStatus').mockReturnValue({ status: 'qr', qr: 'data:image/png;base64,AAAA', phone: null });
    const a = await mkOrg(); const code = await makeAffiliate(a.org);
    const withRef = await request(app).post('/api/auth/whatsapp/start').set('X-Niro-QR-Browser', 'browser-af-1').send({ ref: code });
    expect(withRef.status).toBe(200);
    const created = await prisma.organization.findUnique({ where: { id: withRef.body.flowId } });
    expect(created).toMatchObject({ referredByOrgId: a.org.id, active: false });
    const bad = await request(app).post('/api/auth/whatsapp/start').set('X-Niro-QR-Browser', 'browser-af-2').send({ ref: 'NOEXISTE1' });
    expect(bad.status).toBe(200);
    expect((await prisma.organization.findUnique({ where: { id: bad.body.flowId } })).referredByOrgId).toBeNull();
    // Un cliente que ya existe (activo) nunca se vuelve referido, aunque llegue con un enlace.
    const existing = await mkOrg();
    expect(await affiliates.attachReferral(existing.org.id, code, { pendingOnly: true })).toBe(false);
    expect((await prisma.organization.findUnique({ where: { id: existing.org.id } })).referredByOrgId).toBeNull();
    const plain = await request(app).post('/api/auth/whatsapp/start').set('X-Niro-QR-Browser', 'browser-af-3').send({});
    expect(plain.status).toBe(200);
    jest.restoreAllMocks();
  });
});

describe('% general del programa (editable desde el panel superadmin)', () => {
  test('por defecto es 30 %; solo el superadmin lo cambia; se aplica a los afiliados sin % propio', async () => {
    const sa = await superadmin();
    const before = await sa.agent.get('/api/superadmin/affiliates');
    expect(before.body.settings.defaultRate).toBe(30);

    const a = await mkOrg(); const code = await makeAffiliate(a.org); // sin % propio: usa el general
    const s = await session(a.owner.email);
    expect((await s.agent.get('/api/org/affiliate/overview')).body.rate).toBe(30);

    // solo superadmin
    expect((await s.agent.patch('/api/superadmin/affiliates/settings').set('X-CSRF-Token', s.csrfToken).send({ rate: 20 })).status).toBe(403);
    // límites
    expect((await sa.agent.patch('/api/superadmin/affiliates/settings').set('X-CSRF-Token', sa.csrfToken).send({ rate: 0 })).status).toBe(400);
    expect((await sa.agent.patch('/api/superadmin/affiliates/settings').set('X-CSRF-Token', sa.csrfToken).send({ rate: 91 })).status).toBe(400);

    const changed = await sa.agent.patch('/api/superadmin/affiliates/settings').set('X-CSRF-Token', sa.csrfToken).send({ rate: 20 });
    expect(changed.status).toBe(200);
    expect(changed.body.defaultRate).toBe(20);

    // ya se refleja en el resumen del afiliado y del superadmin
    expect((await s.agent.get('/api/org/affiliate/overview')).body.rate).toBe(20);
    expect((await sa.agent.get('/api/superadmin/affiliates')).body.settings.defaultRate).toBe(20);

    // y en la comisión de un pago nuevo (sin % propio)
    const c = await mkOrg({ paid: false });
    await affiliates.attachReferral(c.org.id, code);
    await pay(c.org.id); // 49.000 × 20 % = 9.800
    expect((await prisma.affiliateCommission.findFirst({ where: { affiliateOrgId: a.org.id } })).amount).toBe(9800);

    await audit_check();
    async function audit_check() {
      const rows = await prisma.auditLog.findMany({ where: { action: 'affiliate.default_rate_changed' } });
      expect(rows).toHaveLength(1);
      expect(rows[0].metadata).toMatchObject({ before: 30, after: 20 });
    }
  });

  test('un afiliado con % propio no se mueve cuando cambia el general', async () => {
    const sa = await superadmin();
    const a = await mkOrg(); const code = await makeAffiliate(a.org, 60); // % propio fijo
    await sa.agent.patch('/api/superadmin/affiliates/settings').set('X-CSRF-Token', sa.csrfToken).send({ rate: 15 });
    const c = await mkOrg({ paid: false });
    await affiliates.attachReferral(c.org.id, code);
    await pay(c.org.id); // 49.000 × 60 % (propio), no el 15 % general
    expect((await prisma.affiliateCommission.findFirst({ where: { affiliateOrgId: a.org.id } })).amount).toBe(29400);
  });
});

