const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const billing = require('../src/lib/billing');
const affiliates = require('../src/lib/affiliates');
const applications = require('../src/lib/partnerApplications');
const partners = require('./helpers/partners');

// Programa de socios — recorrido completo: solicitud con datos y documento → revisión de la administración
// (aprobar, pedir correcciones o rechazar) → panel habilitado → comisiones según el estado del socio.
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });
beforeEach(async () => { await resetDb(); sessions.clear(); await affiliates.updateSettings({ holdDays: 0 }); });

const DAY = 24 * 3600 * 1000;
let seq = 0;
// Un inicio de sesión por persona y por prueba (el límite de intentos por IP corta un archivo con muchos logins).
const sessions = new Map();
async function as(user) {
  if (!sessions.has(user.email)) sessions.set(user.email, await loginAgent(app, user.email));
  return sessions.get(user.email);
}
async function mkOrg({ paid = true, name } = {}) {
  seq += 1;
  const org = await createOrganization(prisma, { slug: `pa-${Date.now()}-${seq}`, name: name || `Org ${seq}` });
  await prisma.organization.update({ where: { id: org.id }, data: paid ? { paidUntil: new Date(Date.now() + 20 * DAY) } : { trialEndsAt: new Date(Date.now() + 3600 * 1000) } });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner${seq}@pa.test`, role: 'OWNER' });
  await prisma.callAccount.create({ data: { organizationId: org.id, name: 'WhatsApp principal', phoneNumber: `59598${String(2000000 + seq)}`, status: 'CONNECTED', createdByUserId: owner.id } });
  return { org, owner };
}
async function superadmin() {
  const admin = await createUser(prisma, { organizationId: null, email: `sa${Date.now()}${seq++}@pa.test`, role: 'SUPERADMIN' });
  return as(admin);
}
async function pay(orgId, amount = 49000) {
  const payment = await prisma.billingPayment.create({ data: { organizationId: orgId, amount, periodDays: 30, planName: 'Plan Niro', status: 'pending' } });
  return billing.activatePayment(payment, { paymentMethod: 'card' });
}
const ALL = applications.DECLARATIONS.map((d) => d.key);
const FORM = { fullName: 'Ana Gómez', documentNumber: '1.234.567', birthDate: '1990-05-10', address: 'Av. Siempre Viva 123, Asunción', phone: '+595981555000' };
// Envía la solicitud como formulario con archivo, igual que la pantalla.
function submit(s, { fields = {}, declarations = ALL, file = true, termsVersion = applications.TERMS_VERSION, syncProfile = false } = {}) {
  const req = s.agent.post('/api/org/affiliate/application').set('X-CSRF-Token', s.csrfToken);
  for (const [key, value] of Object.entries({ ...FORM, ...fields })) req.field(key, value);
  req.field('declarations', JSON.stringify(declarations)).field('termsVersion', termsVersion);
  if (syncProfile) req.field('syncProfile', 'true');
  if (file) req.attach('document', partners.PNG, { filename: 'cedula frente.png', contentType: 'image/png' });
  return req;
}
const review = (sa, id, action, note) => sa.agent.post(`/api/superadmin/affiliates/applications/${id}/${action}`).set('X-CSRF-Token', sa.csrfToken).send(note === undefined ? {} : { note });

describe('solicitud para ser socio', () => {
  test('formulario, validaciones, coincidencia con el perfil y documento privado', async () => {
    const { org, owner } = await mkOrg();
    const s = await as(owner);

    const empty = (await s.agent.get('/api/org/affiliate/application')).body;
    expect(empty).toMatchObject({ state: 'none', canSubmit: true, application: null, membership: { active: true }, profile: { name: owner.name, phone: null } });
    expect(empty.terms.version).toBe(applications.TERMS_VERSION);
    expect(empty.terms.sections).toHaveLength(8);
    expect(empty.terms.declarations.map((d) => d.key)).toEqual(ALL);
    expect(empty.terms.sections[3].paragraphs[0]).toContain('30%'); // el % es el configurado, no un texto fijo

    // Validaciones antes de enviar.
    expect((await submit(s, { file: false, syncProfile: true })).status).toBe(400);
    const minor = new Date(Date.now() - 17 * 365 * DAY).toISOString().slice(0, 10);
    const tooYoung = await submit(s, { fields: { birthDate: minor }, syncProfile: true });
    expect(tooYoung.status).toBe(400);
    expect(tooYoung.body.error).toMatch(/mayor de 18/);
    expect((await submit(s, { fields: { fullName: 'Ana' }, syncProfile: true })).status).toBe(400);
    expect((await submit(s, { fields: { documentNumber: '12' }, syncProfile: true })).status).toBe(400);
    expect((await submit(s, { fields: { address: 'corta' }, syncProfile: true })).status).toBe(400);
    expect((await submit(s, { declarations: ALL.slice(0, 2), syncProfile: true })).status).toBe(400); // falta una declaración
    expect((await submit(s, { declarations: [], syncProfile: true })).status).toBe(400); // casillas sin marcar
    expect((await submit(s, { termsVersion: '2020-01-01', syncProfile: true })).status).toBe(409); // términos viejos
    const pdfAsExe = await s.agent.post('/api/org/affiliate/application').set('X-CSRF-Token', s.csrfToken)
      .field('fullName', FORM.fullName).attach('document', Buffer.from('MZ'), { filename: 'virus.exe', contentType: 'application/x-msdownload' });
    expect(pdfAsExe.status).toBe(400);

    // Los datos no coinciden con el perfil (nombre distinto y sin teléfono): hay que corregir antes de enviar.
    const mismatch = await submit(s);
    expect(mismatch.status).toBe(409);
    expect(mismatch.body.code).toBe('PROFILE_MISMATCH');
    expect(mismatch.body.data.mismatches.map((m) => m.field).sort()).toEqual(['name', 'phone']);
    expect(await prisma.partnerApplication.count()).toBe(0);

    // Actualizando el perfil con los datos de la solicitud, se envía.
    const sent = await submit(s, { syncProfile: true });
    expect(sent.status).toBe(201);
    expect(sent.body).toMatchObject({ state: 'submitted', profileUpdated: true });
    expect(await prisma.user.findUnique({ where: { id: owner.id } })).toMatchObject({ name: 'Ana Gómez', phone: '+595981555000' });

    const mine = (await s.agent.get('/api/org/affiliate/application')).body;
    expect(mine).toMatchObject({ state: 'submitted', canSubmit: false, isApplicant: true, termsCurrent: true });
    expect(mine.application).toMatchObject({ fullName: 'Ana Gómez', documentNumber: '1234567', birthDate: '1990-05-10', termsVersion: applications.TERMS_VERSION, document: { mime: 'image/png', name: 'cedula frente.png' } });
    expect(mine.application.events.map((e) => e.type)).toEqual(['submitted']);
    // Quedan la fecha, el usuario y la versión de los términos, y cada declaración aceptada.
    const saved = await prisma.partnerApplication.findUnique({ where: { organizationId: org.id } });
    expect(saved).toMatchObject({ userId: owner.id, termsVersion: applications.TERMS_VERSION, status: 'submitted' });
    expect(saved.termsAcceptedAt).toBeInstanceOf(Date);
    expect(saved.declarations.map((d) => d.key)).toEqual(ALL);
    expect(saved.declarations.every((d) => d.acceptedAt && d.text.length > 20)).toBe(true);
    expect(await prisma.auditLog.count({ where: { organizationId: org.id, action: 'partner.application_submitted' } })).toBe(1);

    // No se puede enviar dos veces ni entrar al panel antes de la aprobación.
    expect((await submit(s, { syncProfile: true })).status).toBe(409);
    expect((await s.agent.get('/api/org/affiliate/dashboard')).status).toBe(403);
    expect((await s.agent.get('/api/org/affiliate/referrals')).status).toBe(403);
    expect((await s.agent.put('/api/org/affiliate/payout-profile').set('X-CSRF-Token', s.csrfToken).send(partners.BANK)).status).toBe(403);

    // La copia del documento: solo quien la presentó.
    const doc = await s.agent.get('/api/org/affiliate/application/document');
    expect(doc.status).toBe(200);
    expect(doc.headers['content-type']).toMatch(/image\/png/);
    expect(doc.headers['cache-control']).toMatch(/no-store/);
    const coAdmin = await createUser(prisma, { organizationId: org.id, email: `admin${seq++}@pa.test`, role: 'ADMIN' });
    const c = await as(coAdmin);
    expect((await c.agent.get('/api/org/affiliate/application/document')).status).toBe(404);
    const theirs = (await c.agent.get('/api/org/affiliate/application')).body;
    expect(theirs).toMatchObject({ state: 'submitted', canSubmit: false, isApplicant: false });
    expect(theirs.application).toMatchObject({ applicantName: 'Ana Gómez' });
    expect(theirs.application.documentNumber).toBeUndefined();
    expect(theirs.application.address).toBeUndefined();
    // …ni por la ruta de fotos de perfil (que sirve los archivos de la carpeta de la organización)…
    const file = saved.documentKey.split('/').pop();
    expect(saved.documentKey.startsWith(`partner-docs/${org.id}/`)).toBe(true);
    expect((await c.agent.get(`/api/org/profile/avatar/${org.id}/${file}`)).status).toBe(404);
    // …ni un agente, ni otra cuenta.
    const agent = await createUser(prisma, { organizationId: org.id, email: `agent${seq++}@pa.test`, role: 'AGENT' });
    expect((await (await as(agent)).agent.get('/api/org/affiliate/application')).status).toBe(403);
    const other = await mkOrg();
    expect((await (await as(other.owner)).agent.get('/api/org/affiliate/application/document')).status).toBe(404);
  });

  test('revisión: correcciones → reenvío; rechazo con motivo → nueva solicitud; aprobación habilita el panel y la estrella', async () => {
    const { org, owner } = await mkOrg({ name: 'Ferretería Sol' });
    const s = await as(owner);
    await submit(s, { syncProfile: true });
    const other = await mkOrg();
    await submit(await as(other.owner), { fields: { fullName: 'Bruno Díaz', documentNumber: '7654321' }, syncProfile: true });
    const sa = await superadmin();

    // Un cliente no entra a la administración.
    expect((await s.agent.get('/api/superadmin/affiliates/applications')).status).toBe(403);

    // Listado con filtros por estado, nombre, documento y fecha.
    const all = (await sa.agent.get('/api/superadmin/affiliates/applications')).body;
    expect(all).toMatchObject({ total: 2, counts: { submitted: 2 } });
    expect((await sa.agent.get('/api/superadmin/affiliates/applications?status=approved')).body.total).toBe(0);
    expect((await sa.agent.get('/api/superadmin/affiliates/applications?q=gomez')).body.items.map((i) => i.fullName)).toEqual(['Ana Gómez']); // sin tilde también lo encuentra
    expect((await sa.agent.get('/api/superadmin/affiliates/applications?q=nadie')).body.total).toBe(0);
    expect((await sa.agent.get('/api/superadmin/affiliates/applications?q=7.654.321')).body.items.map((i) => i.fullName)).toEqual(['Bruno Díaz']);
    expect((await sa.agent.get('/api/superadmin/affiliates/applications?q=Ferreter')).body.items.map((i) => i.organization)).toEqual(['Ferretería Sol']);
    expect((await sa.agent.get('/api/superadmin/affiliates/applications?from=2000-01-01&to=2000-12-31')).body.total).toBe(0);
    const today = partners.today();
    expect((await sa.agent.get(`/api/superadmin/affiliates/applications?from=${today}&to=${today}`)).body.total).toBe(2);
    expect((await sa.agent.get('/api/superadmin/affiliates')).body.summary.requests).toBe(2);

    const id = all.items.find((i) => i.organizationId === org.id).id;
    const detail = (await sa.agent.get(`/api/superadmin/affiliates/applications/${id}`)).body.application;
    expect(detail).toMatchObject({
      status: 'submitted', fullName: 'Ana Gómez', documentNumber: '1234567', age: expect.any(Number), canApprove: true, missing: [],
      profileMatch: { ok: true, mismatches: [] }, membership: { active: true, state: 'active' },
      terms: { version: applications.TERMS_VERSION, isCurrent: true }, applicant: { email: owner.email, role: 'OWNER' }
    });
    expect(detail.declarations).toHaveLength(3);
    expect(detail.declarations.every((d) => d.acceptedAt)).toBe(true);
    // El documento adjunto se abre con acceso privado y queda registrado quién lo vio.
    const doc = await sa.agent.get(detail.document.url);
    expect(doc.status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: 'partner.document_viewed', entityId: id } })).toBe(1);

    // Pedir correcciones exige las observaciones.
    expect((await review(sa, id, 'changes')).status).toBe(400);
    const changes = await review(sa, id, 'changes', 'La foto del documento está borrosa');
    expect(changes.status).toBe(200);
    expect(changes.body.application.status).toBe('needs_changes');
    expect((await review(sa, id, 'approve')).status).toBe(409); // no se aprueba lo que espera correcciones
    const fix = (await s.agent.get('/api/org/affiliate/application')).body;
    expect(fix).toMatchObject({ state: 'needs_changes', canSubmit: true, application: { reviewNote: 'La foto del documento está borrosa' } });
    // Solo el titular corrige su solicitud.
    const coAdmin = await createUser(prisma, { organizationId: org.id, email: `admin${seq++}@pa.test`, role: 'ADMIN' });
    expect((await submit(await as(coAdmin), { syncProfile: true })).status).toBe(403);
    // Corrige y reenvía (puede conservar la copia del documento ya cargada).
    expect((await submit(s, { file: false, fields: { address: 'Calle Palma 456, Asunción' } })).status).toBe(201);
    expect((await s.agent.get('/api/org/affiliate/application')).body).toMatchObject({ state: 'submitted', application: { address: 'Calle Palma 456, Asunción', reviewNote: null } });

    // Rechazo con motivo; después puede volver a solicitar.
    expect((await review(sa, id, 'reject', '')).status).toBe(400);
    expect((await review(sa, id, 'reject', 'El documento no corresponde al titular')).status).toBe(200);
    expect((await s.agent.get('/api/org/affiliate/application')).body).toMatchObject({ state: 'rejected', canSubmit: true, application: { reviewNote: 'El documento no corresponde al titular' } });
    expect((await s.agent.get('/api/org/affiliate/dashboard')).status).toBe(403);
    expect((await submit(s)).status).toBe(201);

    // Aprobación: habilita el panel, el enlace y la estrella; avisa al socio; queda quién decidió y cuándo.
    const approved = await review(sa, id, 'approve');
    expect(approved.status).toBe(200);
    expect(approved.body.application).toMatchObject({ status: 'approved', state: 'approved', organization: { enabled: true } });
    expect((await review(sa, id, 'approve')).status).toBe(409);
    expect((await review(sa, id, 'reject', 'tarde para rechazar')).status).toBe(409);
    const after = await prisma.organization.findUnique({ where: { id: org.id } });
    expect(after).toMatchObject({ affiliateEnabled: true });
    expect(after.affiliateVerifiedAt).toBeInstanceOf(Date);
    expect(after.affiliateCode).toMatch(/^[A-Z0-9]{8}$/);
    const me = (await s.agent.get('/api/auth/me')).body.user;
    expect(me).toMatchObject({ partnerVerified: true, organization: { services: { affiliate: true } } });
    const dash = await s.agent.get('/api/org/affiliate/dashboard');
    expect(dash.status).toBe(200);
    expect(dash.body).toMatchObject({ enabled: true, verified: true, partner: { name: 'Ana Gómez', verified: true }, membership: { active: true }, code: after.affiliateCode });
    expect((await s.agent.get('/api/org/affiliate/application')).body).toMatchObject({ state: 'approved', canSubmit: false });
    expect(await prisma.platformNotice.count({ where: { organizationId: org.id, title: '¡Bienvenido, socio!' } })).toBe(1);
    // Historial completo de observaciones y cambios de estado, con el administrador de cada decisión.
    const history = (await sa.agent.get(`/api/superadmin/affiliates/applications/${id}`)).body.application.events;
    expect(history.map((e) => e.type)).toEqual(['submitted', 'needs_changes', 'resubmitted', 'rejected', 'resubmitted', 'approved']);
    expect(history.filter((e) => ['needs_changes', 'rejected', 'approved'].includes(e.type)).every((e) => e.actorUserId === sa.user.id)).toBe(true);
    expect(await prisma.auditLog.count({ where: { organizationId: org.id, action: { in: ['partner.application_changes_requested', 'partner.application_rejected', 'partner.application_approved'] } } })).toBe(3);
    // La otra cuenta sigue sin panel: su solicitud no se aprobó.
    expect((await (await as(other.owner)).agent.get('/api/org/affiliate/dashboard')).status).toBe(403);
  });

  test('no se aprueba una solicitud incompleta, con términos anteriores o de un titular que ya no administra la cuenta', async () => {
    const { org, owner } = await mkOrg();
    await submit(await as(owner), { syncProfile: true });
    const sa = await superadmin();
    const application = await prisma.partnerApplication.findUnique({ where: { organizationId: org.id } });
    const approve = () => review(sa, application.id, 'approve');
    const missing = async () => (await sa.agent.get(`/api/superadmin/affiliates/applications/${application.id}`)).body.application;

    await prisma.partnerApplication.update({ where: { id: application.id }, data: { documentKey: null } });
    let res = await approve();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('APPLICATION_INCOMPLETE');
    expect((await missing())).toMatchObject({ canApprove: false, missing: [expect.stringMatching(/documento/)] });

    await prisma.partnerApplication.update({ where: { id: application.id }, data: { documentKey: application.documentKey, termsVersion: '2025-01-01' } });
    res = await approve();
    expect(res.status).toBe(409);
    expect((await missing()).terms).toMatchObject({ isCurrent: false, version: '2025-01-01', current: applications.TERMS_VERSION });

    await prisma.partnerApplication.update({ where: { id: application.id }, data: { termsVersion: applications.TERMS_VERSION, declarations: application.declarations.slice(0, 1) } });
    expect((await approve()).status).toBe(409);

    await prisma.partnerApplication.update({ where: { id: application.id }, data: { declarations: application.declarations } });
    await prisma.user.update({ where: { id: owner.id }, data: { active: false } });
    expect((await approve()).status).toBe(409);
    expect((await prisma.organization.findUnique({ where: { id: org.id } })).affiliateEnabled).toBe(false);

    await prisma.user.update({ where: { id: owner.id }, data: { active: true } });
    expect((await approve()).status).toBe(200);
  });
});

describe('comisión según el estado del socio al confirmarse el pago', () => {
  // Liga un cliente a `partnerOrgId` (lo que hace el enlace cuando el socio ya está aprobado).
  async function clientOf(partnerOrgId) {
    const c = await mkOrg({ paid: false });
    await prisma.organization.update({ where: { id: c.org.id }, data: { referredByOrgId: partnerOrgId, referredAt: new Date() } });
    return c;
  }

  test('aprobado, verificado y con membresía activa: gana; el mismo pago notificado dos veces genera una sola comisión', async () => {
    const a = await mkOrg(); await partners.approvePartner(prisma, a.org);
    const c = await clientOf(a.org.id);
    const paid = await pay(c.org.id, 100000);
    await billing.activatePayment(paid, { paymentMethod: 'card' }); // la misma notificación otra vez
    await billing.activatePayment(await prisma.billingPayment.findUnique({ where: { id: paid.id } }));
    expect(await affiliates.onPaymentPaid(paid)).toBeNull();
    const rows = await prisma.affiliateCommission.findMany({ where: { affiliateOrgId: a.org.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'available', amount: 30000, baseAmount: 100000, rate: 30, paymentId: paid.id });
    await pay(c.org.id, 100000); // la renovación del referido también comisiona
    expect(await affiliates.balances(a.org.id)).toMatchObject({ available: 60000, lost: 0 });
  });

  test('membresía vencida: la comisión se pierde, queda registrada con importe, fecha y motivo, y renovar no la recupera', async () => {
    const a = await mkOrg(); await partners.approvePartner(prisma, a.org);
    const c = await clientOf(a.org.id);
    await pay(c.org.id, 100000); // ganada con la membresía al día
    await prisma.organization.update({ where: { id: a.org.id }, data: { paidUntil: new Date(Date.now() - DAY) } });
    await pay(c.org.id, 100000); // se confirma con la membresía vencida

    const lost = await prisma.affiliateCommission.findFirst({ where: { affiliateOrgId: a.org.id, status: 'lost' } });
    expect(lost).toMatchObject({ amount: 30000, baseAmount: 100000, rate: 30, reason: 'plan_vencido', availableAt: null, payoutId: null });
    expect(lost.createdAt).toBeInstanceOf(Date);
    // No suma al saldo; y lo ganado antes del vencimiento no se borra.
    expect(await affiliates.balances(a.org.id)).toMatchObject({ available: 30000, lost: 30000, earned: 30000 });

    // El socio renueva después: la perdida no vuelve; los pagos nuevos sí comisionan.
    await pay(a.org.id, 49000);
    expect((await prisma.organization.findUnique({ where: { id: a.org.id } })).paidUntil.getTime()).toBeGreaterThan(Date.now());
    expect(await affiliates.balances(a.org.id)).toMatchObject({ available: 30000, lost: 30000 });
    expect((await prisma.affiliateCommission.findUnique({ where: { id: lost.id } })).status).toBe('lost');
    await pay(c.org.id, 100000);
    expect(await affiliates.balances(a.org.id)).toMatchObject({ available: 60000, lost: 30000 });

    // Con la membresía vencida el panel sigue abierto para consultar (el resto de la cuenta queda pausado).
    await prisma.organization.update({ where: { id: a.org.id }, data: { paidUntil: new Date(Date.now() - DAY), trialEndsAt: new Date(Date.now() - 2 * DAY) } });
    billing.clearBlockedCache(a.org.id);
    const s = await as(a.owner);
    expect((await s.agent.get('/api/org/contacts')).status).toBe(402);
    const dash = await s.agent.get('/api/org/affiliate/dashboard');
    expect(dash.status).toBe(200);
    expect(dash.body).toMatchObject({ verified: true, membership: { active: false, state: 'expired' }, balance: { available: 60000, lost: 30000 } });
    expect((await s.agent.get('/api/org/affiliate/referrals')).status).toBe(200);
    const history = (await s.agent.get('/api/org/affiliate/earnings?status=lost')).body;
    expect(history).toMatchObject({ total: 1, sum: 30000 });
    expect(history.items[0]).toMatchObject({ status: 'lost', reason: 'plan_vencido', amount: 30000 });
  });

  test('solicitud pendiente, rechazada o programa suspendido: no hay comisión de ningún tipo', async () => {
    const pending = await mkOrg();
    await submit(await as(pending.owner), { syncProfile: true });
    // Sin aprobación no hay código que valga…
    const code = await affiliates.ensureCode(pending.org.id);
    const viaLink = await mkOrg({ paid: false });
    expect(await affiliates.attachReferral(viaLink.org.id, code)).toBe(false);
    // …y aunque un cliente quedara ligado, su pago no genera comisión ni comisión perdida.
    const c = await clientOf(pending.org.id);
    await pay(c.org.id, 100000);
    expect(await prisma.affiliateCommission.count()).toBe(0);

    const sa = await superadmin();
    const application = await prisma.partnerApplication.findUnique({ where: { organizationId: pending.org.id } });
    await review(sa, application.id, 'reject', 'Datos no verificables');
    await pay(c.org.id, 100000);
    expect(await prisma.affiliateCommission.count()).toBe(0);

    // Aprobado y después suspendido por la administración: deja de generar.
    const a = await mkOrg(); await partners.approvePartner(prisma, a.org);
    const c2 = await clientOf(a.org.id);
    await sa.agent.patch(`/api/superadmin/affiliates/${a.org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ enabled: false });
    await pay(c2.org.id, 100000);
    expect(await prisma.affiliateCommission.count()).toBe(0);
    // Al aprobarse (o reactivarse), los pagos que se confirmen desde entonces sí.
    await sa.agent.patch(`/api/superadmin/affiliates/${a.org.id}`).set('X-CSRF-Token', sa.csrfToken).send({ enabled: true });
    await pay(c2.org.id, 100000);
    expect(await prisma.affiliateCommission.count({ where: { affiliateOrgId: a.org.id, status: 'available' } })).toBe(1);
  });
});

describe('panel del socio', () => {
  test('indicadores del período, gráfica, referidos con filtros y aislamiento entre socios', async () => {
    const a = await mkOrg(); const code = await partners.approvePartner(prisma, a.org);
    const b = await mkOrg(); const codeB = await partners.approvePartner(prisma, b.org);
    const mk = async (name, data) => { const c = await mkOrg({ paid: false, name }); await affiliates.attachReferral(c.org.id, code); await prisma.organization.update({ where: { id: c.org.id }, data }); return c; };
    const soon = await mk('Almacén Luna', { paidUntil: new Date(Date.now() + 5 * DAY) });
    await mk('Bazar Centro', { paidUntil: new Date(Date.now() + 12 * DAY) });
    await mk('Casa Verde', { paidUntil: new Date(Date.now() + 25 * DAY) });
    await mk('Depósito Norte', { paidUntil: new Date(Date.now() + 80 * DAY) });
    const expired = await mk('Estudio Sur', { paidUntil: new Date(Date.now() - 3 * DAY), trialEndsAt: new Date(Date.now() - 5 * DAY) });
    await mk('Farmacia Este', {}); // en prueba
    await prisma.organization.update({ where: { id: expired.org.id }, data: { referredAt: new Date(Date.now() - 200 * DAY) } });
    const foreign = await mkOrg({ paid: false, name: 'Cliente de otro socio' });
    await affiliates.attachReferral(foreign.org.id, codeB);
    await pay(soon.org.id, 100000);
    await pay(foreign.org.id, 100000);
    await prisma.organization.update({ where: { id: soon.org.id }, data: { paidUntil: new Date(Date.now() + 5 * DAY) } });
    // Una comisión perdida vieja (fuera del período por defecto).
    await prisma.affiliateCommission.create({ data: { affiliateOrgId: a.org.id, referredOrgId: expired.org.id, kind: 'sale', baseAmount: 50000, rate: 30, amount: 15000, status: 'lost', reason: 'plan_vencido', createdAt: new Date(Date.now() - 100 * DAY) } });

    const s = await as(a.owner);
    const dash = (await s.agent.get('/api/org/affiliate/dashboard')).body;
    expect(dash.period).toMatchObject({ days: 30, granularity: 'day', earned: 30000, lost: 0, sales: 1, newReferrals: 5, paidOut: 0 });
    expect(dash.series).toHaveLength(30);
    expect(dash.series.reduce((sum, p) => sum + p.earned, 0)).toBe(30000);
    expect(dash.series.reduce((sum, p) => sum + p.referrals, 0)).toBe(5);
    expect(dash.series[dash.series.length - 1]).toMatchObject({ date: partners.today(), earned: 30000 });
    // "Al día de hoy": no cambia con el período.
    expect(dash.balance).toMatchObject({ available: 30000, lost: 15000, requested: 0, paid: 0 });
    expect(dash.counts).toMatchObject({ total: 6, active: 4, inactive: 2, trial: 1, expiring7: 1, expiring15: 2, expiring30: 3 });
    expect(dash.link).toContain(`/r/${code}`);

    // El mismo período mueve todos los indicadores que dependen de fechas.
    const old = (await s.agent.get(`/api/org/affiliate/dashboard?from=${new Date(Date.now() - 230 * DAY).toISOString().slice(0, 10)}&to=${new Date(Date.now() - 60 * DAY).toISOString().slice(0, 10)}`)).body;
    expect(old.period).toMatchObject({ granularity: 'month', earned: 0, lost: 15000, lostCount: 1, sales: 0, newReferrals: 1 });
    expect(old.series.reduce((sum, p) => sum + p.lost, 0)).toBe(15000);
    expect(old.balance).toMatchObject({ available: 30000, lost: 15000 });

    // Lista de referidos y filtros.
    const list = async (query = '') => (await s.agent.get(`/api/org/affiliate/referrals${query}`)).body.referrals;
    const everyone = await list();
    expect(everyone).toHaveLength(6);
    expect(everyone.find((r) => r.name === 'Almacén Luna')).toMatchObject({ state: 'active', active: true, daysLeft: 5, planName: 'Plan Niro', commission: 30000, lost: 0, payments: 1 });
    expect(everyone.find((r) => r.name === 'Estudio Sur')).toMatchObject({ state: 'expired', active: false, daysLeft: null, lost: 15000 });
    expect(everyone.find((r) => r.name === 'Farmacia Este')).toMatchObject({ state: 'trial', planName: 'Prueba gratuita' });
    expect((await list('?status=active')).map((r) => r.name).sort()).toEqual(['Almacén Luna', 'Bazar Centro', 'Casa Verde', 'Depósito Norte']);
    expect((await list('?status=inactive')).map((r) => r.name).sort()).toEqual(['Estudio Sur', 'Farmacia Este']);
    expect((await list('?status=expiring&expiringDays=7')).map((r) => r.name)).toEqual(['Almacén Luna']);
    expect((await list('?status=expiring&expiringDays=15')).map((r) => r.name).sort()).toEqual(['Almacén Luna', 'Bazar Centro']);
    expect((await list('?status=expiring&expiringDays=30')).map((r) => r.name).sort()).toEqual(['Almacén Luna', 'Bazar Centro', 'Casa Verde']);
    expect((await list('?q=centro')).map((r) => r.name)).toEqual(['Bazar Centro']);
    expect((await list(`?from=${partners.today()}`)).map((r) => r.name)).not.toContain('Estudio Sur');
    expect((await list(`?to=${new Date(Date.now() - 100 * DAY).toISOString().slice(0, 10)}`)).map((r) => r.name)).toEqual(['Estudio Sur']);
    // El socio solo recibe lo necesario para el seguimiento: nada de documentos ni datos bancarios del referido.
    for (const r of everyone) {
      expect(Object.keys(r).sort()).toEqual(['active', 'commission', 'daysLeft', 'id', 'joinedAt', 'lastPaymentAt', 'lost', 'name', 'paidUntil', 'payments', 'phone', 'planName', 'state', 'totalPaid']);
      if (r.phone) expect(r.phone).toMatch(/•/);
    }

    // Cada socio ve únicamente lo suyo.
    const sb = await as(b.owner);
    expect((await sb.agent.get('/api/org/affiliate/referrals')).body.referrals.map((r) => r.name)).toEqual(['Cliente de otro socio']);
    expect((await sb.agent.get('/api/org/affiliate/dashboard')).body).toMatchObject({ counts: { total: 1 }, balance: { available: 30000, lost: 0 } });
    expect((await sb.agent.get('/api/org/affiliate/earnings')).body.items.map((e) => e.client)).toEqual(['Cliente de otro socio']);
    expect((await list('?q=otro socio'))).toEqual([]);

    // Historial de comisiones: filtros por fecha y estado, paginación y exportación con los mismos filtros.
    for (let i = 0; i < 6; i += 1) await prisma.affiliateCommission.create({ data: { affiliateOrgId: a.org.id, kind: 'adjustment', baseAmount: 0, rate: 0, amount: 1000 + i, status: 'available', reason: 'ajuste', note: `Ajuste ${i}` } });
    const page1 = (await s.agent.get('/api/org/affiliate/earnings?pageSize=5')).body;
    expect(page1).toMatchObject({ total: 8, page: 1, pageSize: 5 });
    expect(page1.items).toHaveLength(5);
    const page2 = (await s.agent.get('/api/org/affiliate/earnings?pageSize=5&page=2')).body;
    expect(page2.items).toHaveLength(3);
    expect(new Set([...page1.items, ...page2.items].map((e) => e.id)).size).toBe(8);
    const sale = [...page1.items, ...page2.items].find((e) => e.kind === 'sale' && e.status === 'available');
    expect(sale).toMatchObject({ client: 'Almacén Luna', baseAmount: 100000, rate: 30, amount: 30000, payment: { planName: 'Plan Niro', ref: expect.stringMatching(/^[A-Z0-9]{8}$/) } });
    expect((await s.agent.get('/api/org/affiliate/earnings?status=lost')).body.total).toBe(1);
    expect((await s.agent.get(`/api/org/affiliate/earnings?from=${partners.today()}`)).body.total).toBe(7);
    const csv = (await s.agent.get('/api/org/affiliate/earnings.csv?status=lost')).text;
    expect(csv.split('\n').filter(Boolean)).toHaveLength(2);
    expect(csv).toContain('Membresía inactiva al confirmarse el pago');
    expect(csv).not.toContain('Cliente de otro socio');
  });
});
