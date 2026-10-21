// Horario de atención de la empresa. Fuera de horario el bot manda UN aviso (no uno por mensaje) y, si así se
// configuró, deja de contestar hasta que vuelva a abrir.
const { prisma } = require('./prisma');

const DEFAULT_TZ = 'America/Asuncion';
const DEFAULT_MESSAGE = 'Gracias por escribirnos. En este momento estamos fuera de nuestro horario de atención: te respondemos apenas volvamos. 🙌';
// No se repite el aviso a la misma conversación dentro de este tiempo (evita spam y bucles).
const AWAY_REPEAT_MS = 12 * 60 * 60 * 1000;
const DAY_NAMES = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

function validTimeZone(tz) {
  try { new Intl.DateTimeFormat('es', { timeZone: tz }); return true; } catch { return false; }
}

function normalize(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const days = {};
  for (let d = 0; d <= 6; d += 1) {
    const list = Array.isArray(src.days?.[d]) ? src.days[d] : Array.isArray(src.days?.[String(d)]) ? src.days[String(d)] : [];
    days[d] = list.filter((r) => r && HHMM.test(r.from) && HHMM.test(r.to) && r.from !== r.to).slice(0, 3).map((r) => ({ from: r.from, to: r.to }));
  }
  return {
    enabled: src.enabled === true,
    timezone: typeof src.timezone === 'string' && validTimeZone(src.timezone) ? src.timezone : DEFAULT_TZ,
    days,
    message: String(src.message || '').trim().slice(0, 1000) || DEFAULT_MESSAGE,
    pauseBot: src.pauseBot === true
  };
}

// Día de la semana (0 = domingo) y minutos desde las 00:00 en la zona horaria de la empresa.
function localClock(date, timezone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { weekday, minutes: Number(get('hour')) * 60 + Number(get('minute')) };
}
const toMinutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** ¿Está abierto ahora? Soporta tramos que cruzan la medianoche (ej. 20:00 a 02:00). Sin horario activo: siempre abierto. */
function isOpen(input, date = new Date()) {
  const bh = normalize(input);
  if (!bh.enabled) return true;
  const { weekday, minutes } = localClock(date, bh.timezone);
  const yesterday = (weekday + 6) % 7;
  const within = (ranges, check) => ranges.some((r) => check(toMinutes(r.from), toMinutes(r.to)));
  if (within(bh.days[weekday], (from, to) => (from < to ? minutes >= from && minutes < to : minutes >= from))) return true;
  return within(bh.days[yesterday], (from, to) => from > to && minutes < to);
}

/** Texto corto del horario ("lunes 08:00–18:00; ..."), para el prompt de la IA. */
function describe(input) {
  const bh = normalize(input);
  if (!bh.enabled) return '';
  const order = [1, 2, 3, 4, 5, 6, 0];
  const text = order.map((d) => (bh.days[d].length ? `${DAY_NAMES[d]} ${bh.days[d].map((r) => `${r.from}–${r.to}`).join(' y ')}` : `${DAY_NAMES[d]} cerrado`)).join('; ');
  return `Horario de atención: ${text}.`;
}

/**
 * Decide qué hacer con un mensaje entrante según el horario.
 * @returns {Promise<{open: boolean, away: string|null, pauseBot: boolean}>} away = aviso a mandar (o null si ya se mandó hace poco).
 */
async function checkInbound(settings, conversationId, date = new Date()) {
  const bh = normalize(settings && settings.businessHours);
  if (!bh.enabled || isOpen(bh, date)) return { open: true, away: null, pauseBot: false };
  const recent = await prisma.message.findFirst({
    where: { conversationId, direction: 'OUTBOUND', senderUserId: null, content: bh.message, createdAt: { gte: new Date(date.getTime() - AWAY_REPEAT_MS) } },
    select: { id: true }
  }).catch(() => null);
  return { open: false, away: recent ? null : bh.message, pauseBot: bh.pauseBot };
}

module.exports = { DEFAULT_TZ, DEFAULT_MESSAGE, AWAY_REPEAT_MS, normalize, isOpen, describe, checkInbound, localClock };
