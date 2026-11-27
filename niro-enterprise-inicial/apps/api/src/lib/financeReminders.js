// Programador de recordatorios de vencimiento de Movimientos (finanzas). Cada tanto (server.js)
// busca los avisos cuya hora llegó y los manda por WhatsApp al chat contigo mismo y por notificación
// push al dueño. Un aviso se manda una sola vez (PENDING → SENT). Si no llegó por ningún lado se reintenta
// cada pocos minutos hasta que termine el día del vencimiento; después queda FAILED. Si el movimiento ya
// se saldó o canceló, se cierra sin mandar.

const { prisma } = require('./prisma');
const { deliverReminder, RETRY_MS } = require('./reminderDelivery');

const TZ = 'America/Asuncion';
const BATCH = 50;

const TYPE_META = {
  EXPENSE_PENDING: { emoji: '📥', verb: 'Por pagar' },
  INCOME_PENDING: { emoji: '📤', verb: 'Por cobrar' },
  LENT: { emoji: '🤝', verb: 'Te deben' },
  BORROWED: { emoji: '💳', verb: 'Debés' }
};

function fmtGs(n) {
  return new Intl.NumberFormat('es-PY').format(Math.round(Number(n) || 0));
}

// Día de calendario de Paraguay como número (días desde 1970), para comparar "hoy" con el vencimiento.
function pyDayNumber(date) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(date).reduce((a, x) => { a[x.type] = x.value; return a; }, {});
  return Math.round(Date.UTC(+p.year, +p.month - 1, +p.day) / 86400000);
}

// "hoy" / "mañana" / "en N días" según cuántos días de Paraguay faltan de verdad (si el aviso de "1 día antes"
// sale tarde, el mismo día del vencimiento, ya no dice "mañana").
function dueWord(daysLeft) {
  if (daysLeft <= 0) return 'vence hoy';
  if (daysLeft === 1) return 'vence mañana';
  return `vence en ${daysLeft} días`;
}

function dueDateLabel(date) {
  return new Intl.DateTimeFormat('es', { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' }).format(date);
}

async function tick() {
  const now = new Date();
  const due = await prisma.financeReminder.findMany({
    where: { status: 'PENDING', fireAt: { lte: now } },
    include: { movement: true },
    orderBy: { fireAt: 'asc' },
    take: BATCH
  });
  let sent = 0;
  for (const rem of due) {
    try {
      const m = rem.movement;
      // Movimiento borrado, ya saldado/cancelado o sin vencimiento → se cierra sin mandar.
      if (!m || m.status !== 'PENDING' || !m.dueAt) {
        await prisma.financeReminder.update({ where: { id: rem.id }, data: { status: 'SENT', sentAt: now } });
        continue;
      }
      const daysLeft = pyDayNumber(new Date(m.dueAt)) - pyDayNumber(now);
      // Ya pasó el día del vencimiento: el aviso no sirve. Queda FAILED (no llegó), no "enviado".
      if (daysLeft < 0) {
        console.warn('[financeReminders] aviso vencido sin mandar', rem.id);
        await prisma.financeReminder.update({ where: { id: rem.id }, data: { status: 'FAILED' } });
        continue;
      }
      const meta = TYPE_META[m.type] || { emoji: '📌', verb: 'Vencimiento' };
      const amount = `₲ ${fmtGs(m.amount)}`;
      const who = m.counterparty ? ` · ${m.counterparty}` : '';
      const concept = m.description ? ` (${m.description})` : '';
      const word = dueWord(daysLeft);
      const text = `${meta.emoji} *${meta.verb} ${amount}*${who}${concept}\n📅 ${word} — ${dueDateLabel(new Date(m.dueAt))}`;
      const result = await deliverReminder({
        organizationId: rem.organizationId,
        channel: rem.channel,
        targetPhone: rem.targetPhone,
        text,
        pushPayload: { title: `${meta.emoji} ${meta.verb} · ${amount}`, body: `${word}${who}${concept}`, url: '/movimientos', tag: `finance-${m.id}` },
        logTag: 'financeReminders'
      });
      if (result.delivered) {
        sent += 1;
        await prisma.financeReminder.update({ where: { id: rem.id }, data: { status: 'SENT', sentAt: new Date() } });
      } else {
        // No llegó: se reintenta en unos minutos mientras siga siendo el día del vencimiento o antes.
        const next = new Date(Date.now() + RETRY_MS);
        const stillUseful = pyDayNumber(next) <= pyDayNumber(new Date(m.dueAt));
        await prisma.financeReminder.update({ where: { id: rem.id }, data: stillUseful ? { fireAt: next } : { status: 'FAILED' } });
      }
    } catch (err) {
      console.error('[financeReminders] error en aviso', rem.id, err.message || err);
      await prisma.financeReminder.update({ where: { id: rem.id }, data: { fireAt: new Date(Date.now() + RETRY_MS) } }).catch(() => {});
    }
  }
  return sent;
}

module.exports = { tick, dueWord, pyDayNumber };
