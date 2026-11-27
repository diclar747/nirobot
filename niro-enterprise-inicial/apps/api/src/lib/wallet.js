// Billetera en DINERO (guaraníes): saldo único por empresa que sirve para WhatsApp oficial (Meta), SMS y más.
// Todo movimiento pasa por changeBalance y deja un WalletTransaction. El saldo nunca queda negativo (bloqueo a 0).
// Las recargas usan Winsap (mismo procesador que planes y SMS); al pagarse, el webhook acredita el saldo solo.
const { prisma } = require('./prisma');
const { HttpError } = require('./errors');
const { emitToOrg } = require('./realtime');

const HOUR = 3600 * 1000;
const MIN_TOPUP_GS = Math.max(1000, Number(process.env.WALLET_MIN_TOPUP_GS) || 10000);
const MAX_TOPUP_GS = Math.min(50000000, Number(process.env.WALLET_MAX_TOPUP_GS) || 10000000);
const SUGGESTED_GS = [50000, 100000, 250000, 500000, 1000000];

// Precios por defecto (₲) si el superadmin todavía no cargó MessagingPrice. Se pueden cambiar en la base.
const DEFAULT_PRICES = {
  'WHATSAPP:marketing': 1080,
  'WHATSAPP:utility': 450,
  'WHATSAPP:authentication': 450,
  'WHATSAPP:service': 0,
  'SMS:sms': 130,
};

function coded(status, message, code, extra = {}) {
  return Object.assign(new HttpError(status, message), { code, ...(Object.keys(extra).length ? { data: extra } : {}) });
}

// ---------------------------------------------------------------- saldo
// Toda variación del saldo pasa por acá y deja un movimiento. Una resta nunca deja el saldo en negativo.
async function changeBalance(organizationId, delta, { type, channel = null, category = null, quantity = 1, note = null, reference = null, userId = null }) {
  if (!Number.isInteger(delta) || delta === 0) throw new HttpError(400, 'El monto no es válido');
  return prisma.$transaction(async (tx) => {
    if (delta < 0) {
      const res = await tx.organization.updateMany({ where: { id: organizationId, walletBalance: { gte: -delta } }, data: { walletBalance: { decrement: -delta } } });
      if (res.count === 0) throw coded(402, 'No tenés saldo suficiente en la billetera', 'WALLET_INSUFFICIENT_BALANCE');
    } else {
      await tx.organization.update({ where: { id: organizationId }, data: { walletBalance: { increment: delta } } });
    }
    const org = await tx.organization.findUnique({ where: { id: organizationId }, select: { walletBalance: true } });
    await tx.walletTransaction.create({ data: { organizationId, type, channel, category, quantity, amount: delta, balanceAfter: org.walletBalance, note, reference, createdByUserId: userId } });
    return org.walletBalance;
  });
}

async function getBalance(organizationId) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { walletBalance: true } });
  return org ? org.walletBalance : 0;
}

async function listTransactions(organizationId, { take = 50, cursor = null } = {}) {
  return prisma.walletTransaction.findMany({
    where: { organizationId },
    orderBy: { createdAt: 'desc' },
    take: Math.min(200, Math.max(1, take)),
    ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
  });
}

// ---------------------------------------------------------------- precios
// Precio en ₲ que se le cobra al cliente por un mensaje de un canal/categoría. Cae al default si no hay fila.
async function priceFor(channel, category) {
  const row = await prisma.messagingPrice.findUnique({ where: { channel_category: { channel, category } } }).catch(() => null);
  if (row && row.active) return row.price;
  const def = DEFAULT_PRICES[`${channel}:${category}`];
  return Number.isInteger(def) ? def : 0;
}

async function listPrices() {
  const rows = await prisma.messagingPrice.findMany({ orderBy: [{ channel: 'asc' }, { category: 'asc' }] }).catch(() => []);
  if (rows.length) return rows;
  // Si todavía no hay precios cargados, devuelve los defaults como referencia (no persistidos).
  return Object.entries(DEFAULT_PRICES).map(([key, price]) => {
    const [channel, category] = key.split(':');
    return { channel, category, price, cost: null, active: true, note: 'default' };
  });
}

// ---------------------------------------------------------------- cobro por envío
// Descuenta (precio × cantidad) de la billetera por un envío. Bloquea si no alcanza el saldo.
async function charge(organizationId, { channel, category, quantity = 1, unitPrice = null, reference = null, note = null }) {
  const price = Number.isInteger(unitPrice) ? unitPrice : await priceFor(channel, category);
  const total = price * Math.max(1, quantity);
  if (total <= 0) return { balance: await getBalance(organizationId), charged: 0, unitPrice: price };
  const balance = await changeBalance(organizationId, -total, { type: 'DEBIT', channel, category, quantity, reference, note });
  emitToOrg(organizationId, 'wallet:balance', { balance });
  return { balance, charged: total, unitPrice: price };
}

// Devuelve un cobro al cliente (ej. un mensaje que falló y no se envió). Idempotencia la maneja quien llama.
async function refund(organizationId, amount, { channel = null, category = null, reference = null, note = null } = {}) {
  if (!Number.isInteger(amount) || amount <= 0) return getBalance(organizationId);
  const balance = await changeBalance(organizationId, amount, { type: 'REFUND', channel, category, reference, note });
  emitToOrg(organizationId, 'wallet:balance', { balance });
  return balance;
}

// ---------------------------------------------------------------- recargas (Winsap)
function publicOrigin() {
  return (process.env.PUBLIC_APP_URL || String(process.env.WEB_ORIGIN || '').split(',')[0] || '').trim().replace(/\/$/, '');
}

function validateAmount(value) {
  const amount = Math.round(Number(value));
  if (!Number.isInteger(amount) || amount < MIN_TOPUP_GS || amount > MAX_TOPUP_GS) {
    throw new HttpError(400, `Elegí un monto entre ${MIN_TOPUP_GS.toLocaleString('es')} y ${MAX_TOPUP_GS.toLocaleString('es')} Gs.`);
  }
  return amount;
}

// Link de pago de Winsap (tarjeta o QR) por el monto en ₲. Al pagarse, el webhook acredita la billetera solo.
async function createTopup(organization, user, amountInput) {
  const billing = require('./billing');
  const amount = validateAmount(amountInput);
  const recent = await prisma.walletTopup.findFirst({
    where: { organizationId: organization.id, source: 'CARD', status: 'pending', amount, paymentUrl: { not: null }, createdAt: { gt: new Date(Date.now() - 6 * HOUR) } },
    orderBy: { createdAt: 'desc' }
  });
  if (recent) return recent;
  const topup = await prisma.walletTopup.create({ data: { organizationId: organization.id, amount, source: 'CARD', createdByUserId: user?.id || null } });
  const origin = publicOrigin();
  try {
    const link = await billing.winsap('POST', '/api/v1/payment-links', {
      name: `Niro · Recarga ${amount.toLocaleString('es')} Gs.`,
      description: `Recarga de billetera · ${organization.name}`,
      price: amount,
      currency: 'PYG',
      product_type: 'digital',
      success_url: `${origin}/billetera?paid=1`,
      cancel_url: `${origin}/billetera?cancelled=1`,
      webhook_url: `${origin}/api/billing/webhook/winsap-wallet`,
      webhook_secret: billing.webhookSecret(),
      reference: `wallet:${topup.id}`,
      metadata: { walletTopupId: topup.id, organizationId: organization.id, amount, email: user?.email || null }
    });
    const data = link.data || {};
    return prisma.walletTopup.update({ where: { id: topup.id }, data: { winsapLinkId: data.id != null ? String(data.id) : null, winsapLinkToken: data.token || null, paymentUrl: data.payment_url || null, raw: link } });
  } catch (err) {
    await prisma.walletTopup.update({ where: { id: topup.id }, data: { status: 'failed' } }).catch(() => {});
    throw err;
  }
}

// Acredita una recarga pagada. Idempotente: si el webhook llega dos veces, suma una sola vez.
async function activateTopup(topup, extra = {}) {
  const result = await prisma.$transaction(async tx => {
    const claimed = await tx.walletTopup.updateMany({ where: { id: topup.id, status: { not: 'paid' } }, data: { ...extra, status: 'paid', paidAt: new Date() } });
    if (claimed.count === 0) return { topup: await tx.walletTopup.findUnique({ where: { id: topup.id } }), balance: null };
    const stored = await tx.walletTopup.findUnique({ where: { id: topup.id } });
    const org = await tx.organization.update({ where: { id: stored.organizationId }, data: { walletBalance: { increment: stored.amount } }, select: { walletBalance: true } });
    await tx.walletTransaction.create({ data: { organizationId: stored.organizationId, type: 'TOPUP', amount: stored.amount, balanceAfter: org.walletBalance, note: `Recarga de ${stored.amount.toLocaleString('es')} Gs.`, reference: stored.id } });
    return { topup: stored, balance: org.walletBalance };
  });
  if (result.balance !== null) emitToOrg(result.topup.organizationId, 'wallet:balance', { balance: result.balance, topupId: topup.id });
  return result.topup;
}

function pickTopupRef(ref) {
  const raw = ref.reference ? String(ref.reference) : '';
  return raw.startsWith('wallet:') ? raw.slice(7) : null;
}

async function findTopup(ref) {
  const id = pickTopupRef(ref);
  if (id) { const byRef = await prisma.walletTopup.findUnique({ where: { id } }).catch(() => null); if (byRef) return byRef; }
  if (ref.linkId != null) { const byLink = await prisma.walletTopup.findFirst({ where: { winsapLinkId: String(ref.linkId) } }); if (byLink) return byLink; }
  if (ref.token) return prisma.walletTopup.findFirst({ where: { winsapLinkToken: String(ref.token) } });
  return null;
}

// Confirma contra la API de Winsap las recargas pendientes (cuando el webhook llega sin firma válida).
async function syncPendingTopups(organizationId) {
  const billing = require('./billing');
  const pending = await prisma.walletTopup.findMany({ where: { organizationId, source: 'CARD', status: 'pending', winsapLinkId: { not: null } } });
  for (const topup of pending) {
    try {
      const res = await billing.winsap('GET', `/api/v1/payment-links/${topup.winsapLinkId}`);
      const paid = ['paid', 'completed', 'approved'].includes(String(res?.data?.status || res?.status || '').toLowerCase());
      if (paid) await activateTopup(topup, { raw: res });
    } catch { /* se reintenta en la próxima */ }
  }
}

// WhatsApp oficial: el mensaje se reclama, se cobra y se asienta en el libro mayor en la MISMA transacción.
// Si el envío se reintenta, el reclamo (QUEUED -> PROCESSING) ya no entra y no se cobra dos veces.
async function chargeOfficialMessage(campaign, job) {
  const price = campaign.unitPrice;
  const result = await prisma.$transaction(async tx => {
    const claim = await tx.waOfficialMessage.updateMany({ where: { id: job.id, organizationId: campaign.organizationId, status: 'QUEUED' }, data: { status: 'PROCESSING', costCharged: price } });
    if (!claim.count) return null;
    const org = await tx.organization.updateMany({ where: { id: campaign.organizationId, walletBalance: { gte: price } }, data: { walletBalance: { decrement: price } } });
    if (!org.count) throw coded(402, 'No tenés saldo suficiente en la billetera', 'WALLET_INSUFFICIENT_BALANCE');
    const { walletBalance } = await tx.organization.findUnique({ where: { id: campaign.organizationId }, select: { walletBalance: true } });
    if (price > 0) await tx.walletTransaction.create({ data: { organizationId: campaign.organizationId, type: 'DEBIT', channel: 'WHATSAPP', category: campaign.category, amount: -price, balanceAfter: walletBalance, reference: job.id, note: `Campaña ${campaign.name}` } });
    await tx.waOfficialCampaign.update({ where: { id: campaign.id }, data: { costCharged: { increment: price } } });
    return { charged: price, balance: walletBalance };
  });
  if (result) emitToOrg(campaign.organizationId, 'wallet:balance', { balance: result.balance });
  return result;
}
async function failOfficialMessage(messageId, errorMessage) {
  const result = await prisma.$transaction(async tx => {
    const job = await tx.waOfficialMessage.findUnique({ where: { id: messageId } });
    if (!job || ['FAILED', 'DELIVERED', 'READ'].includes(job.status)) return null;
    const claim = await tx.waOfficialMessage.updateMany({ where: { id: job.id, status: job.status }, data: { status: 'FAILED', costCharged: 0, errorMessage: String(errorMessage).slice(0, 300) } });
    if (!claim.count) return null;
    const org = await tx.organization.update({ where: { id: job.organizationId }, data: { walletBalance: { increment: job.costCharged } }, select: { walletBalance: true } });
    if (job.costCharged > 0) await tx.walletTransaction.create({ data: { organizationId: job.organizationId, type: 'REFUND', channel: 'WHATSAPP', category: job.category, amount: job.costCharged, balanceAfter: org.walletBalance, reference: job.id, note: 'Devolución: envío rechazado por Meta' } });
    if (job.campaignId) await tx.waOfficialCampaign.update({ where: { id: job.campaignId }, data: { failedCount: { increment: 1 }, costCharged: { decrement: job.costCharged }, ...(job.status === 'SENT' ? { sentCount: { decrement: 1 } } : {}) } });
    return { organizationId: job.organizationId, balance: org.walletBalance };
  });
  if (result) emitToOrg(result.organizationId, 'wallet:balance', { balance: result.balance });
}

// Devuelve el cobro y deja el mensaje otra vez en cola (el error fue del número de la empresa, no del destinatario).
async function requeueOfficialMessage(messageId) {
  const result = await prisma.$transaction(async tx => {
    const job = await tx.waOfficialMessage.findUnique({ where: { id: messageId } });
    if (!job || job.status !== 'PROCESSING') return null;
    const claim = await tx.waOfficialMessage.updateMany({ where: { id: job.id, status: 'PROCESSING' }, data: { status: 'QUEUED', costCharged: 0, errorMessage: null } });
    if (!claim.count) return null;
    const org = await tx.organization.update({ where: { id: job.organizationId }, data: { walletBalance: { increment: job.costCharged } }, select: { walletBalance: true } });
    if (job.costCharged > 0) await tx.walletTransaction.create({ data: { organizationId: job.organizationId, type: 'REFUND', channel: 'WHATSAPP', category: job.category, amount: job.costCharged, balanceAfter: org.walletBalance, reference: job.id, note: 'Devolución: el número todavía no estaba activado' } });
    if (job.campaignId && job.costCharged > 0) await tx.waOfficialCampaign.update({ where: { id: job.campaignId }, data: { costCharged: { decrement: job.costCharged } } });
    return { organizationId: job.organizationId, balance: org.walletBalance };
  });
  if (result) emitToOrg(result.organizationId, 'wallet:balance', { balance: result.balance });
}

module.exports = {
  MIN_TOPUP_GS, MAX_TOPUP_GS, SUGGESTED_GS, DEFAULT_PRICES,
  changeBalance, getBalance, listTransactions,
  priceFor, listPrices, charge, refund,
  createTopup, activateTopup, findTopup, syncPendingTopups, validateAmount,
  chargeOfficialMessage, failOfficialMessage, requeueOfficialMessage,
};
