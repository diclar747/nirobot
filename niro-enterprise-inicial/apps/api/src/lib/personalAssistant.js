// Asistente personal del "chat-contigo-mismo".
//
// Cuando el dueño se escribe a su PROPIO número (texto o audio), la IA de Niro interpreta la
// intención y, por ahora (fase 1), agenda actividades con recordatorio. La confirmación se hace
// respondiendo 1 (confirmar) o 2 (cancelar) en el mismo chat.
//
// Disparo: lib/whatsapp.js detecta el self-chat (fromMe && phone === número propio) y llama a
// handleSelfMessage ANTES de descartar los mensajes propios. Las respuestas salen por sendText y
// vuelven como mensajes propios: para no re-procesarlas se registran sus waMessageId (anti-loop).

const { prisma } = require('./prisma');
const niroAi = require('./niroAi');
const finance = require('./finance');
const { KINDS, recordAiUsage } = require('./aiUsage');

const TZ = 'America/Asuncion';
const DRAFT_TTL_MS = 30 * 60 * 1000; // un borrador vive 30 min
const DEFAULT_REMINDER_MIN = 15; // si el usuario no dice cuándo avisar, 15 min antes

const fmtGs = (n) => Number(n || 0).toLocaleString('es-PY');
// Menú de clasificación del comprobante/gasto (respuesta 1-7).
const FINANCE_MENU = { '1': 'EXPENSE', '2': 'INCOME', '3': 'EXPENSE_PENDING', '4': 'INCOME_PENDING', '5': 'LENT', '6': 'BORROWED' };
const FINANCE_LABEL = { EXPENSE: 'Gasto', INCOME: 'Ingreso', EXPENSE_PENDING: 'Gasto pendiente', INCOME_PENDING: 'Ingreso pendiente', LENT: 'Préstamo (me deben)', BORROWED: 'Préstamo (lo debo)', TRANSFER: 'Transferencia' };
const FINANCE_CARD_MENU = [
  '1️⃣ Gasto (pagué)', '2️⃣ Ingreso (cobré)', '3️⃣ Gasto pendiente', '4️⃣ Ingreso pendiente',
  '5️⃣ Presté (me deben)', '6️⃣ Me prestaron (lo debo)', '7️⃣ No registrar'
].join('\n');

// Importe en guaraníes desde texto: "150 mil", "2 millones", "150.000", "150000".
function parseAmountGs(text) {
  const t = ' ' + String(text || '').toLowerCase().replace(/[₲$]/g, ' ').replace(/gs?\.?/g, ' ') + ' ';
  let m = t.match(/(\d+(?:[.,]\d+)?)\s*(millones?|palos?|palo)\b/);
  if (m) return Math.round(parseFloat(m[1].replace('.', '').replace(',', '.')) * 1000000);
  m = t.match(/(\d+(?:[.,]\d+)?)\s*(mil|lucas?|luca|k)\b/);
  if (m) return Math.round(parseFloat(m[1].replace('.', '').replace(',', '.')) * 1000);
  m = t.match(/(\d[\d.]{2,})/);
  if (m) { const n = parseInt(m[1].replace(/\./g, ''), 10); if (n) return n; }
  m = t.match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

// --- Anti-loop: ids de mensajes que el propio asistente envió (no deben re-dispararlo) ---
const sentIds = new Map(); // waMessageId -> timestamp
function markSent(id) {
  if (!id) return;
  sentIds.set(id, Date.now());
  if (sentIds.size > 500) pruneSent();
}
function pruneSent() {
  const cutoff = Date.now() - 3 * 60 * 1000;
  for (const [id, ts] of sentIds) if (ts < cutoff) sentIds.delete(id);
}
function isEcho(id) {
  if (!id) return false;
  pruneSent();
  return sentIds.has(id);
}

const CATEGORY_LABEL = { MEETING: 'Reunión', MEDICATION: 'Medicación', TASK: 'Tarea', OTHER: 'Actividad' };
const CONFIRM_WORDS = new Set(['1', '1️⃣', 'si', 'sí', 'confirmar', 'confirmo', 'dale', 'ok', 'okay', 'listo', 'va', 'sip']);
const CANCEL_WORDS = new Set(['2', '2️⃣', 'no', 'cancelar', 'cancela', 'nada', 'nop']);

function normalize(text) {
  return String(text || '').trim().toLowerCase().replace(/[.!¡¿?]+$/g, '').trim();
}

const GREETINGS = /^(hola|holis|buenas|buen dia|buenos dias|buenas tardes|buenas noches|hey|hello|hi|que tal|como estas|como va)\b/i;
function isGreeting(norm) { return GREETINGS.test(norm) && norm.split(/\s+/).length <= 4; }
const WELCOME = [
  '👋 ¡Hola! Soy tu asistente personal de Niro. Escribime o mandame un audio/foto.',
  '',
  '🗓️ *Agenda:* «reunión con Diego mañana a las 10, avisame 15 min antes».',
  '💸 *Gastos:* «gasté 150 mil en combustible» o mandame la *foto del comprobante*.',
  '📊 *Consultas:* «¿cuánto gasté este mes?», «¿cuánto me deben?».'
].join('\n');

// --- Zona horaria: convierte una hora de pared de Paraguay a un Date (UTC) ---
function tzOffsetMinutes(date) {
  const dtf = new Intl.DateTimeFormat('en-US', {
    timeZone: TZ, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  const p = dtf.formatToParts(date).reduce((a, x) => { a[x.type] = x.value; return a; }, {});
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour === 24 ? 0 : +p.hour, +p.minute, +p.second);
  return (asUtc - date.getTime()) / 60000;
}
function zonedToUtc(y, mo, d, h, mi) {
  const guess = Date.UTC(y, mo - 1, d, h, mi, 0);
  const offset = tzOffsetMinutes(new Date(guess));
  return new Date(guess - offset * 60000);
}
function nowInTz() {
  const dtf = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, weekday: 'long', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const p = dtf.formatToParts(new Date()).reduce((a, x) => { a[x.type] = x.value; return a; }, {});
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday };
}
function formatWhen(date, allDay) {
  const opts = allDay
    ? { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long' }
    : { timeZone: TZ, weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', hour12: false };
  const s = new Intl.DateTimeFormat('es', opts).format(date);
  return allDay ? s : `${s} hs`;
}
function formatOffset(min) {
  if (!min || min <= 0) return 'a la hora';
  if (min % 1440 === 0) { const d = min / 1440; return `${d} día${d > 1 ? 's' : ''} antes`; }
  if (min % 60 === 0) { const h = min / 60; return `${h} hora${h > 1 ? 's' : ''} antes`; }
  return `${min} min antes`;
}

// --- Rango de fechas de un período (en horario de Paraguay) para las consultas ---
function dayStartUtc(y, mo, d) { return zonedToUtc(y, mo, d, 0, 0); }
function periodRange(period) {
  const ref = nowInTz();
  const [y, mo, d] = ref.date.split('-').map(Number);
  const todayStart = dayStartUtc(y, mo, d);
  const nextDay = new Date(todayStart.getTime() + 86400000);
  switch (period) {
    case 'hoy': return { from: todayStart, to: nextDay, label: 'hoy' };
    case 'ayer': return { from: new Date(todayStart.getTime() - 86400000), to: todayStart, label: 'ayer' };
    case 'semana': { const dow = (new Date(y, mo - 1, d).getDay() + 6) % 7; return { from: new Date(todayStart.getTime() - dow * 86400000), to: nextDay, label: 'esta semana' }; }
    case 'mes_pasado': return { from: dayStartUtc(mo === 1 ? y - 1 : y, mo === 1 ? 12 : mo - 1, 1), to: dayStartUtc(y, mo, 1), label: 'el mes pasado' };
    case 'anio': return { from: dayStartUtc(y, 1, 1), to: nextDay, label: 'este año' };
    case 'mes': default: return { from: dayStartUtc(y, mo, 1), to: nextDay, label: 'este mes' };
  }
}

// --- Router con IA: clasifica el mensaje en agenda | finance | query | none y extrae los datos ---
async function interpretText(text, organizationId, priorAgenda = {}) {
  const ref = nowInTz();
  const base = {
    title: priorAgenda.title || null, category: priorAgenda.category || null,
    date: priorAgenda.date || null, time: priorAgenda.time || null, allDay: priorAgenda.allDay || false,
    reminders: Array.isArray(priorAgenda.reminders) ? priorAgenda.reminders : [], location: priorAgenda.location || null
  };
  const system = [
    'Sos el asistente personal de Niro por WhatsApp (español de Paraguay, a veces audio). El usuario administra su AGENDA y sus FINANZAS, y hace CONSULTAS.',
    `AHORA en Paraguay (${TZ}): ${ref.weekday} ${ref.date} ${ref.time} (24h). Moneda: guaraníes (₲), enteros sin decimales.`,
    'Clasificá el mensaje en un dominio y devolvé SOLO un JSON válido (sin texto extra):',
    '{ "domain":"agenda"|"finance"|"query"|"none",',
    '  "agenda":{ "title":string,"category":"MEETING"|"MEDICATION"|"TASK"|"OTHER","date":"YYYY-MM-DD"|null,"time":"HH:MM"|null,"allDay":boolean,"reminders":number[],"location":string|null,"missing":"date"|"time"|null,"assistantMessage":string },',
    '  "finance":{ "type":"EXPENSE"|"INCOME"|null,"amount":number|null,"category":string|null,"counterparty":string|null,"date":"YYYY-MM-DD"|null,"concept":string|null },',
    '  "query":{ "metric":"gastos"|"ingresos"|"saldo"|"por_pagar"|"por_cobrar"|"me_deben","period":"hoy"|"ayer"|"semana"|"mes"|"mes_pasado"|"anio","category":string|null } }',
    '',
    'DOMINIOS:',
    '- "agenda": quiere agendar/recordar una reunión, turno, tarea o medicación con fecha/hora. Completá agenda{}.',
    '- "finance": registra un GASTO o INGRESO de dinero ("gasté 150 mil en combustible", "pagué el super 200.000", "cobré 2 millones"). amount en guaraníes ("150 mil"=150000, "2 millones"/"2 palos"=2000000, "150 lucas"=150000). type=EXPENSE si gastó/pagó, INCOME si cobró/ingresó.',
    '- "query": pregunta por sus números ("cuánto gasté este mes", "cuánto me deben", "qué tengo pendiente de pagar", "mi saldo"). Completá query{}.',
    '- "none": saludo, charla, o nada de lo anterior.',
    '',
    'REGLAS DE FECHA/HORA (para agenda y para la fecha de un gasto):',
    '- "hoy"=hoy, "mañana"=hoy+1, "ayer"=hoy-1, "pasado mañana"=hoy+2.',
    '- "de la mañana"=AM, "de la tarde/noche"=PM. "10 de la mañana"=10:00, "10 de la noche"=22:00. OJO: "mañana"(día) ≠ "de la mañana"(AM).',
    '- "el lunes.."=el próximo ese día. "en 2 horas"=ahora+2h. "y media"=:30.',
    '',
    'BORRADOR DE AGENDA en curso (si el dominio es agenda, combinalo y NO pierdas estos datos): ' + JSON.stringify(base),
    'Agenda: si falta fecha u hora poné "missing" y en "assistantMessage" una pregunta corta solo por lo que falta.',
    'Finance: la fecha por defecto es hoy si no se menciona; si no hay monto dejá amount null.'
  ].join('\n');
  const res = await niroAi.chatCompletion([
    { role: 'system', content: system },
    { role: 'user', content: String(text).slice(0, 1500) }
  ]);
  await recordAiUsage(organizationId, KINDS.CHAT, res.cost).catch(() => {});
  let raw = (res.content || '').trim();
  const a = raw.indexOf('{'); const b = raw.lastIndexOf('}');
  if (a === -1 || b === -1) return null;
  try { return JSON.parse(raw.slice(a, b + 1)); } catch { return null; }
}

// Extrae los datos de un comprobante ya pasado por OCR (texto).
async function extractReceipt(ocrText, organizationId) {
  const system = [
    'Extraé los datos de este comprobante/transferencia bancaria de Paraguay. Devolvé SOLO JSON:',
    '{ "amount":number|null, "counterparty":string|null, "date":"YYYY-MM-DD"|null, "bank":string|null, "reference":string|null, "concept":string|null }',
    'amount en guaraníes (entero, sin puntos). counterparty = beneficiario/comercio. reference = nro de operación. bank = entidad.',
    'Si un dato no aparece, poné null. No inventes.'
  ].join('\n');
  const res = await niroAi.chatCompletion([
    { role: 'system', content: system },
    { role: 'user', content: String(ocrText || '').slice(0, 2500) }
  ]);
  await recordAiUsage(organizationId, KINDS.CHAT, res.cost).catch(() => {});
  let raw = (res.content || '').trim();
  const a = raw.indexOf('{'); const b = raw.lastIndexOf('}');
  if (a === -1 || b === -1) return {};
  try { return JSON.parse(raw.slice(a, b + 1)); } catch { return {}; }
}

// Resuelve el instante de inicio a partir de date/time (o null si todavía falta algún dato).
function buildStart(ev) {
  if (!ev.date) return null;
  const [y, mo, d] = String(ev.date).split('-').map(Number);
  if (!y || !mo || !d) return null;
  if (ev.allDay) return { date: zonedToUtc(y, mo, d, 9, 0), allDay: true }; // evento de todo el día → aviso a las 9
  if (!ev.time) return null; // hay fecha pero falta la hora → se pregunta
  const [h, mi] = String(ev.time).split(':').map(Number);
  return { date: zonedToUtc(y, mo, d, h || 0, mi || 0), allDay: false };
}

// Normaliza la salida de la IA a los campos del borrador.
function normalizeEvent(parsed) {
  return {
    title: (parsed.title && String(parsed.title).trim()) || 'Actividad',
    category: ['MEETING', 'MEDICATION', 'TASK', 'OTHER'].includes(parsed.category) ? parsed.category : 'OTHER',
    date: parsed.date || null,
    time: parsed.time || null,
    allDay: !!parsed.allDay,
    location: parsed.location || null,
    reminders: Array.isArray(parsed.reminders) && parsed.reminders.length
      ? parsed.reminders.map((n) => Math.max(0, Math.round(Number(n) || 0))).filter((n) => Number.isFinite(n))
      : []
  };
}

async function deliver(sessionKey, phone, text) {
  try {
    const id = await require('./whatsapp').sendText(sessionKey, phone, text);
    markSent(id);
    return id;
  } catch (err) {
    console.error('[personalAssistant] sendText falló:', err.message || err);
    return null;
  }
}

async function confirmDraft(draft, { sessionKey, phone }) {
  const p = draft.payload || {};
  const startAt = new Date(p.startAtISO);
  const reminders = Array.isArray(p.reminders) && p.reminders.length ? p.reminders : [DEFAULT_REMINDER_MIN];
  const reminderRows = require('./agendaReminders').buildEventReminders(draft.organizationId, startAt, !!p.allDay, reminders, phone);
  await prisma.calendarEvent.create({
    data: {
      organizationId: draft.organizationId,
      title: p.title || 'Actividad',
      category: p.category || 'OTHER',
      startAt,
      allDay: !!p.allDay,
      location: p.location || null,
      status: 'SCHEDULED',
      source: 'ASSISTANT',
      reminders: reminderRows.length ? { create: reminderRows } : undefined
    }
  });
  await prisma.assistantDraft.delete({ where: { id: draft.id } }).catch(() => {});
  const whenTxt = formatWhen(startAt, p.allDay);
  const avisoTxt = reminderRows.length
    ? `🔔 Te aviso ${formatOffset(reminderRows[0].offsetMinutes)} por WhatsApp.`
    : '🔔 (El aviso no se programó porque la fecha ya está muy cerca o pasó.)';
  await deliver(sessionKey, phone, `✅ Agendado: ${p.title}\n📅 ${whenTxt}\n${avisoTxt}`);
}

async function saveDraft(conversation, organizationId, kind, payload, messageId) {
  await prisma.assistantDraft.upsert({
    where: { conversationId: conversation.id },
    create: { organizationId, conversationId: conversation.id, kind, payload, sourceMessageId: messageId || null, expiresAt: new Date(Date.now() + DRAFT_TTL_MS) },
    update: { kind, payload, sourceMessageId: messageId || null, expiresAt: new Date(Date.now() + DRAFT_TTL_MS) }
  });
}
async function deleteDraft(id) { await prisma.assistantDraft.delete({ where: { id } }).catch(() => {}); }
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

// --- AGENDA: completa el evento (slot-filling) → tarjeta de confirmación o pregunta lo que falta ---
async function routeAgenda(parsed, { organizationId, conversation, phone, sessionKey, message }) {
  const ev = normalizeEvent(parsed);
  const start = buildStart(ev);
  if (!start) {
    await saveDraft(conversation, organizationId, 'AGENDA', { ...ev, awaitingConfirm: false }, message?.id);
    const needTime = ev.date && !ev.allDay && !ev.time;
    const ask = parsed.assistantMessage || (needTime || parsed.missing === 'time' ? `¿A qué hora es «${ev.title}»?` : `¿Para qué día es «${ev.title}»?`);
    await deliver(sessionKey, phone, `🗓️ ${ask}`);
    return;
  }
  const reminders = ev.reminders.length ? ev.reminders : [DEFAULT_REMINDER_MIN];
  const complete = { title: ev.title, category: ev.category, date: ev.date, time: ev.time, startAtISO: start.date.toISOString(), allDay: start.allDay, location: ev.location, reminders, awaitingConfirm: true };
  await saveDraft(conversation, organizationId, 'AGENDA', complete, message?.id);
  const card = [
    '📌 ¿Agendo esto?',
    `🗓️ ${complete.title}`,
    `📂 ${CATEGORY_LABEL[complete.category]}`,
    `📅 ${formatWhen(start.date, start.allDay)}`,
    `🔔 Aviso: ${formatOffset(reminders[0])}`,
    complete.location ? `📍 ${complete.location}` : null,
    '',
    '1️⃣ Confirmar · 2️⃣ Cancelar'
  ].filter((l) => l !== null).join('\n');
  await deliver(sessionKey, phone, card);
}

// --- FINANZAS ---
function buildFinanceCard(p, fromReceipt) {
  const lines = [fromReceipt ? '🧾 Leí tu comprobante:' : '💸 Anoté esto:'];
  if (p.bank) lines.push(`🏦 ${p.bank}`);
  if (p.counterparty) lines.push(`👤 ${p.counterparty}`);
  lines.push(`💰 ₲ ${p.amount ? fmtGs(p.amount) : '—'}`);
  if (p.concept) lines.push(`📝 ${p.concept}`);
  if (p.reference) lines.push(`#️⃣ Op: ${p.reference}`);
  lines.push('', '¿Qué registro es? Respondé el número:', FINANCE_CARD_MENU);
  return lines.join('\n');
}

function financeOkMsg(type, p, extra) {
  const lines = [`✅ Registrado: ${FINANCE_LABEL[type]} · ₲ ${fmtGs(p.amount)}`];
  if (p.counterparty) lines.push(`👤 ${p.counterparty}`);
  if (extra.dueAt) lines.push(`📅 Vence: ${new Intl.DateTimeFormat('es', { timeZone: TZ, day: 'numeric', month: 'long' }).format(new Date(extra.dueAt))}`);
  if (extra.installments) lines.push(`💳 ${extra.installments} cuota${extra.installments > 1 ? 's' : ''}`);
  if (extra.dueAt) lines.push('🔔 Te aviso 1 día antes y el día del vencimiento.');
  lines.push('', '📋 Lo ves en *Movimientos* en el panel.');
  return lines.join('\n');
}

function ymdToIso(ymd, hour = 12) {
  if (!ymd) return undefined;
  const [y, mo, d] = String(ymd).split('-').map(Number);
  if (!y || !mo || !d) return undefined;
  return zonedToUtc(y, mo, d, hour, 0).toISOString();
}

async function createFinanceFromDraft(p, type, extra, organizationId, targetPhone = null) {
  return finance.createMovement(organizationId, {
    type,
    amount: p.amount,
    counterparty: p.counterparty || null,
    category: p.category || null,
    occurredAt: ymdToIso(p.date),
    dueAt: extra.dueAt || null,
    installments: extra.installments || null,
    description: p.concept || null,
    reference: p.reference || null,
    bank: p.bank || null,
    rawText: p.rawText || null,
    receiptAttachmentId: p.attachmentId || null
  }, { source: 'assistant', targetPhone });
}

// Fecha de vencimiento + cuotas, desde la respuesta del usuario a un pendiente/préstamo.
async function parseDueFollowup(text, organizationId) {
  const n = normalize(text);
  if (/^(sin fecha|no|ninguna|nada|no se|no s[eé]|despu[eé]s|luego)$/.test(n)) return { none: true };
  const ref = nowInTz();
  const system = [
    `Hoy en Paraguay es ${ref.date}. Del texto, extraé la fecha de vencimiento y la cantidad de cuotas.`,
    'Resolvé "hoy", "mañana", "el 5 de noviembre", "fin de mes", etc. Devolvé SOLO JSON: { "date":"YYYY-MM-DD"|null, "installments":number|null }.'
  ].join('\n');
  const res = await niroAi.chatCompletion([{ role: 'system', content: system }, { role: 'user', content: String(text).slice(0, 300) }]);
  await recordAiUsage(organizationId, KINDS.CHAT, res.cost).catch(() => {});
  let raw = (res.content || '').trim(); const a = raw.indexOf('{'); const b = raw.lastIndexOf('}');
  if (a === -1 || b === -1) return {};
  try { return JSON.parse(raw.slice(a, b + 1)); } catch { return {}; }
}

async function handleFinanceImage({ organizationId, conversation, phone, sessionKey, message, mediaBuffer, mediaMime }) {
  await deliver(sessionKey, phone, '🔎 Leyendo tu comprobante…');
  let ocr = '';
  try {
    const vis = await niroAi.visionExtract(mediaBuffer, `${message?.id || 'comprobante'}.jpg`, mediaMime || 'image/jpeg', { mode: 'text' });
    await recordAiUsage(organizationId, KINDS.VISION, vis.cost).catch(() => {});
    ocr = vis.text || '';
  } catch (err) {
    console.error('[personalAssistant] OCR falló:', err.message || err);
    await deliver(sessionKey, phone, 'No pude leer el comprobante. Probá con una foto más nítida.');
    return;
  }
  const data = await extractReceipt(ocr, organizationId).catch(() => ({}));
  if (data && data.reference) {
    const dup = await prisma.financeMovement.findFirst({ where: { organizationId, reference: String(data.reference) } }).catch(() => null);
    if (dup) { await deliver(sessionKey, phone, `⚠️ Ese comprobante (operación ${data.reference}) ya lo tenés registrado.`); return; }
  }
  const payload = {
    stage: 'await_type', amount: data.amount || null, counterparty: data.counterparty || null, category: null,
    date: data.date || null, bank: data.bank || null, reference: data.reference ? String(data.reference) : null,
    concept: data.concept || null, attachmentId: message?.attachment?.id || null, rawText: (ocr || '').slice(0, 2000)
  };
  await saveDraft(conversation, organizationId, 'FINANCE', payload, message?.id);
  await deliver(sessionKey, phone, buildFinanceCard(payload, true));
}

async function routeFinanceText(fin, { organizationId, conversation, phone, sessionKey, message }) {
  const payload = {
    stage: 'await_type', amount: fin.amount || null, counterparty: fin.counterparty || null, category: fin.category || null,
    date: fin.date || null, bank: null, reference: null, concept: fin.concept || null, attachmentId: null, rawText: null
  };
  if (!payload.amount) {
    payload.stage = 'await_amount';
    await saveDraft(conversation, organizationId, 'FINANCE', payload, message?.id);
    await deliver(sessionKey, phone, '💸 ¿De cuánto es? Decime el monto (ej «150 mil»).');
    return;
  }
  await saveDraft(conversation, organizationId, 'FINANCE', payload, message?.id);
  await deliver(sessionKey, phone, buildFinanceCard(payload, false));
}

async function handleFinanceDraftReply(draft, { text, norm, organizationId, conversation, phone, sessionKey, message }) {
  const p = draft.payload || {};
  if (p.stage === 'await_amount') {
    if (CANCEL_WORDS.has(norm)) { await deleteDraft(draft.id); await deliver(sessionKey, phone, '❌ Listo, no registré nada.'); return; }
    const amt = parseAmountGs(text);
    if (!amt) { await deliver(sessionKey, phone, '¿De cuánto es? Decime el monto (ej «150 mil»).'); return; }
    p.amount = amt; p.stage = 'await_type';
    await saveDraft(conversation, organizationId, 'FINANCE', p, message?.id);
    await deliver(sessionKey, phone, buildFinanceCard(p, false));
    return;
  }
  if (p.stage === 'await_type') {
    if (norm === '7' || norm === '7️⃣' || CANCEL_WORDS.has(norm)) { await deleteDraft(draft.id); await deliver(sessionKey, phone, '❌ Listo, no registré nada.'); return; }
    const type = FINANCE_MENU[norm];
    if (!type) { await deliver(sessionKey, phone, 'Respondé con un número del 1 al 7 👇\n' + FINANCE_CARD_MENU); return; }
    if (!p.amount) { p.stage = 'await_amount'; await saveDraft(conversation, organizationId, 'FINANCE', p, message?.id); await deliver(sessionKey, phone, '💸 ¿De cuánto es? Decime el monto.'); return; }
    if (type === 'EXPENSE' || type === 'INCOME') {
      await createFinanceFromDraft(p, type, {}, organizationId);
      await deleteDraft(draft.id);
      await deliver(sessionKey, phone, financeOkMsg(type, p, {}));
      return;
    }
    p.type = type; p.stage = 'await_due';
    await saveDraft(conversation, organizationId, 'FINANCE', p, message?.id);
    const ask = (type === 'LENT' || type === 'BORROWED')
      ? '📅 ¿Para qué fecha tiene que devolverse? (y cuántas cuotas, si aplica). Podés decir «sin fecha».'
      : '📅 ¿Para qué fecha vence? (y cuántas cuotas, si aplica). Podés decir «sin fecha».';
    await deliver(sessionKey, phone, ask);
    return;
  }
  if (p.stage === 'await_due') {
    const due = await parseDueFollowup(text, organizationId).catch(() => ({}));
    const dueAt = due && due.date ? ymdToIso(due.date) : null;
    const installments = due && due.installments ? Math.max(1, Math.round(Number(due.installments))) : null;
    await createFinanceFromDraft(p, p.type, { dueAt, installments }, organizationId, phone);
    await deleteDraft(draft.id);
    await deliver(sessionKey, phone, financeOkMsg(p.type, p, { dueAt, installments }));
    return;
  }
  await deleteDraft(draft.id);
}

async function routeQuery(q, { organizationId, phone, sessionKey }) {
  const { from, to, label } = periodRange(q.period || 'mes');
  const bal = await finance.computeBalance(organizationId, from, to);
  let msg;
  switch (q.metric) {
    case 'ingresos': msg = `📈 ${cap(label)} ingresaste ₲ ${fmtGs(bal.ingresos)}.`; break;
    case 'por_pagar': msg = `📌 ${cap(label)} tenés ₲ ${fmtGs(bal.porPagar)} en gastos pendientes de pago.`; break;
    case 'por_cobrar': msg = `📌 ${cap(label)} tenés ₲ ${fmtGs(bal.porCobrar)} pendientes de cobro.`; break;
    case 'me_deben': msg = `🤝 Te deben ₲ ${fmtGs(bal.meDeben)} (préstamos que hiciste, ${label}).`; break;
    case 'saldo': msg = `📊 ${cap(label)}:\n📈 Ingresos: ₲ ${fmtGs(bal.ingresos)}\n📉 Gastos: ₲ ${fmtGs(bal.gastos)}\n💰 Saldo neto: ₲ ${fmtGs(bal.saldoNeto)}`; break;
    case 'gastos':
    default:
      if (q.category) {
        const cats = await finance.expensesByCategory(organizationId, from, to);
        const hit = cats.find((c) => c.category.toLowerCase().includes(String(q.category).toLowerCase()));
        msg = hit ? `💸 ${cap(label)} gastaste ₲ ${fmtGs(hit.total)} en ${hit.category}.` : `No tengo gastos registrados en «${q.category}» ${label}.`;
      } else {
        msg = `💸 ${cap(label)} gastaste ₲ ${fmtGs(bal.gastos)}.`;
      }
  }
  await deliver(sessionKey, phone, msg);
}

// Punto de entrada: un mensaje que el dueño se mandó a sí mismo. Enruta entre agenda, finanzas y consultas.
async function handleSelfMessage({ organizationId, conversation, phone, sessionKey, message, mediaKind = null, mediaBuffer = null, mediaMime = null }) {
  if (!niroAi.isConfigured()) return;
  const ctx = { organizationId, conversation, phone, sessionKey, message };

  // Borrador activo (uno por conversación).
  const draft = await prisma.assistantDraft.findUnique({ where: { conversationId: conversation.id } }).catch(() => null);
  const activeDraft = draft && new Date(draft.expiresAt).getTime() > Date.now() ? draft : null;
  if (draft && !activeDraft) await deleteDraft(draft.id);

  // Imagen → comprobante de gasto (finanzas).
  if (mediaKind === 'image' && mediaBuffer) { await handleFinanceImage({ ...ctx, mediaBuffer, mediaMime }); return; }

  // Texto, o transcripción del audio.
  let text = (message && message.content) ? String(message.content) : '';
  if (mediaKind === 'audio' && mediaBuffer) {
    try {
      const tr = await niroAi.transcribeAudio(mediaBuffer, message?.id ? `${message.id}.ogg` : 'nota.ogg', mediaMime || 'audio/ogg');
      await recordAiUsage(organizationId, KINDS.TRANSCRIPTION, tr.cost).catch(() => {});
      if (tr.text) text = tr.text;
    } catch (err) { console.error('[personalAssistant] transcripción falló:', err.message || err); }
  }
  text = text.trim();
  if (!text) return;
  const norm = normalize(text);

  // Borrador de FINANZAS en curso (selección 1-7, monto o vencimiento).
  if (activeDraft && activeDraft.kind === 'FINANCE') { await handleFinanceDraftReply(activeDraft, { ...ctx, text, norm }); return; }

  // Saludo cordial (sin borrador).
  if (!activeDraft && isGreeting(norm)) { await deliver(sessionKey, phone, WELCOME); return; }

  // Borrador de AGENDA con tarjeta mostrada → 1/2.
  const agendaPayload = activeDraft && activeDraft.kind === 'AGENDA' ? (activeDraft.payload || {}) : {};
  if (activeDraft && activeDraft.kind === 'AGENDA' && agendaPayload.awaitingConfirm) {
    if (CONFIRM_WORDS.has(norm)) { await confirmDraft(activeDraft, { sessionKey, phone }); return; }
    if (CANCEL_WORDS.has(norm)) { await deleteDraft(activeDraft.id); await deliver(sessionKey, phone, '❌ Listo, no agendé nada.'); return; }
  }

  // Interpretar con IA: agenda | finance | query | none.
  let r;
  try { r = await interpretText(text, organizationId, agendaPayload); } catch (err) { console.error('[personalAssistant] IA falló:', err.message || err); return; }
  if (!r || !r.domain) return;
  if (r.domain === 'agenda') { await routeAgenda(r.agenda || {}, ctx); return; }
  if (r.domain === 'finance') { await routeFinanceText(r.finance || {}, ctx); return; }
  if (r.domain === 'query') { await routeQuery(r.query || {}, ctx); return; }
  // none → silencio
}

module.exports = { handleSelfMessage, isEcho, markSent };
