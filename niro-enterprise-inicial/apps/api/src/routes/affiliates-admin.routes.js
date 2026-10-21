// Administración del programa de socios (superadmin): /api/superadmin/affiliates.
// Revisar solicitudes (aprobar, pedir correcciones o rechazar), suspender o reactivar socios, y aprobar, pagar
// (con fecha, referencia y comprobante) o rechazar retiros. Cada decisión queda con el administrador y la fecha.
const express = require('express');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { audit } = require('../lib/audit');
const { HttpError } = require('../lib/errors');
const { requireAuth, requireRole, requireCsrf } = require('../middleware/auth');
const { upload } = require('../middleware/upload');
const affiliates = require('../lib/affiliates');
const applications = require('../lib/partnerApplications');

const sendPrivateFile = (res, next, file, notFound) => {
  res.set({ 'Content-Type': file.mime, 'Content-Disposition': `inline; filename="${file.name}"`, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  res.sendFile(file.filePath, (err) => { if (err && !res.headersSent) next(new HttpError(404, notFound)); });
};
const dayRange = (value, end) => (/^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) ? affiliates.parsePeriod(value, value)[end ? 'end' : 'start'] : null);
async function actorOf(req) {
  const user = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { id: true, name: true } });
  return user || { id: req.auth.userId, name: null };
}

const router = express.Router();
router.use(requireAuth, requireRole('SUPERADMIN'));

router.get('/', async (_req, res, next) => {
  try { res.json(await affiliates.adminOverview()); } catch (err) { next(err); }
});

// % general de comisión (el que aplica a todo socio sin un % propio). Se puede cambiar sin redeploy.
// Va ANTES de /:orgId: si no, "settings" se interpretaría como un id de organización.
router.patch('/settings', requireCsrf, async (req, res, next) => {
  try {
    const patch = z.object({
      rate: z.number().int().min(1).max(90).optional(),
      holdDays: z.number().int().min(0).max(90).optional(),
      renewals: z.boolean().optional(),
      minPayoutGs: z.number().int().min(0).max(100000000).optional()
    }).refine((v) => Object.keys(v).length > 0, { message: 'No hay cambios para aplicar' }).parse(req.body || {});
    const before = await affiliates.settings();
    const after = await affiliates.updateSettings(patch);
    const onlyRate = Object.keys(patch).length === 1 && patch.rate !== undefined;
    await audit(prisma, {
      organizationId: null, actorUserId: req.auth.userId, entityType: 'PlatformSetting', entityId: 'partnerProgram',
      action: onlyRate ? 'affiliate.default_rate_changed' : 'affiliate.settings_changed',
      metadata: onlyRate ? { before: before.rate, after: after.rate } : { before, after }
    });
    res.json({ ok: true, defaultRate: after.rate, settings: after });
  } catch (err) { next(err); }
});

// ---------- Solicitudes de socios ----------
// Filtros: estado, fechas de envío y búsqueda por nombre, cuenta o documento.
router.get('/applications', async (req, res, next) => {
  try {
    res.json(await applications.adminList({
      status: String(req.query.status || ''), q: String(req.query.q || ''), from: dayRange(req.query.from, false), to: dayRange(req.query.to, true),
      page: req.query.page, pageSize: req.query.pageSize
    }));
  } catch (err) { next(err); }
});
router.get('/applications/:id', async (req, res, next) => {
  try { res.json({ application: await applications.adminDetail(req.params.id) }); } catch (err) { next(err); }
});
// Copia del documento de identidad: acceso privado, y cada apertura queda en la auditoría.
router.get('/applications/:id/document', async (req, res, next) => {
  try {
    const file = await applications.documentFile({ applicationId: req.params.id });
    await audit(prisma, { organizationId: file.application.organizationId, actorUserId: req.auth.userId, action: 'partner.document_viewed', entityType: 'PartnerApplication', entityId: file.application.id });
    sendPrivateFile(res, next, file, 'Documento no encontrado');
  } catch (err) { next(err); }
});
router.post('/applications/:id/:action(approve|changes|reject)', requireCsrf, async (req, res, next) => {
  try {
    const { note } = z.object({ note: z.string().max(1000).optional() }).parse(req.body || {});
    const application = await applications.review(req.params.id, req.params.action, note, await actorOf(req));
    await audit(prisma, {
      organizationId: application.organization.id, actorUserId: req.auth.userId, entityType: 'PartnerApplication', entityId: application.id,
      action: { approve: 'partner.application_approved', changes: 'partner.application_changes_requested', reject: 'partner.application_rejected' }[req.params.action],
      metadata: { note: note || null, termsVersion: application.terms.version }
    });
    res.json({ ok: true, application });
  } catch (err) { next(err); }
});

// Reportes para exportar (CSV, abre en Excel). Van antes de /:orgId por la misma razón que /settings.
router.get('/export/commissions.csv', async (_req, res, next) => {
  try {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="comisiones-socios-${new Date().toISOString().slice(0, 10)}.csv"` });
    res.send(await affiliates.commissionsCsv());
  } catch (err) { next(err); }
});
router.get('/export/payouts.csv', async (_req, res, next) => {
  try {
    res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="liquidaciones-socios-${new Date().toISOString().slice(0, 10)}.csv"` });
    res.send(await affiliates.payoutsCsv());
  } catch (err) { next(err); }
});

// Corregir la atribución de un cliente a un socio (o quitarla). Solo afecta pagos futuros.
router.patch('/referrals/:orgId', requireCsrf, async (req, res, next) => {
  try {
    const { affiliateOrgId } = z.object({ affiliateOrgId: z.string().min(1).nullable() }).parse(req.body || {});
    const before = await prisma.organization.findUnique({ where: { id: req.params.orgId }, select: { referredByOrgId: true } });
    const updated = await affiliates.setReferral(req.params.orgId, affiliateOrgId);
    await audit(prisma, { organizationId: updated.id, actorUserId: req.auth.userId, action: 'affiliate.referral_changed', entityType: 'Organization', entityId: updated.id, metadata: { from: before?.referredByOrgId || null, to: updated.referredByOrgId } });
    res.json({ ok: true, referredByOrgId: updated.referredByOrgId });
  } catch (err) { next(err); }
});

// Detalle de un socio: sus referidos, ganancias y retiros.
router.get('/:orgId', async (req, res, next) => {
  try {
    const org = await prisma.organization.findUnique({ where: { id: req.params.orgId } });
    if (!org) throw new HttpError(404, 'Organización no encontrada');
    const [overview, referrals, earnings, payouts] = await Promise.all([
      affiliates.overview(org), affiliates.listReferrals(org.id), affiliates.listEarnings(org.id), affiliates.listPayouts(org.id)
    ]);
    res.json({ overview, referrals, earnings, payouts });
  } catch (err) { next(err); }
});

// Suspende o reactiva el programa de un socio ya aprobado (y su % propio, vacío = el general). Activarlo por primera
// vez no pasa por acá: se hace aprobando su solicitud.
router.patch('/:orgId', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ enabled: z.boolean().optional(), rate: z.number().int().min(1).max(90).nullable().optional() })
      .refine((v) => Object.keys(v).length > 0, { message: 'No hay cambios para aplicar' }).parse(req.body || {});
    const { before, after } = await affiliates.setEnabled(req.params.orgId, body, await actorOf(req));
    await audit(prisma, {
      organizationId: after.id, actorUserId: req.auth.userId,
      action: body.enabled === undefined ? 'affiliate.rate_changed' : body.enabled ? 'affiliate.enabled' : 'affiliate.disabled',
      entityType: 'Organization', entityId: after.id, metadata: { enabled: after.affiliateEnabled, rate: after.affiliateRate }
    });
    if (body.enabled === true && !before.affiliateEnabled) {
      await prisma.platformNotice.create({ data: { audience: 'org', organizationId: after.id, title: 'Reactivamos tu panel de socio', body: 'Tu participación en el programa de socios está activa otra vez. Buscá «Socios» en el menú.', level: 'success', createdByUserId: req.auth.userId } }).catch(() => {});
    }
    res.json({ ok: true, enabled: after.affiliateEnabled, code: after.affiliateCode, link: affiliates.linkFor(after.affiliateCode), rate: await affiliates.rateFor(after) });
  } catch (err) { next(err); }
});

router.get('/payouts/:id/receipt', async (req, res, next) => {
  try { sendPrivateFile(res, next, await affiliates.receiptFile(req.params.id), 'Comprobante no encontrado'); } catch (err) { next(err); }
});

// Pendiente → Aprobado. El importe sigue reservado: todavía no está pagado.
router.post('/payouts/:id/approve', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ note: z.string().max(500).optional() }).parse(req.body || {});
    const payout = await affiliates.approvePayout(req.params.id, body, req.auth.userId);
    await audit(prisma, { organizationId: payout.affiliateOrgId, actorUserId: req.auth.userId, action: 'affiliate.payout_approved', entityType: 'AffiliatePayout', entityId: payout.id, metadata: { amount: payout.amount } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Aprobado → Pagado: se registra la transferencia (fecha, referencia y comprobante adjunto).
router.post('/payouts/:id/pay', requireCsrf, upload.single('receipt'), async (req, res, next) => {
  try {
    const body = z.object({ reference: z.string().max(200), transferDate: z.string().max(10), note: z.string().max(500).optional() }).parse(req.body || {});
    const payout = await affiliates.payPayout(req.params.id, body, req.file || null, req.auth.userId);
    await audit(prisma, { organizationId: payout.affiliateOrgId, actorUserId: req.auth.userId, action: 'affiliate.payout_paid', entityType: 'AffiliatePayout', entityId: payout.id, metadata: { amount: payout.amount, reference: payout.reference, paidAt: payout.paidAt } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.post('/payouts/:id/reject', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ note: z.string().max(500) }).parse(req.body || {});
    const payout = await affiliates.rejectPayout(req.params.id, body, req.auth.userId);
    await audit(prisma, { organizationId: payout.affiliateOrgId, actorUserId: req.auth.userId, action: 'affiliate.payout_rejected', entityType: 'AffiliatePayout', entityId: payout.id, metadata: { amount: payout.amount, note: payout.note } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.post('/commissions/:id/void', requireCsrf, async (req, res, next) => {
  try {
    const { note } = z.object({ note: z.string().max(500).optional() }).parse(req.body || {});
    const commission = await affiliates.voidCommission(req.params.id, note);
    await audit(prisma, { organizationId: commission.affiliateOrgId, actorUserId: req.auth.userId, action: 'affiliate.commission_voided', entityType: 'AffiliateCommission', entityId: commission.id, metadata: { amount: commission.amount, note: note || null } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Devolución del pago del cliente: anula la comisión o, si ya se depositó, descuenta el monto de las próximas.
router.post('/commissions/:id/refund', requireCsrf, async (req, res, next) => {
  try {
    const { note } = z.object({ note: z.string().max(500).optional() }).parse(req.body || {});
    const result = await affiliates.refundCommission(req.params.id, { note }, req.auth.userId);
    await audit(prisma, { organizationId: result.affiliateOrgId, actorUserId: req.auth.userId, action: 'affiliate.commission_refunded', entityType: 'AffiliateCommission', entityId: req.params.id, metadata: { resultId: result.id, kind: result.kind, amount: result.amount, note: note || null } });
    res.json({ ok: true, commission: { id: result.id, kind: result.kind, status: result.status, amount: result.amount } });
  } catch (err) { next(err); }
});

router.post('/:orgId/adjustments', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ amount: z.number().int(), note: z.string().max(500) }).parse(req.body || {});
    const adjustment = await affiliates.createAdjustment(req.params.orgId, body, req.auth.userId);
    await audit(prisma, { organizationId: req.params.orgId, actorUserId: req.auth.userId, action: 'affiliate.adjustment_created', entityType: 'AffiliateCommission', entityId: adjustment.id, metadata: { amount: adjustment.amount, note: adjustment.note } });
    res.json({ ok: true, adjustment: { id: adjustment.id, amount: adjustment.amount } });
  } catch (err) { next(err); }
});

module.exports = router;
