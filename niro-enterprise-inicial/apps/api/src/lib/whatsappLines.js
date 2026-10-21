const { prisma } = require('./prisma');

// Multicanal de WhatsApp — helpers de la línea por defecto (fase 1).
//
// Hasta el multicanal había exactamente una sesión por organización, en SESSION_ROOT/<organizationId>.
// La línea "por defecto" conserva ese mismo identificador (id = sessionKey = organizationId) para que la
// carpeta de sesión y el caso de una sola línea sigan EXACTAMENTE igual. La migración ya crea esta línea
// para las organizaciones existentes; estos helpers la garantizan para las que se creen o habiliten después,
// de forma idempotente, sin tocar la ingesta ni el envío (que en esta fase siguen trabajando por organizationId).

const DEFAULT_LINE_NAME = 'WhatsApp';

// La carpeta de sesión de Baileys de la línea por defecto es la de siempre: la propia organización.
function defaultSessionKey(organizationId) {
  return organizationId;
}

// Devuelve la línea por defecto de la organización, creándola si todavía no existe (idempotente).
// Usa id = organizationId para que coincida con la sesión histórica y con lo que crea la migración.
async function getOrCreateDefaultLine(organizationId) {
  const existing = await prisma.whatsappLine.findFirst({ where: { organizationId, isDefault: true } });
  if (existing) return existing;
  const sessionKey = defaultSessionKey(organizationId);
  // upsert por id: si por una carrera otro proceso ya la creó, no falla ni duplica.
  return prisma.whatsappLine.upsert({
    where: { id: organizationId },
    update: {},
    create: { id: organizationId, organizationId, name: DEFAULT_LINE_NAME, sessionKey, position: 0, isDefault: true }
  });
}

// Garantiza una línea por defecto para toda organización con WhatsApp habilitado que no tenga ninguna línea.
// Refleja el INSERT de la migración; sirve como red de seguridad y para entornos donde la migración no corrió.
// Devuelve cuántas se crearon.
async function backfillDefaultLines() {
  const orgs = await prisma.organization.findMany({
    where: { whatsappEnabled: true, whatsappLines: { none: {} } },
    select: { id: true }
  });
  let created = 0;
  for (const org of orgs) {
    await getOrCreateDefaultLine(org.id);
    created += 1;
  }
  return created;
}

// Líneas de la organización, en orden de presentación.
function listLines(organizationId) {
  return prisma.whatsappLine.findMany({ where: { organizationId }, orderBy: [{ isDefault: 'desc' }, { position: 'asc' }, { createdAt: 'asc' }] });
}

function getLine(organizationId, lineId) {
  return prisma.whatsappLine.findFirst({ where: { id: lineId, organizationId } });
}

// Resuelve el contexto de una carpeta de sesión (sessionKey) a { organizationId, lineId, isDefault }.
// Lo usa whatsapp.js para separar la identidad de la sesión del scope de datos.
function lineForSessionKey(sessionKey) {
  return prisma.whatsappLine.findUnique({ where: { sessionKey } });
}

// Crea una línea NUEVA (no la por defecto): id propio = sessionKey (carpeta de sesión propia). No valida el tope:
// eso lo hace la ruta con billing.assertCanAddLine antes de llamar, para dar el mensaje correcto.
async function createLine(organizationId, { name } = {}) {
  const count = await prisma.whatsappLine.count({ where: { organizationId } });
  const id = require('crypto').randomUUID().replace(/-/g, '');
  const clean = String(name || '').trim().slice(0, 40) || `WhatsApp ${count + 1}`;
  return prisma.whatsappLine.create({
    data: { id, organizationId, name: clean, sessionKey: id, position: count, isDefault: false }
  });
}

// Renombra una línea (nombre visible en el dashboard y arriba del chat).
async function renameLine(organizationId, lineId, name) {
  const clean = String(name || '').trim().slice(0, 40);
  if (!clean) { const e = new Error('El nombre no puede estar vacío'); e.status = 400; throw e; }
  const line = await getLine(organizationId, lineId);
  if (!line) { const e = new Error('Línea no encontrada'); e.status = 404; throw e; }
  return prisma.whatsappLine.update({ where: { id: line.id }, data: { name: clean } });
}

// Guarda el número/estado conocido al conectar, para mostrarlos en la lista aunque luego la línea esté offline.
async function markLineConnected(sessionKey, { phone } = {}) {
  try { await prisma.whatsappLine.update({ where: { sessionKey }, data: { phone: phone || undefined } }); }
  catch { /* línea borrada o inexistente: no es crítico */ }
}

module.exports = {
  DEFAULT_LINE_NAME, defaultSessionKey, getOrCreateDefaultLine, backfillDefaultLines,
  listLines, getLine, lineForSessionKey, createLine, renameLine, markLineConnected
};
