// Menú «Socios» de la organización: /api/org/affiliate. Solo dueño y administradores (hay dinero de por medio).
// Antes de la aprobación solo existe la solicitud (formulario, estado, correcciones). El panel completo —enlace,
// referidos, comisiones y retiros— responde únicamente si la administración aprobó la solicitud: el control está
// acá, en el servidor, no en lo que muestra la pantalla. Con la membresía vencida el panel sigue abierto para consultar.
const express = require('express');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { audit } = require('../lib/audit');
const { HttpError } = require('../lib/errors');
const { requireAuth, requireRole, requireCsrf, requireOrgContext } = require('../middleware/auth');
const { upload } = require('../middleware/upload');
const affiliates = require('../lib/affiliates');
const applications = require('../lib/partnerApplications');

const router = express.Router();
router.use(requireAuth, requireOrgContext, requireRole('OWNER', 'ADMIN'));

async function loadOrg(req) {
  const org = await prisma.organization.findUnique({ where: { id: req.auth.organizationId } });
  if (!org) throw new HttpError(404, 'Organización no encontrada');
  req.org = org;
  return org;
}
async function loadUser(req) {
  const user = await prisma.user.findUnique({ where: { id: req.auth.userId } });
  if (!user) throw new HttpError(401, 'Sesión no válida');
  return user;
}

async function requireAffiliate(req, _res, next) {
  try {
    const org = req.org || await loadOrg(req);
    if (!org.affiliateEnabled || !org.affiliateVerifiedAt) {
      throw Object.assign(new HttpError(403, 'El panel de socios se habilita cuando la administración aprueba tu solicitud.'), { code: 'PARTNER_NOT_APPROVED' });
    }
    next();
  } catch (err) { next(err); }
}

const sendPrivateFile = (res, next, file, notFound) => {
  res.set({ 'Content-Type': file.mime, 'Content-Disposition': `inline; filename="${file.name}"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  res.sendFile(file.filePath, (err) => { if (err && !res.headersSent) next(new HttpError(404, notFound)); });
};
const filters = (req) => ({ from: req.query.from, to: req.query.to, status: String(req.query.status || ''), page: req.query.page, pageSize: req.query.pageSize });

// Estado liviano para la tarjeta de «Mi plan».
router.get('/status', async (req, res, next) => {
  try {
    const org = await loadOrg(req);
    const application = await prisma.partnerApplication.findUnique({ where: { organizationId: org.id }, select: { status: true, submittedAt: true } });
    res.json({ state: applications.stateOf(org, application), enabled: org.affiliateEnabled && Boolean(org.affiliateVerifiedAt), submittedAt: application?.submittedAt || null, membership: applications.membershipOf(org), policy: await affiliates.policy() });
  } catch (err) { next(err); }
});

// ---------- Solicitud para ser socio ----------
router.get('/application', async (req, res, next) => {
  try {
    const org = await loadOrg(req);
    const [state, policy] = await Promise.all([applications.stateFor(org, await loadUser(req), await affiliates.rateFor(org)), affiliates.policy()]);
    res.json({ ...state, policy });
  } catch (err) { next(err); }
});

router.post('/application', requireCsrf, upload.single('document'), async (req, res, next) => {
  try {
    const org = await loadOrg(req);
    const user = await loadUser(req);
    const { application, profileUpdated } = await applications.submit(org, user, req.body || {}, req.file || null);
    await audit(prisma, { organizationId: org.id, actorUserId: user.id, action: 'partner.application_submitted', entityType: 'PartnerApplication', entityId: application.id, metadata: { termsVersion: application.termsVersion, profileUpdated } });
    res.status(201).json({ ok: true, state: 'submitted', profileUpdated });
  } catch (err) { next(err); }
});

// Copia del documento de identidad: solo quien la presentó (ni otros administradores de la misma cuenta).
router.get('/application/document', async (req, res, next) => {
  try { sendPrivateFile(res, next, await applications.documentFile({ organizationId: req.auth.organizationId, userId: req.auth.userId }), 'Documento no encontrado'); }
  catch (err) { next(err); }
});

// ---------- Panel del socio (solicitud aprobada) ----------
router.get('/dashboard', requireAffiliate, async (req, res, next) => {
  try {
    const user = await loadUser(req);
    res.json({ ...(await affiliates.dashboard(req.org, { from: req.query.from, to: req.query.to })), partner: { name: user.name, organization: req.org.name, verified: Boolean(user.partnerVerifiedAt) } });
  } catch (err) { next(err); }
});
router.get('/overview', requireAffiliate, async (req, res, next) => {
  try { res.json(await affiliates.overview(req.org)); } catch (err) { next(err); }
});
router.get('/terms', requireAffiliate, async (req, res, next) => {
  try { res.json({ terms: applications.terms(await affiliates.rateFor(req.org)), policy: await affiliates.policy() }); } catch (err) { next(err); }
});
router.get('/referrals', requireAffiliate, async (req, res, next) => {
  try {
    res.json({ referrals: await affiliates.listReferrals(req.org.id, { status: String(req.query.status || ''), expiringDays: req.query.expiringDays, from: req.query.from, to: req.query.to, q: req.query.q }) });
  } catch (err) { next(err); }
});
router.get('/orders', requireAffiliate, async (req, res, next) => {
  try { res.json({ orders: await affiliates.listOrders(req.org.id) }); } catch (err) { next(err); }
});
router.get('/earnings', requireAffiliate, async (req, res, next) => {
  try { res.json(await affiliates.listEarningsPage(req.org.id, filters(req))); } catch (err) { next(err); }
});
router.get('/earnings.csv', requireAffiliate, async (req, res, next) => {
  try {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="mis-comisiones-${new Date().toISOString().slice(0, 10)}.csv"` });
    res.send(await affiliates.commissionsCsv(req.org.id, filters(req)));
  } catch (err) { next(err); }
});
// QR del enlace personal (material comercial para imprimir o compartir).
router.get('/qr.png', requireAffiliate, async (req, res, next) => {
  try {
    const code = req.org.affiliateCode || await affiliates.ensureCode(req.org.id);
    const link = affiliates.linkFor(code) || `/r/${code}`;
    const png = await require('qrcode').toBuffer(link, { type: 'png', width: 720, margin: 2, errorCorrectionLevel: 'M' });
    res.set({ 'Content-Type': 'image/png', 'Content-Disposition': `inline; filename="niro-socio-${code}.png"`, 'Cache-Control': 'private, max-age=300' });
    res.send(png);
  } catch (err) { next(err); }
});

// ---------- Cobrar mis ganancias ----------
router.get('/payout-profile', requireAffiliate, (req, res) => {
  res.json({ profile: affiliates.sanitizeProfile(req.org.affiliatePayoutProfile) });
});
router.put('/payout-profile', requireAffiliate, requireCsrf, async (req, res, next) => {
  try {
    const profile = await affiliates.savePayoutProfile(req.org, req.body || {});
    await audit(prisma, { organizationId: req.org.id, actorUserId: req.auth.userId, action: 'affiliate.payout_profile_updated', entityType: 'Organization', entityId: req.org.id, metadata: { bank: profile.bank, accountType: profile.accountType } });
    res.json({ profile });
  } catch (err) { next(err); }
});

router.get('/payouts', requireAffiliate, async (req, res, next) => {
  try { res.json(await affiliates.listPayoutsPage(req.org.id, filters(req))); } catch (err) { next(err); }
});
router.get('/payouts.csv', requireAffiliate, async (req, res, next) => {
  try {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="mis-retiros-${new Date().toISOString().slice(0, 10)}.csv"` });
    res.send(await affiliates.payoutsCsv(req.org.id, filters(req)));
  } catch (err) { next(err); }
});
router.get('/payouts/:id/receipt', requireAffiliate, async (req, res, next) => {
  try { sendPrivateFile(res, next, await affiliates.receiptFile(req.params.id, req.org.id), 'Comprobante no encontrado'); } catch (err) { next(err); }
});

// El socio confirma el importe que vio (expectedAmount) y la cuenta de destino que tiene cargada.
router.post('/payouts', requireAffiliate, requireCsrf, async (req, res, next) => {
  try {
    const { expectedAmount, confirm } = z.object({ expectedAmount: z.number().int().nonnegative(), confirm: z.literal(true) }).parse(req.body || {});
    const payout = await affiliates.requestPayout(req.org, { expectedAmount, userId: req.auth.userId, confirm });
    await audit(prisma, { organizationId: req.org.id, actorUserId: req.auth.userId, action: 'affiliate.payout_requested', entityType: 'AffiliatePayout', entityId: payout.id, metadata: { amount: payout.amount } });
    res.status(201).json({ payout: { id: payout.id, amount: payout.amount, status: payout.status, requestedAt: payout.requestedAt } });
  } catch (err) { next(err); }
});

module.exports = router;
