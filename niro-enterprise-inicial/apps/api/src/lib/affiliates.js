// Programa de socios (revendedores). El socio promociona su enlace (/r/CODIGO): quien entra por ese enlace
// y se registra queda ligado a él (primer contacto, no cambia). Cada pago de plan de ese cliente genera una comisión
// del % general (editable desde el panel superadmin, ver defaultRate más abajo) o el % propio del socio, PERO
// solo si el socio está aprobado y verificado (solicitud aprobada, ver partnerApplications.js) Y tiene su membresía
// (su propio plan) al día cuando se confirma el pago: si estaba vencida, la comisión queda registrada como "perdida"
// y no se recupera al renovar. Las ganancias se retiran con una solicitud: pendiente → aprobada → pagada (con comprobante).
const crypto = require('crypto');
const { prisma } = require('./prisma');
const { HttpError } = require('./errors');
const billing = require('./billing');
const storage = require('./storage');
const { extensionFor, normalizeMimeType, safeDownloadName } = require('./attachments');

const LEGACY_RATE_KEY = 'affiliateDefaultRate';
const SETTINGS_KEY = 'partnerProgram';
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const clampRate = (value) => Math.min(90, Math.max(1, Math.round(value)));
const fmtGs = (n) => `${new Intl.NumberFormat('es-PY').format(n)} Gs`;

// Reglas del programa (las define el superadmin desde el panel, sin redeploy). Se guardan en PlatformSetting
// "partnerProgram"; lo que falte usa estos valores:
//  rate         % sobre el monto efectivamente cobrado del plan (base de cálculo)
//  holdDays     días de garantía: la comisión nace "pendiente" y recién después queda "aprobada" (retirable).
//               Una devolución dentro de ese plazo la anula sin afectar lo ya depositado.
//  renewals     true = cada renovación del cliente también comisiona; false = solo el primer pago
//  minPayoutGs  mínimo para pedir un retiro
function defaults() {
  return {
    rate: clampRate(Number(process.env.AFFILIATE_RATE) || 30),
    holdDays: 7,
    renewals: true,
    minPayoutGs: Math.max(0, Number(process.env.AFFILIATE_MIN_PAYOUT_GS) || 50000)
  };
}
function sanitizeSettings(value) {
  const base = defaults();
  const v = value && typeof value === 'object' ? value : {};
  return {
    rate: Number.isFinite(Number(v.rate)) ? clampRate(Number(v.rate)) : base.rate,
    holdDays: Number.isFinite(Number(v.holdDays)) ? Math.min(90, Math.max(0, Math.round(Number(v.holdDays)))) : base.holdDays,
    renewals: typeof v.renewals === 'boolean' ? v.renewals : base.renewals,
    minPayoutGs: Number.isFinite(Number(v.minPayoutGs)) ? Math.min(100000000, Math.max(0, Math.round(Number(v.minPayoutGs)))) : base.minPayoutGs
  };
}

// Se consulta en cada pago acreditado: copia corta en memoria (30 s).
let settingsCache = { at: 0, value: null };
async function settings() {
  if (settingsCache.value && Date.now() - settingsCache.at < 30000) return settingsCache.value;
  const [row, legacy] = await Promise.all([
    prisma.platformSetting.findUnique({ where: { key: SETTINGS_KEY } }),
    prisma.platformSetting.findUnique({ where: { key: LEGACY_RATE_KEY } })
  ]);
  const stored = row && row.value && typeof row.value === 'object' ? { ...row.value } : {};
  // % general guardado antes de que existieran las demás reglas.
  if (stored.rate === undefined && legacy && Number.isFinite(Number(legacy.value))) stored.rate = Number(legacy.value);
  const value = sanitizeSettings(stored);
  settingsCache = { at: Date.now(), value };
  return value;
}
async function updateSettings(patch) {
  const next = sanitizeSettings({ ...(await settings()), ...patch });
  await prisma.platformSetting.upsert({ where: { key: SETTINGS_KEY }, create: { key: SETTINGS_KEY, value: next }, update: { value: next } });
  settingsCache = { at: Date.now(), value: next };
  return next;
}
async function defaultRate() { return (await settings()).rate; }
async function setDefaultRate(rate) { return (await updateSettings({ rate })).rate; }
// Solo para pruebas: la caché en memoria (30 s) sobreviviría a un reset de la base entre pruebas.
function clearDefaultRateCache() { settingsCache = { at: 0, value: null }; }

// Las condiciones que se le muestran al socio (y que aceptó al pedir el acceso).
async function policy() {
  const s = await settings();
  return {
    rate: s.rate,
    minPayoutGs: s.minPayoutGs,
    holdDays: s.holdDays,
    renewals: s.renewals,
    rules: [
      `Ganás el ${s.rate} % de ${s.renewals ? 'cada pago de plan (el primero y cada renovación)' : 'el primer pago de plan'} de los clientes que se registran con tu enlace. La base es el monto efectivamente cobrado del plan; las recargas de SMS no comisionan.`,
      'Para generar comisiones tenés que estar aprobado y verificado como socio y mantener tu membresía de Niro activa: si tu membresía está inactiva cuando se confirma el pago de tu referido, esa comisión se pierde (queda registrada como "perdida" y no se recupera al renovar). Las comisiones que ya ganaste no se borran por un vencimiento posterior.',
      'El cliente queda ligado a tu enlace desde su primer ingreso por ese enlace; no cambia de socio. Los clientes que ya usaban Niro antes no se pueden atribuir.',
      `Las comisiones nacen cuando el pago se acredita. ${s.holdDays > 0 ? `Quedan "pendientes" ${s.holdDays} día(s) de garantía y después pasan a "aprobadas" (retirables).` : 'Quedan aprobadas en el momento.'} Los pagos no acreditados, cancelados, las pruebas y los planes otorgados sin cobro no generan comisión.`,
      'Si un pago se devuelve, su comisión se anula; si ya estaba depositada, se descuenta de tus próximas ganancias.',
      `Podés retirar tus ganancias aprobadas desde ${fmtGs(s.minPayoutGs)}, a la cuenta que cargues en «Cobrar mis ganancias». El retiro pasa por Pendiente → Aprobado → Pagado: mientras tanto el importe queda reservado, y si se rechaza vuelve a tu saldo disponible. Cuando se paga queda el comprobante de la transferencia en tu historial.`,
      'No se permite el auto-referido (registrar tus propias cuentas con tu enlace) ni el spam. Niro puede anular comisiones o suspender el programa ante abusos.'
    ]
  };
}

function newCode(length = 8) {
  const bytes = crypto.randomBytes(length);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

async function ensureCode(organizationId) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { affiliateCode: true } });
  if (!org) throw new HttpError(404, 'Organización no encontrada');
  if (org.affiliateCode) return org.affiliateCode;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = newCode();
    try {
      await prisma.organization.update({ where: { id: organizationId }, data: { affiliateCode: code } });
      return code;
    } catch (err) {
      if (err.code !== 'P2002') throw err;
    }
  }
  throw new HttpError(500, 'No se pudo generar el código de socio');
}

function publicOrigin() {
  return (process.env.PUBLIC_APP_URL || String(process.env.WEB_ORIGIN || '').split(',')[0] || '').trim().replace(/\/$/, '');
}

function linkFor(code) {
  return code ? `${publicOrigin()}/r/${code}` : null;
}

async function rateFor(org) {
  return Number.isInteger(org.affiliateRate) && org.affiliateRate > 0 ? org.affiliateRate : defaultRate();
}

// Membresía activa del socio: su plan está pago (o la cuenta es sin cargo). La prueba gratuita no alcanza.
// Se evalúa en el momento en que se confirma el pago del referido.
function planOk(org, now = new Date()) {
  const state = billing.accessFor(org, now).state;
  return state === 'active' || state === 'exempt';
}

// Se llama al crear el espacio de un cliente nuevo por QR. Solo socios habilitados; no se pisa un referido ya guardado.
async function attachReferral(organizationId, rawCode, { pendingOnly = false } = {}) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,12}$/.test(code)) return false;
  const affiliate = await prisma.organization.findFirst({ where: { affiliateCode: code, affiliateEnabled: true, affiliateVerifiedAt: { not: null } }, select: { id: true } });
  if (!affiliate || affiliate.id === organizationId) return false;
  // pendingOnly: solo un espacio aún sin activar (alta por QR en curso); nunca a un cliente que ya existe.
  const res = await prisma.organization.updateMany({ where: { id: organizationId, referredByOrgId: null, ...(pendingOnly ? { active: false } : {}) }, data: { referredByOrgId: affiliate.id, referredAt: new Date() } });
  return res.count > 0;
}

// Gancho de billing.activatePayment: un pago de plan acreditado → comisión (o "perdida") para el socio del cliente.
async function onPaymentPaid(payment) {
  if (!payment || !payment.amount || payment.amount <= 0) return null;
  const payer = await prisma.organization.findUnique({ where: { id: payment.organizationId }, select: { referredByOrgId: true } });
  if (!payer || !payer.referredByOrgId) return null;
  const affiliate = await prisma.organization.findUnique({ where: { id: payer.referredByOrgId } });
  // Sin solicitud aprobada (o con el programa suspendido) no hay comisión de ningún tipo.
  if (!affiliate || !affiliate.affiliateEnabled || !affiliate.affiliateVerifiedAt || affiliate.id === payment.organizationId) return null;
  const rules = await settings();
  // Solo el primer pago, si el superadmin apagó las renovaciones.
  if (!rules.renewals) {
    const previous = await prisma.affiliateCommission.count({ where: { affiliateOrgId: affiliate.id, referredOrgId: payment.organizationId, kind: 'sale', paymentId: { not: payment.id } } });
    if (previous > 0) return null;
  }
  const rate = await rateFor(affiliate);
  const amount = Math.floor((payment.amount * rate) / 100);
  if (amount <= 0) return null;
  const paidAt = payment.paidAt ? new Date(payment.paidAt) : new Date();
  const ok = planOk(affiliate, paidAt);
  const held = ok && rules.holdDays > 0;
  try {
    return await prisma.affiliateCommission.create({
      data: {
        affiliateOrgId: affiliate.id, referredOrgId: payment.organizationId, paymentId: payment.id, kind: 'sale',
        baseAmount: payment.amount, rate, amount,
        status: !ok ? 'lost' : held ? 'pending' : 'available', reason: ok ? null : 'plan_vencido',
        availableAt: held ? new Date(paidAt.getTime() + rules.holdDays * 24 * 3600 * 1000) : null
      }
    });
  } catch (err) {
    if (err.code === 'P2002') return null; // el mismo pago no comisiona dos veces
    throw err;
  }
}

// Comisiones "pendientes" cuyo período de garantía ya pasó → "aprobadas". Se hace al consultar (no hace falta cron).
async function releaseDue(affiliateOrgId = null, client = prisma) {
  await client.affiliateCommission.updateMany({ where: { status: 'pending', availableAt: { lte: new Date() }, ...(affiliateOrgId ? { affiliateOrgId } : {}) }, data: { status: 'available' } });
}

async function balances(affiliateOrgId) {
  await releaseDue(affiliateOrgId);
  const rows = await prisma.affiliateCommission.groupBy({ by: ['status'], where: { affiliateOrgId }, _sum: { amount: true }, _count: true });
  const pick = (status) => rows.find((r) => r.status === status)?._sum.amount || 0;
  const pending = pick('pending');
  const available = pick('available');
  const requested = pick('requested');
  const paid = pick('paid');
  return { pending, available, requested, paid, lost: pick('lost'), earned: pending + available + requested + paid };
}

function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 8) return null;
  return `+${digits.slice(0, 3)} ${digits.slice(3, 5)}• ••• ${digits.slice(-3)}`;
}

// ---------- Fechas del panel ----------
// Los filtros y las gráficas se cuentan en días de Paraguay (UTC−3 fijo), no en días UTC del servidor.
const DAY_MS = 24 * 3600 * 1000;
const TZ_OFFSET_MIN = /^-?\d+$/.test(String(process.env.APP_TZ_OFFSET_MIN || '')) ? Number(process.env.APP_TZ_OFFSET_MIN) : -180;
const localDay = (date) => new Date(new Date(date).getTime() + TZ_OFFSET_MIN * 60000).toISOString().slice(0, 10);
const dayStartUtc = (ymd) => new Date(Date.parse(`${ymd}T00:00:00.000Z`) - TZ_OFFSET_MIN * 60000);
const validDay = (value) => /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) && !Number.isNaN(Date.parse(`${value}T00:00:00.000Z`));

// Período elegido (por defecto, los últimos 30 días). Devuelve los límites en UTC y cómo agrupar la gráfica.
function parsePeriod(fromRaw, toRaw, now = new Date()) {
  let toDay = validDay(toRaw) ? String(toRaw) : localDay(now);
  let fromDay = validDay(fromRaw) ? String(fromRaw) : localDay(new Date(dayStartUtc(toDay).getTime() - 29 * DAY_MS));
  if (fromDay > toDay) [fromDay, toDay] = [toDay, fromDay];
  // Como mucho 2 años por consulta.
  if (dayStartUtc(toDay).getTime() - dayStartUtc(fromDay).getTime() > 730 * DAY_MS) fromDay = localDay(new Date(dayStartUtc(toDay).getTime() - 730 * DAY_MS));
  const start = dayStartUtc(fromDay);
  const end = new Date(dayStartUtc(toDay).getTime() + DAY_MS - 1);
  const days = Math.round((dayStartUtc(toDay).getTime() - start.getTime()) / DAY_MS) + 1;
  return { from: fromDay, to: toDay, start, end, days, granularity: days <= 31 ? 'day' : days <= 120 ? 'week' : 'month' };
}
// Rango opcional para los historiales (sin fechas = todo).
function optionalRange(fromRaw, toRaw) {
  const range = {};
  if (validDay(fromRaw)) range.gte = dayStartUtc(String(fromRaw));
  if (validDay(toRaw)) range.lte = new Date(dayStartUtc(String(toRaw)).getTime() + DAY_MS - 1);
  return Object.keys(range).length ? range : null;
}
function bucketOf(date, granularity) {
  const day = localDay(date);
  if (granularity === 'day') return day;
  if (granularity === 'month') return `${day.slice(0, 7)}-01`;
  const d = new Date(`${day}T00:00:00.000Z`);
  const back = (d.getUTCDay() + 6) % 7; // lunes
  return new Date(d.getTime() - back * DAY_MS).toISOString().slice(0, 10);
}
function bucketsFor(period) {
  const out = [];
  const seen = new Set();
  for (let t = dayStartUtc(period.from).getTime(); t <= period.end.getTime(); t += DAY_MS) {
    const key = bucketOf(new Date(t), period.granularity);
    if (!seen.has(key)) { seen.add(key); out.push(key); }
  }
  return out;
}

const EARNED_STATUSES = ['pending', 'available', 'requested', 'paid'];
const ORG_ACCESS_SELECT = { id: true, name: true, createdAt: true, trialEndsAt: true, paidUntil: true, billingExempt: true, referredAt: true };

// Estado de cada referido para el seguimiento: activo (plan pago o sin cargo), en prueba o vencido, y días que le quedan.
function referralState(org, now = new Date()) {
  const access = billing.accessFor(org, now);
  const active = access.state === 'active' || access.state === 'exempt';
  const paidUntil = access.state === 'active' ? access.paidUntil : null;
  const daysLeft = paidUntil ? Math.max(0, Math.ceil((paidUntil.getTime() - now.getTime()) / DAY_MS)) : null;
  return { state: access.state, active, paidUntil, daysLeft };
}

async function referralCounts(affiliateOrgId, now = new Date()) {
  const orgs = await prisma.organization.findMany({ where: { referredByOrgId: affiliateOrgId }, select: ORG_ACCESS_SELECT });
  const counts = { total: orgs.length, active: 0, inactive: 0, trial: 0, expiring7: 0, expiring15: 0, expiring30: 0 };
  for (const org of orgs) {
    const st = referralState(org, now);
    if (st.active) counts.active += 1; else counts.inactive += 1;
    if (st.state === 'trial') counts.trial += 1;
    if (st.daysLeft !== null) {
      if (st.daysLeft <= 7) counts.expiring7 += 1;
      if (st.daysLeft <= 15) counts.expiring15 += 1;
      if (st.daysLeft <= 30) counts.expiring30 += 1;
    }
  }
  return counts;
}

function membershipOf(org, now = new Date()) {
  const access = billing.accessFor(org, now);
  const endsAt = access.state === 'active' ? access.paidUntil : null;
  return { active: planOk(org, now), state: access.state, endsAt, daysLeft: endsAt ? Math.max(0, Math.ceil((endsAt.getTime() - now.getTime()) / DAY_MS)) : null };
}

async function overview(org) {
  const [balance, counts, rate, orgPolicy] = await Promise.all([balances(org.id), referralCounts(org.id), rateFor(org), policy()]);
  const membership = membershipOf(org);
  return {
    enabled: org.affiliateEnabled,
    verified: Boolean(org.affiliateVerifiedAt),
    verifiedAt: org.affiliateVerifiedAt,
    code: org.affiliateCode,
    link: linkFor(org.affiliateCode),
    rate,
    minPayoutGs: orgPolicy.minPayoutGs,
    holdDays: orgPolicy.holdDays,
    planActive: membership.active,
    planEndsAt: membership.endsAt,
    membership,
    balance,
    counts: { referrals: counts.total, activeReferrals: counts.active, ...counts },
    policy: orgPolicy
  };
}

// Panel del socio: todo lo que depende de fechas responde al MISMO período; el saldo y los referidos son "al día de hoy".
async function dashboard(org, { from, to } = {}) {
  const period = parsePeriod(from, to);
  const inPeriod = { gte: period.start, lte: period.end };
  const [base, commissions, newReferrals, payoutsPaid] = await Promise.all([
    overview(org),
    prisma.affiliateCommission.findMany({ where: { affiliateOrgId: org.id, createdAt: inPeriod }, select: { amount: true, status: true, kind: true, createdAt: true } }),
    prisma.organization.findMany({ where: { referredByOrgId: org.id, referredAt: inPeriod }, select: { referredAt: true } }),
    prisma.affiliatePayout.findMany({ where: { affiliateOrgId: org.id, status: 'paid', paidAt: inPeriod }, select: { amount: true } })
  ]);
  const series = new Map(bucketsFor(period).map((key) => [key, { date: key, earned: 0, lost: 0, referrals: 0 }]));
  const totals = { earned: 0, lost: 0, sales: 0, lostCount: 0, newReferrals: newReferrals.length, paidOut: payoutsPaid.reduce((sum, p) => sum + p.amount, 0) };
  for (const c of commissions) {
    const slot = series.get(bucketOf(c.createdAt, period.granularity));
    if (EARNED_STATUSES.includes(c.status)) {
      totals.earned += c.amount;
      if (c.kind === 'sale') totals.sales += 1;
      if (slot) slot.earned += c.amount;
    } else if (c.status === 'lost') {
      totals.lost += c.amount;
      totals.lostCount += 1;
      if (slot) slot.lost += c.amount;
    }
  }
  for (const r of newReferrals) { const slot = series.get(bucketOf(r.referredAt, period.granularity)); if (slot) slot.referrals += 1; }
  return {
    ...base,
    period: { from: period.from, to: period.to, days: period.days, granularity: period.granularity, ...totals },
    series: [...series.values()],
    payoutProfile: sanitizeProfile(org.affiliatePayoutProfile)
  };
}

// Referidos del socio, con filtros: status (active | inactive | expiring), expiringDays (7/15/30), fechas de registro y nombre.
async function listReferrals(affiliateOrgId, { status = '', expiringDays = 30, from, to, q = '' } = {}) {
  const where = { referredByOrgId: affiliateOrgId };
  const range = optionalRange(from, to);
  if (range) where.referredAt = range;
  const term = String(q || '').trim().slice(0, 80);
  if (term) where.name = { contains: term, mode: 'insensitive' };
  const orgs = await prisma.organization.findMany({
    where,
    orderBy: { referredAt: 'desc' },
    take: 500,
    include: {
      plan: { select: { name: true } },
      callAccounts: { select: { phoneNumber: true }, take: 1 },
      billingPayments: { where: { status: 'paid' }, select: { amount: true, paidAt: true, planName: true }, orderBy: { paidAt: 'desc' } }
    }
  });
  const commissions = await prisma.affiliateCommission.groupBy({ by: ['referredOrgId', 'status'], where: { affiliateOrgId }, _sum: { amount: true } });
  const window = [7, 15, 30].includes(Number(expiringDays)) ? Number(expiringDays) : 30;
  const now = new Date();
  return orgs.map((o) => {
    const st = referralState(o, now);
    const mine = commissions.filter((c) => c.referredOrgId === o.id);
    return {
      id: o.id,
      name: o.name,
      phone: maskPhone(o.callAccounts[0]?.phoneNumber),
      joinedAt: o.referredAt || o.createdAt,
      state: st.state,
      active: st.active,
      planName: st.state === 'trial' ? 'Prueba gratuita' : o.plan?.name || o.billingPayments[0]?.planName || null,
      paidUntil: st.paidUntil,
      daysLeft: st.daysLeft,
      totalPaid: o.billingPayments.reduce((sum, p) => sum + p.amount, 0),
      payments: o.billingPayments.length,
      lastPaymentAt: o.billingPayments[0]?.paidAt || null,
      commission: mine.filter((c) => !['lost', 'void', 'reversed'].includes(c.status)).reduce((sum, c) => sum + (c._sum.amount || 0), 0),
      lost: mine.filter((c) => c.status === 'lost').reduce((sum, c) => sum + (c._sum.amount || 0), 0)
    };
  }).filter((r) => {
    if (status === 'active') return r.active;
    if (status === 'inactive') return !r.active;
    if (status === 'expiring') return r.daysLeft !== null && r.daysLeft <= window;
    return true;
  });
}

// Pedidos completos de los clientes referidos (pagados, pendientes y fallidos) con la comisión de cada uno.
async function listOrders(affiliateOrgId) {
  const payments = await prisma.billingPayment.findMany({
    where: { organization: { referredByOrgId: affiliateOrgId } },
    orderBy: { createdAt: 'desc' },
    take: 300,
    include: { organization: { select: { name: true } } }
  });
  const commissions = await prisma.affiliateCommission.findMany({ where: { affiliateOrgId, paymentId: { in: payments.map((p) => p.id) } } });
  const byPayment = new Map(commissions.map((c) => [c.paymentId, c]));
  return payments.map((p) => {
    const c = byPayment.get(p.id);
    return {
      id: p.id, client: p.organization.name, planName: p.planName, amount: p.amount, status: p.status,
      paymentMethod: p.paymentMethod, createdAt: p.createdAt, paidAt: p.paidAt,
      commission: c ? { amount: c.amount, rate: c.rate, status: c.status, reason: c.reason, availableAt: c.availableAt } : null
    };
  });
}

const sanitizeCommission = (c) => ({
  id: c.id, kind: c.kind, client: c.referred ? c.referred.name : null, baseAmount: c.baseAmount, rate: c.rate, amount: c.amount,
  status: c.status, reason: c.reason, note: c.note, availableAt: c.availableAt, payoutId: c.payoutId, createdAt: c.createdAt,
  sourceCommissionId: c.sourceCommissionId, paymentId: c.paymentId,
  // Pago de origen (lo completa withPayments en los listados).
  payment: c.payment || null
});

// Agrega a cada comisión el pago del referido que la originó (plan, fecha de confirmación y referencia corta).
async function withPayments(rows) {
  const ids = rows.map((c) => c.paymentId).filter(Boolean);
  if (!ids.length) return rows;
  const payments = await prisma.billingPayment.findMany({ where: { id: { in: ids } }, select: { id: true, planName: true, paidAt: true, paymentMethod: true } });
  const byId = new Map(payments.map((p) => [p.id, p]));
  return rows.map((c) => {
    const p = c.paymentId ? byId.get(c.paymentId) : null;
    return p ? { ...c, payment: { ref: p.id.slice(-8).toUpperCase(), planName: p.planName, paidAt: p.paidAt, method: p.paymentMethod } } : c;
  });
}

const COMMISSION_STATUSES = ['pending', 'available', 'requested', 'paid', 'lost', 'void', 'reversed'];
function commissionWhere(affiliateOrgId, { from, to, status } = {}) {
  const where = affiliateOrgId ? { affiliateOrgId } : {};
  const range = optionalRange(from, to);
  if (range) where.createdAt = range;
  if (COMMISSION_STATUSES.includes(status)) where.status = status;
  return where;
}
const pageOf = (page, pageSize, fallback = 20) => {
  const take = Math.min(100, Math.max(5, Number(pageSize) || fallback));
  return { take, current: Math.max(1, Number(page) || 1) };
};

async function listEarnings(affiliateOrgId, take = 300) {
  await releaseDue(affiliateOrgId);
  const rows = await prisma.affiliateCommission.findMany({
    where: { affiliateOrgId }, orderBy: { createdAt: 'desc' }, take,
    include: { referred: { select: { name: true } } }
  });
  return (await withPayments(rows)).map(sanitizeCommission);
}

// Historial de comisiones con filtros por fecha y estado, paginado.
async function listEarningsPage(affiliateOrgId, { from, to, status, page, pageSize } = {}) {
  await releaseDue(affiliateOrgId);
  const where = commissionWhere(affiliateOrgId, { from, to, status });
  const { take, current } = pageOf(page, pageSize);
  const [total, rows, sums] = await Promise.all([
    prisma.affiliateCommission.count({ where }),
    prisma.affiliateCommission.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (current - 1) * take, take, include: { referred: { select: { name: true } } } }),
    prisma.affiliateCommission.aggregate({ where, _sum: { amount: true } })
  ]);
  return { items: (await withPayments(rows)).map(sanitizeCommission), total, page: current, pageSize: take, sum: sums._sum.amount || 0 };
}

// ---------- Datos para recibir pagos ----------
const ACCOUNT_TYPES = { savings: 'Caja de ahorro', checking: 'Cuenta corriente', wallet: 'Billetera electrónica', alias: 'Alias' };
function sanitizeProfile(value) {
  const v = value && typeof value === 'object' ? value : null;
  if (!v || !v.bank || !v.accountNumber || !v.holderName || !v.holderDocument) return null;
  return {
    bank: String(v.bank), accountType: ACCOUNT_TYPES[v.accountType] ? v.accountType : 'savings', accountTypeLabel: ACCOUNT_TYPES[v.accountType] || ACCOUNT_TYPES.savings,
    accountNumber: String(v.accountNumber), holderName: String(v.holderName), holderDocument: String(v.holderDocument), extra: v.extra ? String(v.extra) : '',
    updatedAt: v.updatedAt || null
  };
}
const profileText = (p) => [`${p.bank} · ${p.accountTypeLabel}`, `Cuenta / alias: ${p.accountNumber}`, `Titular: ${p.holderName} · Doc. ${p.holderDocument}`, p.extra].filter(Boolean).join('\n');

async function savePayoutProfile(org, body) {
  const clean = (value, max) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const profile = {
    bank: clean(body.bank, 80), accountType: ACCOUNT_TYPES[body.accountType] ? body.accountType : '', accountNumber: clean(body.accountNumber, 60),
    holderName: clean(body.holderName, 120), holderDocument: clean(body.holderDocument, 30), extra: clean(body.extra, 300), updatedAt: new Date().toISOString()
  };
  if (profile.bank.length < 2) throw new HttpError(400, 'Indicá el banco o la billetera.');
  if (!profile.accountType) throw new HttpError(400, 'Elegí el tipo de cuenta.');
  if (profile.accountNumber.length < 3) throw new HttpError(400, 'Indicá el número de cuenta o el alias.');
  if (profile.holderName.split(' ').filter((part) => part.length >= 2).length < 2) throw new HttpError(400, 'Indicá el nombre y apellido del titular de la cuenta.');
  if (profile.holderDocument.replace(/[^A-Za-z0-9]/g, '').length < 5) throw new HttpError(400, 'Indicá el documento del titular de la cuenta.');
  await prisma.organization.update({ where: { id: org.id }, data: { affiliatePayoutProfile: profile } });
  return sanitizeProfile(profile);
}

// ---------- Retiros ----------
const RECEIPT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const RECEIPT_MAX_BYTES = 8 * 1024 * 1024;
const RECEIPT_DIR = 'partner-receipts';
const PAYOUT_STATUSES = ['pending', 'approved', 'paid', 'rejected'];
const OPEN_PAYOUT = ['pending', 'approved'];

const sanitizePayout = (p, { admin = false } = {}) => ({
  id: p.id, amount: p.amount, status: p.status, details: p.details, bank: sanitizeProfile(p.bankSnapshot), reference: p.reference, note: p.note,
  requestedAt: p.requestedAt, approvedAt: p.approvedAt, paidAt: p.paidAt, processedAt: p.processedAt,
  receipt: p.receiptKey ? { name: p.receiptName, mime: p.receiptMime, url: `${admin ? '/api/superadmin/affiliates' : '/api/org/affiliate'}/payouts/${p.id}/receipt` } : null
});

function payoutWhere(affiliateOrgId, { from, to, status } = {}) {
  const where = affiliateOrgId ? { affiliateOrgId } : {};
  const range = optionalRange(from, to);
  if (range) where.requestedAt = range;
  if (PAYOUT_STATUSES.includes(status)) where.status = status;
  return where;
}

async function listPayouts(affiliateOrgId) {
  const rows = await prisma.affiliatePayout.findMany({ where: { affiliateOrgId }, orderBy: { requestedAt: 'desc' }, take: 100 });
  return rows.map((p) => sanitizePayout(p));
}

async function listPayoutsPage(affiliateOrgId, { from, to, status, page, pageSize } = {}) {
  const where = payoutWhere(affiliateOrgId, { from, to, status });
  const { take, current } = pageOf(page, pageSize);
  const [total, rows] = await Promise.all([
    prisma.affiliatePayout.count({ where }),
    prisma.affiliatePayout.findMany({ where, orderBy: { requestedAt: 'desc' }, skip: (current - 1) * take, take })
  ]);
  return { items: rows.map((p) => sanitizePayout(p)), total, page: current, pageSize: take };
}

// El socio pide retirar TODO lo disponible a la cuenta que tiene cargada. El importe queda reservado (comisiones
// "requested") hasta que se paga o se rechaza; la solicitud guarda una copia de los datos bancarios de ese momento.
// expectedAmount = el importe que el socio vio y confirmó: si su saldo cambió mientras tanto, se le pide revisar.
async function requestPayout(org, { expectedAmount = null, userId = null } = {}) {
  const profile = sanitizeProfile(org.affiliatePayoutProfile);
  if (!profile) throw new HttpError(409, 'Antes de pedir un retiro cargá la cuenta donde querés cobrar, en «Cobrar mis ganancias».');
  const { minPayoutGs } = await settings();
  return prisma.$transaction(async (tx) => {
    // Un retiro abierto a la vez: evita pedir dos veces sobre el mismo saldo.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`affiliate-payout:${org.id}`}))`;
    if (await tx.affiliatePayout.findFirst({ where: { affiliateOrgId: org.id, status: { in: OPEN_PAYOUT } } })) {
      throw new HttpError(409, 'Ya tenés un retiro en curso. Esperá a que se pague o se resuelva.');
    }
    await releaseDue(org.id, tx);
    // Neto de lo aprobado: incluye descuentos por devoluciones y ajustes (montos negativos).
    const available = await tx.affiliateCommission.findMany({ where: { affiliateOrgId: org.id, status: 'available' }, select: { id: true, amount: true } });
    const total = available.reduce((sum, c) => sum + c.amount, 0);
    if (total <= 0 || total < minPayoutGs) {
      throw new HttpError(409, `El mínimo para retirar es ${fmtGs(minPayoutGs)}. Tenés ${fmtGs(Math.max(0, total))} disponibles.`);
    }
    if (expectedAmount !== null && Number(expectedAmount) !== total) {
      throw Object.assign(new HttpError(409, `Tu saldo disponible cambió: ahora es ${fmtGs(total)}. Revisá el importe y confirmá de nuevo.`), { code: 'AMOUNT_CHANGED', data: { available: total } });
    }
    const payout = await tx.affiliatePayout.create({ data: { affiliateOrgId: org.id, amount: total, details: profileText(profile), bankSnapshot: profile, requestedByUserId: userId } });
    const moved = await tx.affiliateCommission.updateMany({ where: { id: { in: available.map((c) => c.id) }, status: 'available' }, data: { status: 'requested', payoutId: payout.id } });
    if (moved.count !== available.length) throw new HttpError(409, 'Tus ganancias cambiaron mientras pedías el retiro. Probá de nuevo.');
    return payout;
  });
}

// ---------------- Superadmin ----------------
// Suspender o reactivar el programa de un socio (y su % propio). Activarlo solo es posible con la solicitud aprobada:
// la aprobación de la solicitud es lo que habilita el programa (partnerApplications.review).
async function setEnabled(organizationId, { enabled, rate }, actor = null) {
  const org = await prisma.organization.findUnique({ where: { id: organizationId } });
  if (!org) throw new HttpError(404, 'Organización no encontrada');
  const applications = require('./partnerApplications');
  const data = {};
  const toggled = typeof enabled === 'boolean' && enabled !== org.affiliateEnabled;
  if (typeof enabled === 'boolean') {
    if (enabled && !(await applications.approvedApplication(organizationId))) {
      throw new HttpError(409, 'Esta cuenta todavía no tiene una solicitud de socio aprobada. Tiene que enviarla desde su menú «Socios» y aprobarse en «Solicitudes de socios».');
    }
    data.affiliateEnabled = enabled;
    if (enabled) data.affiliateRequestedAt = null;
  }
  if (rate !== undefined) data.affiliateRate = rate === null ? null : Math.min(90, Math.max(1, Math.round(rate)));
  const updated = await prisma.organization.update({ where: { id: organizationId }, data });
  if (updated.affiliateEnabled) await ensureCode(organizationId);
  if (toggled) await applications.recordProgramChange(organizationId, updated.affiliateEnabled, actor);
  require('./orgServices').clearServicesCache(organizationId);
  return { before: org, after: await prisma.organization.findUnique({ where: { id: organizationId } }) };
}

async function notify(organizationId, title, body, level = 'success', createdByUserId = null) {
  try {
    const notice = await prisma.platformNotice.create({ data: { audience: 'org', organizationId, title, body, level, createdByUserId } });
    require('./realtime').emitToOrg?.(organizationId, 'notice:new', { id: notice.id });
  } catch { /* el aviso es opcional */ }
}

// "Aprobado" no es "pagado": el importe sigue reservado hasta que se registra la transferencia.
async function approvePayout(id, { note } = {}, actorUserId = null) {
  const payout = await prisma.affiliatePayout.findUnique({ where: { id } });
  if (!payout) throw new HttpError(404, 'Retiro no encontrado');
  if (payout.status !== 'pending') throw new HttpError(409, 'Solo se aprueba un retiro pendiente.');
  const moved = await prisma.affiliatePayout.updateMany({ where: { id, status: 'pending' }, data: { status: 'approved', approvedAt: new Date(), approvedByUserId: actorUserId, note: note || payout.note } });
  if (moved.count !== 1) throw new HttpError(409, 'Ese retiro ya fue procesado');
  await notify(payout.affiliateOrgId, 'Retiro aprobado', `Aprobamos tu retiro de ${fmtGs(payout.amount)}. Te avisamos cuando hagamos la transferencia.`, 'success', actorUserId);
  return prisma.affiliatePayout.findUnique({ where: { id } });
}

// Marcar como pagado exige registrar la transferencia: fecha, referencia y comprobante (archivo).
async function payPayout(id, { reference, note, transferDate }, file, actorUserId) {
  const payout = await prisma.affiliatePayout.findUnique({ where: { id } });
  if (!payout) throw new HttpError(404, 'Retiro no encontrado');
  if (payout.status === 'pending') throw new HttpError(409, 'Primero aprobá el retiro; después registrá la transferencia.');
  if (payout.status !== 'approved') throw new HttpError(409, 'Ese retiro ya fue procesado');
  const ref = String(reference || '').trim().slice(0, 200);
  if (ref.length < 2) throw new HttpError(400, 'Indicá la referencia o el número de la transferencia.');
  const paidAt = validDay(transferDate) ? new Date(dayStartUtc(String(transferDate)).getTime() + 12 * 3600 * 1000) : null;
  if (!paidAt) throw new HttpError(400, 'Indicá la fecha de la transferencia.');
  if (paidAt.getTime() > Date.now() + DAY_MS) throw new HttpError(400, 'La fecha de la transferencia no puede ser futura.');
  if (paidAt.getTime() < new Date(payout.requestedAt).getTime() - DAY_MS) throw new HttpError(400, 'La fecha de la transferencia no puede ser anterior al pedido del retiro.');
  if (!file) throw new HttpError(400, 'Adjuntá el comprobante de la transferencia.');
  const mimeType = normalizeMimeType(file.mimetype);
  if (!RECEIPT_TYPES.has(mimeType)) throw new HttpError(400, 'El comprobante tiene que ser una imagen (JPG, PNG, WEBP) o un PDF.');
  if (file.size > RECEIPT_MAX_BYTES) throw new HttpError(400, 'El comprobante no puede superar 8 MB.');
  const receiptKey = await storage.saveFile(`${RECEIPT_DIR}/${payout.affiliateOrgId}`, file.buffer, extensionFor(mimeType));
  let done;
  try {
    done = await prisma.$transaction(async (tx) => {
      const moved = await tx.affiliatePayout.updateMany({ where: { id, status: 'approved' }, data: {
        status: 'paid', reference: ref, note: note || payout.note || null, paidAt, processedAt: new Date(), processedByUserId: actorUserId,
        receiptKey, receiptMime: mimeType, receiptName: safeDownloadName(file.originalname)
      } });
      if (moved.count !== 1) throw new HttpError(409, 'Ese retiro ya fue procesado');
      await tx.affiliateCommission.updateMany({ where: { payoutId: id, status: 'requested' }, data: { status: 'paid' } });
      return tx.affiliatePayout.findUnique({ where: { id } });
    });
  } catch (err) {
    await storage.deleteFile(receiptKey);
    throw err;
  }
  await notify(payout.affiliateOrgId, 'Retiro pagado', `Transferimos ${fmtGs(payout.amount)} de tus ganancias de socio. Referencia: ${ref}. El comprobante está en «Retiros».`, 'success', actorUserId);
  return done;
}

// Rechazar (pendiente o aprobado, nunca uno ya pagado): el importe reservado vuelve al saldo disponible.
async function rejectPayout(id, { note }, actorUserId) {
  const payout = await prisma.affiliatePayout.findUnique({ where: { id } });
  if (!payout) throw new HttpError(404, 'Retiro no encontrado');
  if (!OPEN_PAYOUT.includes(payout.status)) throw new HttpError(409, 'Ese retiro ya fue procesado');
  const reason = String(note || '').trim().slice(0, 500);
  if (reason.length < 3) throw new HttpError(400, 'Escribí el motivo del rechazo (se lo mostramos al socio).');
  const done = await prisma.$transaction(async (tx) => {
    const moved = await tx.affiliatePayout.updateMany({ where: { id, status: { in: OPEN_PAYOUT } }, data: { status: 'rejected', note: reason, processedAt: new Date(), processedByUserId: actorUserId } });
    if (moved.count !== 1) throw new HttpError(409, 'Ese retiro ya fue procesado');
    await tx.affiliateCommission.updateMany({ where: { payoutId: id, status: 'requested' }, data: { status: 'available', payoutId: null } });
    return tx.affiliatePayout.findUnique({ where: { id } });
  });
  await notify(payout.affiliateOrgId, 'Retiro rechazado', `No pudimos procesar tu retiro de socio: ${reason}. El importe volvió a tu saldo disponible.`, 'warning', actorUserId);
  return done;
}

// Comprobante de un retiro pagado: lo abre el socio dueño del retiro (affiliateOrgId) o el superadmin (sin filtro).
async function receiptFile(id, affiliateOrgId = null) {
  const payout = await prisma.affiliatePayout.findUnique({ where: { id } });
  if (!payout || !payout.receiptKey || (affiliateOrgId && payout.affiliateOrgId !== affiliateOrgId)) throw new HttpError(404, 'Comprobante no encontrado');
  let filePath;
  try { filePath = storage.resolvePath(payout.receiptKey); } catch { throw new HttpError(404, 'Comprobante no encontrado'); }
  return { filePath, mime: payout.receiptMime || 'application/octet-stream', name: payout.receiptName || 'comprobante' };
}

async function voidCommission(id, note = null) {
  const commission = await prisma.affiliateCommission.findUnique({ where: { id } });
  if (!commission) throw new HttpError(404, 'Comisión no encontrada');
  if (!['available', 'pending'].includes(commission.status)) throw new HttpError(409, 'Solo se puede anular una comisión pendiente o aprobada (todavía no pedida ni depositada).');
  return prisma.affiliateCommission.update({ where: { id }, data: { status: 'void', reason: 'anulada', note: note || commission.note } });
}

// Devolución del pago de un cliente: si la comisión todavía no se depositó, se anula ("revertida"); si ya se
// depositó, se registra un descuento por el mismo monto que se resta de las próximas ganancias del socio.
async function refundCommission(id, { note } = {}, actorUserId = null) {
  const commission = await prisma.affiliateCommission.findUnique({ where: { id } });
  if (!commission) throw new HttpError(404, 'Comisión no encontrada');
  if (commission.kind !== 'sale') throw new HttpError(409, 'Solo se registra la devolución sobre una comisión de venta.');
  if (commission.status === 'requested') throw new HttpError(409, 'Esa comisión está dentro de un retiro en curso: rechazá o pagá ese retiro primero.');
  if (['pending', 'available'].includes(commission.status)) {
    return prisma.affiliateCommission.update({ where: { id }, data: { status: 'reversed', reason: 'devolucion', note: note || null } });
  }
  if (commission.status !== 'paid') throw new HttpError(409, 'Esa comisión no se cobró (perdida o anulada): no hay nada que descontar.');
  if (await prisma.affiliateCommission.findFirst({ where: { sourceCommissionId: id, kind: 'refund' } })) throw new HttpError(409, 'Ya se registró la devolución de esta comisión.');
  return prisma.affiliateCommission.create({
    data: {
      affiliateOrgId: commission.affiliateOrgId, referredOrgId: commission.referredOrgId, kind: 'refund', sourceCommissionId: id,
      baseAmount: commission.baseAmount, rate: commission.rate, amount: -commission.amount, status: 'available',
      reason: 'devolucion', note: note || null, createdByUserId: actorUserId
    }
  });
}

// Ajuste manual (a favor o en contra del socio), con motivo obligatorio.
async function createAdjustment(affiliateOrgId, { amount, note }, actorUserId = null) {
  const value = Math.round(Number(amount));
  if (!Number.isFinite(value) || value === 0) throw new HttpError(400, 'Indicá un monto distinto de cero (negativo para descontar).');
  if (Math.abs(value) > 100000000) throw new HttpError(400, 'Monto fuera de rango');
  const text = String(note || '').trim();
  if (text.length < 3) throw new HttpError(400, 'Escribí el motivo del ajuste.');
  const org = await prisma.organization.findUnique({ where: { id: affiliateOrgId }, select: { id: true } });
  if (!org) throw new HttpError(404, 'Organización no encontrada');
  return prisma.affiliateCommission.create({
    data: { affiliateOrgId, kind: 'adjustment', baseAmount: 0, rate: 0, amount: value, status: 'available', reason: 'ajuste', note: text.slice(0, 500), createdByUserId: actorUserId }
  });
}

// Corregir a qué socio se atribuye un cliente (disputas). Solo afecta los pagos que lleguen de acá en adelante.
async function setReferral(referredOrgId, affiliateOrgId) {
  const client = await prisma.organization.findUnique({ where: { id: referredOrgId } });
  if (!client) throw new HttpError(404, 'Cliente no encontrado');
  if (affiliateOrgId) {
    if (affiliateOrgId === referredOrgId) throw new HttpError(400, 'Un cliente no puede ser su propio socio.');
    const partner = await prisma.organization.findUnique({ where: { id: affiliateOrgId } });
    if (!partner || !partner.affiliateEnabled) throw new HttpError(400, 'Elegí un socio activo.');
  }
  return prisma.organization.update({
    where: { id: referredOrgId },
    data: affiliateOrgId ? { referredByOrgId: affiliateOrgId, referredAt: client.referredByOrgId === affiliateOrgId ? client.referredAt : new Date() } : { referredByOrgId: null, referredAt: null }
  });
}

const KIND_LABEL = { sale: 'Venta', refund: 'Devolución', adjustment: 'Ajuste' };
const STATUS_LABEL = { pending: 'Pendiente', available: 'Disponible', requested: 'En retiro', paid: 'Pagada', lost: 'Perdida', void: 'Anulada', reversed: 'Revertida' };
const REASON_LABEL = { plan_vencido: 'Membresía inactiva al confirmarse el pago', devolucion: 'Devolución del pago', anulada: 'Anulada por la administración', ajuste: 'Ajuste manual' };
const PAYOUT_LABEL = { pending: 'Pendiente', approved: 'Aprobado', paid: 'Pagado', rejected: 'Rechazado' };
function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value);
  // Evita que Excel ejecute fórmulas (=, +, -, @) que alguien haya escrito en un nombre.
  const safe = /^[=+\-@\t\r]/.test(text) && !/^-?\d+$/.test(text) ? `'${text}` : text;
  return /[",\n;]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
// Reporte de comisiones (superadmin: todos los socios; socio: las propias), con los mismos filtros del historial.
async function commissionsCsv(affiliateOrgId = null, filters = {}) {
  await releaseDue(affiliateOrgId);
  const rows = await withPayments(await prisma.affiliateCommission.findMany({
    where: commissionWhere(affiliateOrgId, filters), orderBy: { createdAt: 'desc' }, take: 20000,
    include: { referred: { select: { name: true } }, affiliate: { select: { name: true, affiliateCode: true } } }
  }));
  const header = ['Fecha', 'Socio', 'Código', 'Referido', 'Tipo', 'Pago de origen', 'Plan', 'Base (Gs)', '%', 'Comisión (Gs)', 'Estado', 'Disponible desde', 'Retiro', 'Motivo', 'Nota'];
  const lines = rows.map((c) => [
    c.createdAt.toISOString(), c.affiliate.name, c.affiliate.affiliateCode, c.referred ? c.referred.name : '', KIND_LABEL[c.kind] || c.kind,
    c.payment ? c.payment.ref : '', c.payment ? c.payment.planName || '' : '',
    c.baseAmount, c.rate, c.amount, STATUS_LABEL[c.status] || c.status, c.availableAt ? c.availableAt.toISOString() : '', c.payoutId || '', REASON_LABEL[c.reason] || c.reason || '', c.note || ''
  ].map(csvCell).join(','));
  return `﻿${[header.join(','), ...lines].join('\n')}\n`;
}
async function payoutsCsv(affiliateOrgId = null, filters = {}) {
  const rows = await prisma.affiliatePayout.findMany({ where: payoutWhere(affiliateOrgId, filters), orderBy: { requestedAt: 'desc' }, take: 20000, include: { affiliate: { select: { name: true, affiliateCode: true } } } });
  const header = ['Pedido', 'Socio', 'Código', 'Importe (Gs)', 'Estado', 'Aprobado', 'Fecha de transferencia', 'Destino', 'Referencia', 'Observaciones'];
  const lines = rows.map((p) => [p.requestedAt.toISOString(), p.affiliate.name, p.affiliate.affiliateCode, p.amount, PAYOUT_LABEL[p.status] || p.status,
    p.approvedAt ? p.approvedAt.toISOString() : '', p.paidAt ? localDay(p.paidAt) : '', p.details, p.reference || '', p.note || ''].map(csvCell).join(','));
  return `﻿${[header.join(','), ...lines].join('\n')}\n`;
}

async function adminOverview() {
  const orgs = await prisma.organization.findMany({
    where: { affiliateEnabled: true },
    orderBy: { affiliateVerifiedAt: 'desc' },
    include: {
      callAccounts: { select: { phoneNumber: true }, take: 1 },
      users: { where: { role: 'OWNER' }, select: { name: true, email: true }, take: 1 },
      _count: { select: { referrals: true } }
    }
  });
  const affiliates = [];
  for (const org of orgs) {
    affiliates.push({
      id: org.id, name: org.name, phone: org.callAccounts[0]?.phoneNumber || null, owner: org.users[0] || null,
      enabled: org.affiliateEnabled, verifiedAt: org.affiliateVerifiedAt, code: org.affiliateCode, link: linkFor(org.affiliateCode),
      rate: await rateFor(org), customRate: org.affiliateRate, planActive: planOk(org), membership: membershipOf(org), referrals: org._count.referrals, balance: await balances(org.id)
    });
  }
  const payouts = await prisma.affiliatePayout.findMany({ orderBy: { requestedAt: 'desc' }, take: 300, include: { affiliate: { select: { name: true } } } });
  const order = { pending: 0, approved: 1, paid: 2, rejected: 3 };
  payouts.sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || b.requestedAt - a.requestedAt);
  const [toReview, suspended] = await Promise.all([
    prisma.partnerApplication.count({ where: { status: 'submitted' } }),
    prisma.partnerApplication.count({ where: { status: 'approved', organization: { affiliateEnabled: false } } })
  ]);
  const rules = await settings();
  const open = payouts.filter((p) => OPEN_PAYOUT.includes(p.status));
  return {
    settings: { defaultRate: rules.rate, minPayoutGs: rules.minPayoutGs, holdDays: rules.holdDays, renewals: rules.renewals },
    summary: {
      affiliates: affiliates.length,
      requests: toReview,
      suspended,
      pendingPayouts: open.length,
      pendingAmount: open.reduce((sum, p) => sum + p.amount, 0)
    },
    affiliates,
    payouts: payouts.map((p) => ({ ...sanitizePayout(p, { admin: true }), affiliate: p.affiliate.name, affiliateOrgId: p.affiliateOrgId }))
  };
}

module.exports = {
  settings, updateSettings, defaultRate, setDefaultRate, clearDefaultRateCache, policy, ensureCode, linkFor, rateFor, planOk, membershipOf, attachReferral, onPaymentPaid,
  releaseDue, balances, overview, dashboard, parsePeriod, listReferrals, listOrders, listEarnings, listEarningsPage, listPayouts, listPayoutsPage,
  savePayoutProfile, sanitizeProfile, requestPayout,
  setEnabled, approvePayout, payPayout, rejectPayout, receiptFile, voidCommission, refundCommission, createAdjustment, setReferral, commissionsCsv, payoutsCsv, adminOverview
};
