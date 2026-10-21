const crypto = require('crypto');
const { prisma } = require('./prisma');
const { HttpError } = require('./errors');

const TRIAL_HOURS = 24;
const PLAN_DAYS = 30;
const PLAN_PRICE_GS = Number(process.env.PLAN_PRICE_GS) || 49000;
const PLAN_NAME = 'Plan Niro Mensual';
// Durante la prueba de 24 h se puede probar el trabajo en equipo: propietario + 2 agentes.
const TRIAL_MAX_AGENTS = 2;
const HOUR = 3600 * 1000;

function trialEndOf(org) {
  return org.trialEndsAt ? new Date(org.trialEndsAt) : new Date(new Date(org.createdAt).getTime() + TRIAL_HOURS * HOUR);
}

// Estado de acceso de una organización: trial | active | expired | exempt
function accessFor(org, now = new Date()) {
  const trialEndsAt = trialEndOf(org);
  const paidUntil = org.paidUntil ? new Date(org.paidUntil) : null;
  let state = 'expired';
  if (org.billingExempt) state = 'exempt';
  else if (paidUntil && paidUntil > now) state = 'active';
  else if (trialEndsAt > now) state = 'trial';
  const endsAt = state === 'active' ? paidUntil : state === 'trial' ? trialEndsAt : null;
  return {
    state,
    blocked: state === 'expired',
    trialEndsAt,
    paidUntil,
    endsAt,
    msLeft: endsAt ? Math.max(0, endsAt.getTime() - now.getTime()) : 0,
    priceGs: PLAN_PRICE_GS,
    planName: PLAN_NAME,
    planDays: PLAN_DAYS
  };
}

// ---------- Agentes permitidos según plan ----------
// maxAgents = agentes ADEMÁS del propietario → puestos = maxAgents + 1 (los propietarios extra también ocupan puesto).
async function seatInfo(organizationId) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, include: { plan: true } });
  if (!org) return null;
  const access = accessFor(org);
  const activeUsers = await prisma.user.count({ where: { organizationId, active: true } });
  let seats;
  let planName = null;
  if (access.state === 'active' && org.plan) { seats = org.plan.maxAgents + 1; planName = org.plan.name; }
  else if (access.state === 'trial') { seats = TRIAL_MAX_AGENTS + 1; planName = 'Prueba gratuita'; }
  else { seats = org.maxUsers; planName = org.plan?.name || null; } // sin cargo / plan otorgado a mano: tope manual del superadmin
  return { state: access.state, planId: org.plan?.id || null, planName, seats, maxAgents: Math.max(0, seats - 1), agentsUsed: Math.max(0, activeUsers - 1), activeUsers, full: activeUsers >= seats };
}

async function assertCanAddUser(organizationId) {
  const info = await seatInfo(organizationId);
  if (info && info.full) {
    const who = info.maxAgents === 1 ? '1 agente' : `${info.maxAgents} agentes`;
    throw new HttpError(409, `${info.planName ? `Tu plan ${info.planName}` : 'Tu plan'} permite ${who} además del propietario y ya los usaste. Mejorá tu plan en «Mi plan» para sumar más.`);
  }
  return info;
}

// ---------- Líneas de WhatsApp permitidas según plan (multicanal) ----------
// Durante la prueba y sin plan al día, el tope es 1 línea (el comportamiento histórico de una sola línea).
const TRIAL_MAX_LINES = 1;
function planMaxLines(plan) {
  const value = Number(plan?.maxLines);
  return Number.isInteger(value) && value > 0 ? value : 1;
}

async function lineLimitInfo(organizationId) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, include: { plan: true } });
  if (!org) return null;
  const access = accessFor(org);
  const linesUsed = await prisma.whatsappLine.count({ where: { organizationId } });
  let maxLines;
  let planName = null;
  if (access.state === 'active' && org.plan) { maxLines = planMaxLines(org.plan); planName = org.plan.name; }
  else if (access.state === 'trial') { maxLines = TRIAL_MAX_LINES; planName = 'Prueba gratuita'; }
  else { maxLines = planMaxLines(org.plan); planName = org.plan?.name || null; } // sin cargo / plan otorgado a mano: lo que diga el plan (o 1)
  return { state: access.state, planId: org.plan?.id || null, planName, maxLines, linesUsed, full: linesUsed >= maxLines };
}

// Lanza 409 si la organización ya llegó al tope de líneas de su plan. La línea por defecto cuenta como una.
async function assertCanAddLine(organizationId) {
  const info = await lineLimitInfo(organizationId);
  if (info && info.full) {
    const howMany = info.maxLines === 1 ? '1 línea de WhatsApp' : `${info.maxLines} líneas de WhatsApp`;
    throw new HttpError(409, `${info.planName ? `Tu plan ${info.planName}` : 'Tu plan'} permite ${howMany} y ya la${info.maxLines === 1 ? '' : 's'} usaste. Mejorá tu plan en «Mi plan» para conectar más números.`);
  }
  return info;
}

// ---------- Winsap ----------
function winsapBase() { return (process.env.WINSAP_BASE_URL || 'https://winsap.com.py').replace(/\/$/, ''); }
function winsapConfigured() { return Boolean(process.env.WINSAP_API_KEY); }

async function winsap(method, path, body) {
  if (!winsapConfigured()) throw new HttpError(503, 'El cobro en línea todavía no está configurado');
  let res;
  try {
    res = await fetch(`${winsapBase()}${path}`, {
      method,
      headers: { 'X-API-Key': process.env.WINSAP_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20000)
    });
  } catch (err) {
    throw new HttpError(502, 'No se pudo conectar con la pasarela de pago. Intentá de nuevo en unos minutos');
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || json.success === false) {
    console.error('[billing] winsap error', method, path, res.status, JSON.stringify(json || {}).slice(0, 300));
    throw new HttpError(502, (json && (json.error || json.message)) || 'La pasarela de pago rechazó la solicitud');
  }
  return json;
}

function publicOrigin() {
  return (process.env.PUBLIC_APP_URL || String(process.env.WEB_ORIGIN || '').split(',')[0] || '').trim().replace(/\/$/, '');
}

function webhookSecret() {
  return process.env.WINSAP_WEBHOOK_SECRET || crypto.createHash('sha256').update(`niro-winsap:${process.env.JWT_SECRET || ''}`).digest('hex').slice(0, 40);
}

function verifySignature(rawBody, header) {
  if (!header || !rawBody) return false;
  const expected = `sha256=${crypto.createHmac('sha256', webhookSecret()).update(rawBody).digest('hex')}`;
  const a = Buffer.from(String(header));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function createCheckout(organization, userEmail, plan) {
  if (!plan || !plan.active) throw new HttpError(400, 'Elegí un plan disponible');
  // Reutiliza un link pendiente reciente para no llenar de links si el cliente reintenta.
  const recent = await prisma.billingPayment.findFirst({
    where: { organizationId: organization.id, status: 'pending', planId: plan.id, amount: plan.priceGs, paymentUrl: { not: null }, createdAt: { gt: new Date(Date.now() - 6 * HOUR) } },
    orderBy: { createdAt: 'desc' }
  });
  if (recent) return recent;

  const payment = await prisma.billingPayment.create({ data: { organizationId: organization.id, amount: plan.priceGs, periodDays: PLAN_DAYS, planId: plan.id, planName: plan.name } });
  const origin = publicOrigin();
  try {
    const link = await winsap('POST', '/api/v1/payment-links', {
      name: `Niro · Plan ${plan.name}`,
      description: `Suscripción mensual Niro (${plan.maxAgents} agente${plan.maxAgents === 1 ? '' : 's'} + propietario) · ${organization.name}`,
      price: plan.priceGs,
      currency: 'PYG',
      product_type: 'digital',
      success_url: `${origin}/billing?paid=1`,
      cancel_url: `${origin}/billing?cancelled=1`,
      webhook_url: `${origin}/api/billing/webhook/winsap`,
      webhook_secret: webhookSecret(),
      reference: payment.id,
      metadata: { paymentId: payment.id, organizationId: organization.id, plan: plan.name, email: userEmail || null }
    });
    const data = link.data || {};
    return prisma.billingPayment.update({
      where: { id: payment.id },
      data: { winsapLinkId: data.id != null ? String(data.id) : null, winsapLinkToken: data.token || null, paymentUrl: data.payment_url || null, raw: link }
    });
  } catch (err) {
    await prisma.billingPayment.update({ where: { id: payment.id }, data: { status: 'failed' } }).catch(() => {});
    throw err;
  }
}

// ¿La organización está bloqueada por plan vencido? (cache corto: se consulta en cada mensaje entrante)
const blockedCache = new Map();
async function isBlocked(organizationId) {
  const cached = blockedCache.get(organizationId);
  if (cached && Date.now() - cached.at < 30000) return cached.blocked;
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { createdAt: true, trialEndsAt: true, paidUntil: true, billingExempt: true } });
  const blocked = org ? accessFor(org).blocked : false;
  blockedCache.set(organizationId, { at: Date.now(), blocked });
  return blocked;
}
function clearBlockedCache(organizationId) {
  if (organizationId) blockedCache.delete(organizationId); else blockedCache.clear();
  require('./authCache').clearAll();
}

async function activatePayment(payment, extra = {}) {
  if (payment.status === 'paid') return payment;
  const org = await prisma.organization.findUnique({ where: { id: payment.organizationId } });
  if (!org) return payment;
  // Dos avisos del mismo pago (webhook + "Ya pagué", o un webhook repetido) pueden llegar a la vez: solo el
  // primero que logra pasar el pago a "paid" suma los días; el resto no hace nada (ni días ni comisión extra).
  const result = await prisma.$transaction(async (tx) => {
    const claimed = await tx.billingPayment.updateMany({ where: { id: payment.id, status: { not: 'paid' } }, data: { status: 'paid', paidAt: new Date(), ...extra } });
    if (claimed.count === 0) return null;
    const fresh = await tx.organization.findUnique({ where: { id: org.id } });
    const base = fresh.paidUntil && new Date(fresh.paidUntil) > new Date() ? new Date(fresh.paidUntil) : new Date();
    const until = new Date(base.getTime() + payment.periodDays * 24 * HOUR);
    // El plan pagado habilita sus módulos (nunca apaga uno que el cliente ya tenía).
    const plan = payment.planId ? await tx.plan.findUnique({ where: { id: payment.planId }, select: { modules: true } }) : null;
    const modules = plan ? { ...(plan.modules !== 'social' ? { whatsappEnabled: true } : {}), ...(plan.modules !== 'whatsapp' ? { facebookEnabled: true } : {}) } : {};
    await tx.organization.update({ where: { id: org.id }, data: { paidUntil: until, ...(payment.planId ? { planId: payment.planId } : {}), ...modules } });
    return { updated: await tx.billingPayment.findUnique({ where: { id: payment.id } }), paidUntil: until };
  });
  if (!result) return prisma.billingPayment.findUnique({ where: { id: payment.id } });
  const { updated, paidUntil } = result;
  clearBlockedCache(org.id);
  require('./orgServices').clearServicesCache(org.id);
  // Comisión para el socio que trajo a este cliente (si tiene). Un fallo acá nunca debe frenar la activación del plan.
  try {
    await require('./affiliates').onPaymentPaid(updated);
  } catch (err) {
    console.error('[affiliates] no se pudo registrar la comisión', err.message);
  }
  try {
    require('./realtime').emitToOrg(org.id, 'billing:updated', { state: 'active', paidUntil });
  } catch { /* sin socket no pasa nada */ }
  return updated;
}

function pickReference(body) {
  const d = (body && typeof body.data === 'object' && body.data) || body || {};
  const meta = d.metadata || body?.metadata || {};
  return {
    reference: d.reference || meta.paymentId || meta.reference || body?.reference || null,
    paymentId: d.payment_id ?? d.transaction_id ?? (body?.data ? d.id : null),
    linkId: d.payment_link_id ?? d.link_id ?? null,
    token: d.token || d.link_token || null,
    status: d.status || null,
    method: d.payment_method || null
  };
}

async function findPending(ref) {
  if (ref.reference) {
    const byRef = await prisma.billingPayment.findUnique({ where: { id: String(ref.reference) } }).catch(() => null);
    if (byRef) return byRef;
  }
  if (ref.linkId != null) {
    const byLink = await prisma.billingPayment.findFirst({ where: { winsapLinkId: String(ref.linkId) } });
    if (byLink) return byLink;
  }
  if (ref.token) return prisma.billingPayment.findFirst({ where: { winsapLinkToken: String(ref.token) } });
  return null;
}

// Consulta a Winsap los pagos acreditados y activa los pendientes de la organización.
async function syncPendingPayments(organizationId) {
  const pending = await prisma.billingPayment.findMany({ where: { organizationId, status: 'pending', winsapLinkId: { not: null } } });
  if (pending.length === 0) return 0;
  const list = await winsap('GET', '/api/v1/payments?status=paid&limit=100');
  const rows = Array.isArray(list.data) ? list.data : [];
  let activated = 0;
  for (const payment of pending) {
    const hit = rows.find((row) => {
      const meta = row.metadata || {};
      return row.reference === payment.id || meta.paymentId === payment.id
        || (row.payment_link_id != null && String(row.payment_link_id) === payment.winsapLinkId)
        || (row.link_id != null && String(row.link_id) === payment.winsapLinkId)
        || (row.token && row.token === payment.winsapLinkToken);
    });
    if (hit) {
      await activatePayment(payment, { winsapPaymentId: hit.id != null ? String(hit.id) : null, paymentMethod: hit.payment_method || null, raw: hit });
      activated += 1;
    }
  }
  return activated;
}

module.exports = { seatInfo, assertCanAddUser, lineLimitInfo, assertCanAddLine, TRIAL_MAX_LINES, planMaxLines, TRIAL_MAX_AGENTS, isBlocked, clearBlockedCache, webhookSecret, accessFor, PLAN_PRICE_GS, PLAN_DAYS, PLAN_NAME, TRIAL_HOURS, winsap, winsapConfigured, createCheckout, activatePayment, verifySignature, pickReference, findPending, syncPendingPayments, trialEndOf, HOUR };
