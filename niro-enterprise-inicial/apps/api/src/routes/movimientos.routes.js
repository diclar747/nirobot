const express = require('express');
const { requirePermission } = require('../lib/permissions');
const { prisma } = require('../lib/prisma');
const { requireAuth, requireCsrf, requireOrgContext } = require('../middleware/auth');
const { HttpError } = require('../lib/errors');
const { createMovementSchema, updateMovementSchema } = require('../validation/movimientos.validation');
const { sendAttachmentFile } = require('../lib/attachments');
const finance = require('../lib/finance');

const router = express.Router();

router.use(requireAuth, requireOrgContext);
router.use(requirePermission('finanzas'));

function rangeFromQuery(q, defaultDays = 90) {
  const now = new Date();
  const from = q.from ? new Date(String(q.from)) : new Date(now.getFullYear(), now.getMonth(), 1);
  const to = q.to ? new Date(String(q.to)) : new Date(now.getTime() + 1);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new HttpError(400, 'Rango de fechas inválido');
  return { from, to };
}

// Lista con filtros: rango (occurredAt), tipo, estado, texto.
router.get('/', async (req, res, next) => {
  try {
    const { from, to } = rangeFromQuery(req.query);
    const where = { organizationId: req.auth.organizationId, occurredAt: { gte: from, lt: to } };
    if (req.query.type) where.type = String(req.query.type);
    if (req.query.status) where.status = String(req.query.status);
    if (req.query.q) {
      const q = String(req.query.q).slice(0, 80);
      where.OR = [{ description: { contains: q, mode: 'insensitive' } }, { counterparty: { contains: q, mode: 'insensitive' } }, { category: { contains: q, mode: 'insensitive' } }];
    }
    const rows = await prisma.financeMovement.findMany({ where, orderBy: { occurredAt: 'desc' }, take: 300 });
    res.json({ movements: rows.map(finance.serializeMovement) });
  } catch (err) { next(err); }
});

router.get('/balance', async (req, res, next) => {
  try {
    const { from, to } = rangeFromQuery(req.query);
    res.json({ balance: await finance.computeBalance(req.auth.organizationId, from, to), from, to });
  } catch (err) { next(err); }
});

router.get('/reporte', async (req, res, next) => {
  try {
    const { from, to } = rangeFromQuery(req.query);
    const [balance, byCategory] = await Promise.all([
      finance.computeBalance(req.auth.organizationId, from, to),
      finance.expensesByCategory(req.auth.organizationId, from, to)
    ]);
    res.json({ balance, byCategory, from, to });
  } catch (err) { next(err); }
});

router.post('/', requireCsrf, async (req, res, next) => {
  try {
    const data = createMovementSchema.parse(req.body);
    const targetPhone = await require('../lib/whatsapp').getReminderPhone(req.auth.organizationId).catch(() => null);
    const movement = await finance.createMovement(req.auth.organizationId, data, { source: 'web', createdByUserId: req.auth.userId, targetPhone });
    res.status(201).json({ movement });
  } catch (err) { next(err); }
});

router.patch('/:id', requireCsrf, async (req, res, next) => {
  try {
    const data = updateMovementSchema.parse(req.body);
    const existing = await prisma.financeMovement.findFirst({ where: { id: req.params.id, organizationId: req.auth.organizationId } });
    if (!existing) throw new HttpError(404, 'Movimiento no encontrado');
    const patch = {};
    for (const key of ['type', 'currency', 'status']) if (data[key] !== undefined) patch[key] = data[key];
    for (const key of ['description', 'counterparty', 'category', 'reference', 'bank']) if (data[key] !== undefined) patch[key] = data[key] || null;
    if (data.amount !== undefined) patch.amount = BigInt(Math.round(data.amount));
    if (data.installments !== undefined) patch.installments = data.installments || null;
    if (data.occurredAt !== undefined) patch.occurredAt = new Date(data.occurredAt);
    if (data.dueAt !== undefined) patch.dueAt = data.dueAt ? new Date(data.dueAt) : null;
    const updated = await prisma.financeMovement.update({ where: { id: existing.id }, data: patch });
    // Si cambió el vencimiento, el estado o el tipo, regenerar los avisos pendientes.
    if (data.dueAt !== undefined || data.status !== undefined || data.type !== undefined) {
      const targetPhone = await require('../lib/whatsapp').getReminderPhone(req.auth.organizationId).catch(() => null);
      await finance.syncReminders(prisma, updated, targetPhone).catch((err) => console.error('[movimientos] syncReminders falló', err.message || err));
    }
    res.json({ movement: finance.serializeMovement(updated) });
  } catch (err) { next(err); }
});

// Sirve la imagen del comprobante vinculado (mismo origen → viaja la cookie de sesión).
router.get('/:id/receipt', async (req, res, next) => {
  try {
    const m = await prisma.financeMovement.findFirst({ where: { id: req.params.id, organizationId: req.auth.organizationId }, select: { receiptAttachmentId: true } });
    if (!m || !m.receiptAttachmentId) throw new HttpError(404, 'Sin comprobante');
    const att = await prisma.attachment.findFirst({ where: { id: m.receiptAttachmentId, organizationId: req.auth.organizationId } });
    if (!att) throw new HttpError(404, 'Comprobante no encontrado');
    return sendAttachmentFile(res, att);
  } catch (err) { next(err); }
});

router.delete('/:id', requireCsrf, async (req, res, next) => {
  try {
    const existing = await prisma.financeMovement.findFirst({ where: { id: req.params.id, organizationId: req.auth.organizationId } });
    if (!existing) throw new HttpError(404, 'Movimiento no encontrado');
    await prisma.financeMovement.delete({ where: { id: existing.id } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

module.exports = router;
