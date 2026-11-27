// Programador de recordatorios de la Agenda. Cada tanto (server.js) busca los avisos cuya hora
// llegó y los manda por WhatsApp al chat contigo mismo y por notificación push al dueño.
// Un aviso se manda una sola vez (PENDING → SENT). Si no llegó por ningún lado (línea caída y sin push)
// se reintenta cada pocos minutos mientras la actividad no haya empezado; después queda FAILED.
// Si el servidor estuvo caído, un aviso atrasado igual se manda mientras la actividad no haya pasado.

const { prisma } = require('./prisma');
const { deliverReminder, RETRY_MS } = require('./reminderDelivery');

const TZ = 'America/Asuncion';
const BATCH = 50;
const DAY_MS = 86400000;
const GRACE_MS = 10 * 60 * 1000; // un aviso "a la hora" todavía sirve unos minutos después de empezar
const ALLDAY_GRACE_MS = 14 * 60 * 60 * 1000; // todo el día (empieza 09:00): sirve hasta las 23:00 de ese día

function formatWhen(date, allDay) {
  const opts = allDay
    ? { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' }
    : { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false };
  const s = new Intl.DateTimeFormat('es', opts).format(date);
  return allDay ? s : `${s} hs`;
}

const CATEGORY_EMOJI = { MEETING: '🗓️', MEDICATION: '💊', TASK: '✅', OTHER: '🔔' };

// Momento del aviso. Con hora: startAt - minutos. Todo el día (startAt = 09:00 de Paraguay): los avisos de
// 1 día o más salen a las 09:00 de N días antes; los de menos de un día, a las 09:00 del mismo día
// (antes todos salían el mismo día a la misma hora, y "1 día antes" llegaba tarde y repetido).
function reminderFireAt(startAt, allDay, offsetMinutes) {
  const off = Math.max(0, Math.round(Number(offsetMinutes) || 0));
  if (allDay) return new Date(startAt.getTime() - Math.floor(off / 1440) * DAY_MS);
  return new Date(startAt.getTime() - off * 60000);
}

// Filas de recordatorio de una actividad. Solo los que todavía no pasaron, sin repetir el mismo momento.
// targetPhone = número del chat contigo mismo (puede ser null si WhatsApp está caído: se resuelve al mandar).
function buildEventReminders(organizationId, startAt, allDay, offsets, targetPhone) {
  const start = startAt instanceof Date ? startAt : new Date(startAt);
  if (Number.isNaN(start.getTime())) return [];
  const now = Date.now();
  const rows = [];
  const seen = new Set();
  for (const raw of Array.isArray(offsets) ? offsets : []) {
    const off = Math.max(0, Math.round(Number(raw) || 0));
    const fireAt = reminderFireAt(start, !!allDay, off);
    if (fireAt.getTime() <= now || seen.has(fireAt.getTime())) continue;
    seen.add(fireAt.getTime());
    rows.push({ organizationId, fireAt, offsetMinutes: off, channel: 'BOTH', targetPhone: targetPhone || null });
  }
  return rows;
}

// Hasta cuándo sirve mandar el aviso de esta actividad.
function deadlineOf(ev) {
  return new Date(ev.startAt).getTime() + (ev.allDay ? ALLDAY_GRACE_MS : GRACE_MS);
}

function startsInLabel(ev, now) {
  if (ev.allDay) return '';
  const mins = Math.round((new Date(ev.startAt).getTime() - now) / 60000);
  if (mins <= 0) return '\n⏰ Es ahora';
  if (mins < 60) return `\n⏰ En ${mins} min`;
  return '';
}

async function tick() {
  const now = new Date();
  const due = await prisma.eventReminder.findMany({
    where: { status: 'PENDING', fireAt: { lte: now } },
    include: { event: true },
    orderBy: { fireAt: 'asc' },
    take: BATCH
  });
  let sent = 0;
  for (const rem of due) {
    try {
      const ev = rem.event;
      // Actividad borrada, cancelada o hecha → se cierra sin mandar.
      if (!ev || ev.status !== 'SCHEDULED') {
        await prisma.eventReminder.update({ where: { id: rem.id }, data: { status: 'SENT', sentAt: now } });
        continue;
      }
      // Ya pasó la actividad: el aviso no sirve. Queda FAILED (no llegó), no "enviado".
      if (now.getTime() > deadlineOf(ev)) {
        console.warn('[agendaReminders] aviso vencido sin mandar', rem.id, ev.title);
        await prisma.eventReminder.update({ where: { id: rem.id }, data: { status: 'FAILED' } });
        continue;
      }
      const emoji = CATEGORY_EMOJI[ev.category] || '🔔';
      const whenTxt = formatWhen(new Date(ev.startAt), ev.allDay);
      const place = ev.location ? `\n📍 ${ev.location}` : '';
      const text = `${emoji} Recordatorio: ${ev.title}\n📅 ${whenTxt}${startsInLabel(ev, now.getTime())}${place}`;
      const result = await deliverReminder({
        organizationId: rem.organizationId,
        channel: rem.channel,
        targetPhone: rem.targetPhone,
        text,
        pushPayload: { title: `${emoji} Recordatorio`, body: `${ev.title} · ${whenTxt}`, url: '/agenda', tag: `event-${ev.id}` },
        logTag: 'agendaReminders'
      });
      if (result.delivered) {
        sent += 1;
        await prisma.eventReminder.update({ where: { id: rem.id }, data: { status: 'SENT', sentAt: new Date() } });
      } else {
        // No llegó por ningún lado: se reintenta en unos minutos (p. ej. cuando vuelva la línea), hasta que pase la actividad.
        const next = Date.now() + RETRY_MS;
        await prisma.eventReminder.update({ where: { id: rem.id }, data: next > deadlineOf(ev) ? { status: 'FAILED' } : { fireAt: new Date(next) } });
      }
    } catch (err) {
      console.error('[agendaReminders] error en aviso', rem.id, err.message || err);
      await prisma.eventReminder.update({ where: { id: rem.id }, data: { fireAt: new Date(Date.now() + RETRY_MS) } }).catch(() => {});
    }
  }
  return sent;
}

module.exports = { tick, buildEventReminders, reminderFireAt, deadlineOf };
