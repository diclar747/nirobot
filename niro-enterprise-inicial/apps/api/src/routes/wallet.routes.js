// Billetera en dinero (₲): saldo, recargas con Winsap, movimientos y precios por canal (/api/org/wallet).
const express = require('express');
const { prisma } = require('../lib/prisma');
const { requireAuth, requireRole, requireCsrf, requireOrgContext } = require('../middleware/auth');
const wallet = require('../lib/wallet');

const router = express.Router();
router.use(requireAuth, requireOrgContext);

const BUYERS = requireRole('OWNER', 'ADMIN');

// Resumen de la billetera: saldo actual, montos sugeridos y límites de recarga.
router.get('/', async (req, res, next) => {
  try {
    const balance = await wallet.getBalance(req.auth.organizationId);
    res.json({ balance, suggested: wallet.SUGGESTED_GS, min: wallet.MIN_TOPUP_GS, max: wallet.MAX_TOPUP_GS });
  } catch (err) { next(err); }
});

// Precios por canal/categoría (lo que paga el cliente por mensaje).
router.get('/prices', async (_req, res, next) => {
  try {
    res.json({ prices: await wallet.listPrices() });
  } catch (err) { next(err); }
});

// Historial de movimientos (recargas y consumos).
router.get('/transactions', async (req, res, next) => {
  try {
    const take = Math.min(200, Math.max(1, Number(req.query.take) || 50));
    const rows = await wallet.listTransactions(req.auth.organizationId, { take, cursor: req.query.cursor || null });
    res.json({ transactions: rows, nextCursor: rows.length === take ? rows[rows.length - 1].id : null });
  } catch (err) { next(err); }
});

// Crear una recarga: devuelve el link de pago de Winsap (tarjeta / QR). Al pagarse, el saldo se acredita solo.
router.post('/topup', BUYERS, requireCsrf, async (req, res, next) => {
  try {
    const amount = wallet.validateAmount(req.body?.amount);
    const org = await prisma.organization.findUnique({ where: { id: req.auth.organizationId } });
    const user = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { id: true, email: true } });
    const topup = await wallet.createTopup(org, user, amount);
    res.status(201).json({ topup: sanitizeTopup(topup) });
  } catch (err) { next(err); }
});

// Confirmar manualmente recargas pendientes contra Winsap (por si el webhook no llegó).
router.post('/topup/verify', BUYERS, requireCsrf, async (req, res, next) => {
  try {
    await wallet.syncPendingTopups(req.auth.organizationId);
    res.json({ balance: await wallet.getBalance(req.auth.organizationId) });
  } catch (err) { next(err); }
});

function sanitizeTopup(t) {
  return { id: t.id, amount: t.amount, status: t.status, source: t.source, paymentUrl: t.status === 'pending' ? t.paymentUrl : null, paymentMethod: t.paymentMethod, paidAt: t.paidAt, createdAt: t.createdAt };
}

module.exports = router;
