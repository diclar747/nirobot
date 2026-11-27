// Lógica común de Movimientos (finanzas), compartida por la API web y el asistente de WhatsApp.

const { prisma } = require('./prisma');

const TZ = 'America/Asuncion';
// Días antes del vencimiento en que se avisa por defecto: 1 día antes y el día mismo.
const DEFAULT_REMINDER_OFFSETS = [1, 0];
// Tipos con vencimiento que ameritan recordatorio mientras siguen pendientes.
const DUE_TYPES = ['EXPENSE_PENDING', 'INCOME_PENDING', 'LENT', 'BORROWED'];

// Pendientes de pago/cobro y préstamos arrancan PENDING; lo demás, CONFIRMED.
function defaultStatus(type) {
  return DUE_TYPES.includes(type) ? 'PENDING' : 'CONFIRMED';
}

// --- Fecha/hora en horario de Paraguay (mismo criterio que el resto del bot) ---
function tzOffsetMinutes(date) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(date).reduce((a, x) => { a[x.type] = x.value; return a; }, {});
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour === 24 ? 0 : +p.hour, +p.minute, +p.second);
  return (asUtc - date.getTime()) / 60000;
}
// Hora de pared de Paraguay (Y, M, D, hh, mm) → instante UTC.
function zonedToUtc(y, mo, d, hh, mm) {
  const guess = Date.UTC(y, mo - 1, d, hh || 0, mm || 0, 0);
  const offset = tzOffsetMinutes(new Date(guess));
  return new Date(guess - offset * 60000);
}
// Partes de calendario de Paraguay de un instante.
function pyParts(date) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(date).reduce((a, x) => { a[x.type] = x.value; return a; }, {});
  return { y: +p.year, m: +p.month, d: +p.day };
}

// Arma las filas de recordatorio para un movimiento con vencimiento. Avisa a las 09:00 de Paraguay
// del día (dueAt - offsetDays). Solo crea los que todavía no pasaron. Siempre WhatsApp + push: si no hay
// número conectado al crearlo, el número se resuelve al mandar (ver whatsapp.sendSelfReminder).
function buildFinanceReminders(organizationId, dueAt, targetPhone, offsets = DEFAULT_REMINDER_OFFSETS) {
  if (!dueAt) return [];
  const due = dueAt instanceof Date ? dueAt : new Date(dueAt);
  if (Number.isNaN(due.getTime())) return [];
  const base = pyParts(due);
  const now = Date.now();
  const rows = [];
  const seen = new Set();
  for (const raw of Array.isArray(offsets) ? offsets : []) {
    const off = Math.max(0, Math.round(Number(raw) || 0));
    if (seen.has(off)) continue;
    seen.add(off);
    const d = new Date(Date.UTC(base.y, base.m - 1, base.d - off));
    const fireAt = zonedToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 9, 0);
    if (fireAt.getTime() <= now) continue;
    rows.push({ organizationId, fireAt, offsetDays: off, channel: 'BOTH', targetPhone: targetPhone || null });
  }
  return rows;
}

// El importe se guarda como BigInt; para JSON se devuelve como número (los montos en ₲ entran en Number).
function serializeMovement(m) {
  if (!m) return m;
  return { ...m, amount: typeof m.amount === 'bigint' ? Number(m.amount) : m.amount };
}

async function createMovement(organizationId, data, { source = 'web', createdByUserId = null, targetPhone = null } = {}) {
  const amount = Math.round(Number(data.amount) || 0);
  const status = data.status || defaultStatus(data.type);
  const dueAt = data.dueAt ? new Date(data.dueAt) : null;
  // Recordatorios solo para pendientes/préstamos todavía abiertos y con fecha de vencimiento.
  const reminders = dueAt && status === 'PENDING' && DUE_TYPES.includes(data.type)
    ? buildFinanceReminders(organizationId, dueAt, targetPhone)
    : [];
  const row = await prisma.financeMovement.create({
    data: {
      organizationId,
      createdByUserId,
      type: data.type,
      amount: BigInt(amount),
      currency: data.currency || 'PYG',
      description: data.description || null,
      counterparty: data.counterparty || null,
      category: data.category || null,
      occurredAt: data.occurredAt ? new Date(data.occurredAt) : new Date(),
      dueAt,
      installments: data.installments || null,
      status,
      source,
      receiptAttachmentId: data.receiptAttachmentId || null,
      reference: data.reference || null,
      bank: data.bank || null,
      rawText: data.rawText || null,
      reminders: reminders.length ? { create: reminders } : undefined
    }
  });
  return serializeMovement(row);
}

// Regenera los recordatorios pendientes de un movimiento tras un cambio (vencimiento, estado o tipo).
// Borra los PENDING y, si sigue siendo un pendiente/préstamo abierto con fecha, crea los nuevos.
async function syncReminders(client, movement, targetPhone) {
  const db = client || prisma;
  await db.financeReminder.deleteMany({ where: { financeMovementId: movement.id, status: { in: ['PENDING', 'FAILED'] } } });
  if (movement.status !== 'PENDING' || !DUE_TYPES.includes(movement.type) || !movement.dueAt) return;
  const rows = buildFinanceReminders(movement.organizationId, movement.dueAt, targetPhone)
    .map((r) => ({ ...r, financeMovementId: movement.id }));
  if (rows.length) await db.financeReminder.createMany({ data: rows });
}

// Resumen del período [from, to) sobre occurredAt: ingresos/gastos confirmados, saldo neto, pendientes y préstamos.
async function computeBalance(organizationId, from, to) {
  const rows = await prisma.$queryRaw`
    SELECT "type", "status", COALESCE(SUM("amount"), 0)::bigint AS total, COUNT(*)::int AS count
    FROM "FinanceMovement"
    WHERE "organizationId" = ${organizationId} AND "occurredAt" >= ${from} AND "occurredAt" < ${to}
    GROUP BY "type", "status"`;
  const sum = (pred) => rows.filter(pred).reduce((a, r) => a + Number(r.total), 0);
  const ingresos = sum((r) => r.type === 'INCOME' && (r.status === 'CONFIRMED' || r.status === 'SETTLED'));
  const gastos = sum((r) => r.type === 'EXPENSE' && (r.status === 'CONFIRMED' || r.status === 'SETTLED'));
  return {
    ingresos,
    gastos,
    saldoNeto: ingresos - gastos,
    porCobrar: sum((r) => r.type === 'INCOME_PENDING' && r.status === 'PENDING'),
    porPagar: sum((r) => r.type === 'EXPENSE_PENDING' && r.status === 'PENDING'),
    meDeben: sum((r) => r.type === 'LENT' && r.status === 'PENDING'),
    debo: sum((r) => r.type === 'BORROWED' && r.status === 'PENDING')
  };
}

// Gastos confirmados agrupados por categoría en el período.
async function expensesByCategory(organizationId, from, to) {
  const rows = await prisma.$queryRaw`
    SELECT COALESCE(NULLIF("category", ''), 'Sin categoría') AS category, COALESCE(SUM("amount"), 0)::bigint AS total, COUNT(*)::int AS count
    FROM "FinanceMovement"
    WHERE "organizationId" = ${organizationId} AND "type" = 'EXPENSE'
      AND "status" IN ('CONFIRMED', 'SETTLED') AND "occurredAt" >= ${from} AND "occurredAt" < ${to}
    GROUP BY 1 ORDER BY 2 DESC`;
  return rows.map((r) => ({ category: r.category, total: Number(r.total), count: r.count }));
}

module.exports = { zonedToUtc, defaultStatus, serializeMovement, createMovement, syncReminders, buildFinanceReminders, computeBalance, expensesByCategory };
