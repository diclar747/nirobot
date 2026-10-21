// Importar contactos al directorio: una lista pegada o un archivo (.csv, .txt o Excel .xlsx), con una persona por
// línea o fila ("número" o "número, nombre", en cualquier orden). Los números se guardan siempre completos, con el
// código de país: 0985768793, 985768793 y 595985768793 terminan los tres como 595985768793 (ver smsText).
// Opcionalmente se les pone una etiqueta y se los ubica en una etapa del CRM. Importar NUNCA envía mensajes ni avisos.
const zlib = require('zlib');
const { prisma } = require('./prisma');
const { HttpError } = require('./errors');
const smsText = require('./smsText');
const { realName } = require('./campaignVariables');
const crmBoards = require('./crmBoards');
const crmSegments = require('./crmSegments');

const MAX_ROWS = 10000;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_UNZIPPED = 60 * 1024 * 1024;
const chunk = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

// ---------------------------------------------------------------- Excel (.xlsx) sin dependencias
// Un .xlsx es un ZIP con XML adentro. Alcanza con leer la primera hoja y la tabla de textos compartidos.
const BAD_XLSX = 'No se pudo leer el Excel. Guardalo como .xlsx (o como .csv) y volvé a subirlo.';

function zipEntries(buffer) {
  let end = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 66000); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  }
  if (end < 0) throw new HttpError(400, BAD_XLSX);
  const total = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = new Map();
  for (let n = 0; n < total && offset + 46 <= buffer.length; n += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const nameLength = buffer.readUInt16LE(offset + 28);
    entries.set(buffer.toString('utf8', offset + 46, offset + 46 + nameLength), {
      method: buffer.readUInt16LE(offset + 10), compressedSize: buffer.readUInt32LE(offset + 20), localOffset: buffer.readUInt32LE(offset + 42)
    });
    offset += 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32);
  }
  return entries;
}

function zipRead(buffer, entry) {
  const at = entry.localOffset;
  if (at + 30 > buffer.length || buffer.readUInt32LE(at) !== 0x04034b50) throw new HttpError(400, BAD_XLSX);
  const start = at + 30 + buffer.readUInt16LE(at + 26) + buffer.readUInt16LE(at + 28);
  const data = buffer.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return data.toString('utf8');
  if (entry.method !== 8) throw new HttpError(400, BAD_XLSX);
  try {
    return zlib.inflateRawSync(data, { maxOutputLength: MAX_UNZIPPED }).toString('utf8');
  } catch {
    throw new HttpError(400, BAD_XLSX);
  }
}

const unescapeXml = (text) => text
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
  .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
  .replace(/&amp;/g, '&');
const textRuns = (xml) => [...xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((m) => unescapeXml(m[1])).join('');
const columnIndex = (letters) => [...letters].reduce((total, ch) => total * 26 + (ch.charCodeAt(0) - 64), 0) - 1;

function xlsxRows(buffer) {
  const entries = zipEntries(buffer);
  const sheet = [...entries.keys()].filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))[0];
  if (!sheet) throw new HttpError(400, BAD_XLSX);
  const strings = entries.has('xl/sharedStrings.xml')
    ? [...zipRead(buffer, entries.get('xl/sharedStrings.xml')).matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)].map((m) => textRuns(m[1].replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')))
    : [];
  const rows = [];
  for (const row of zipRead(buffer, entries.get(sheet)).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = [];
    for (const cell of row[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cell[1];
      const body = cell[2] || '';
      const type = (/\bt="([^"]+)"/.exec(attrs) || [])[1] || 'n';
      const ref = (/\br="([A-Z]+)\d+"/.exec(attrs) || [])[1];
      const raw = (/<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body) || [])[1];
      let value = type === 'inlineStr' ? textRuns(body) : raw === undefined ? '' : type === 's' ? strings[Number(raw)] || '' : unescapeXml(raw);
      // Excel guarda los teléfonos escritos como número: 5.95985768793E11 o 595985768793.0
      if (type === 'n' && /^-?\d+(\.\d+)?e[+-]?\d+$/i.test(value)) value = Number(value).toFixed(0);
      else if (type === 'n') value = value.replace(/\.0+$/, '');
      cells[ref ? columnIndex(ref) : cells.length] = value.trim();
    }
    if (cells.some(Boolean)) rows.push(Array.from(cells, (value) => value || ''));
    if (rows.length > MAX_ROWS + 5) break;
  }
  return rows;
}

// Texto "una persona por línea" a partir de lo que subió el usuario (el mismo formato que una lista pegada).
function textFromFile(buffer, fileName = '') {
  if (!buffer || !buffer.length) throw new HttpError(400, 'El archivo está vacío.');
  if (buffer.length > MAX_FILE_BYTES) throw new HttpError(400, 'El archivo es demasiado grande (máximo 8 MB).');
  if (buffer.length >= 4 && buffer.readUInt32LE(0) === 0x04034b50) {
    return xlsxRows(buffer).map((cells) => cells.map((cell) => cell.replace(/[,;\t\r\n]+/g, ' ')).join(',')).join('\n');
  }
  if (buffer.length >= 8 && buffer.readUInt32BE(0) === 0xd0cf11e0) {
    throw new HttpError(400, 'Ese archivo es un Excel antiguo (.xls). Abrilo y guardalo como .xlsx o como .csv para importarlo.');
  }
  if (/\.(xlsx?|ods)$/i.test(fileName)) throw new HttpError(400, BAD_XLSX);
  // CSV de Excel en español suele venir en Windows-1252: si no es UTF-8 válido, se lee así.
  const utf8 = buffer.toString('utf8');
  return utf8.includes('�') ? buffer.toString('latin1') : utf8;
}

// ---------------------------------------------------------------- Vista previa y carga
async function existingByPhone(organizationId, phones) {
  const found = new Map();
  for (const part of chunk(phones, 5000)) {
    const rows = await prisma.contact.findMany({ where: { organizationId, phone: { in: part } }, select: { id: true, phone: true, name: true, tags: true }, orderBy: { createdAt: 'asc' } });
    for (const row of rows) if (!found.has(row.phone)) found.set(row.phone, row); // si el número está repetido en la base, manda el más antiguo
  }
  return found;
}

// Lee la lista y dice qué se va a importar, sin guardar nada.
async function preview(organizationId, text) {
  const rows = smsText.parseRecipientList(String(text || '').slice(0, 3_000_000), { max: MAX_ROWS, allowInternational: true });
  const valid = rows.filter((row) => row.valid);
  const known = await existingByPhone(organizationId, valid.map((row) => row.phone));
  const existing = valid.filter((row) => known.has(row.phone)).length;
  return {
    rows: rows.slice(0, 300).map((row) => ({ line: row.line, raw: String(row.raw).slice(0, 160), name: realName(row.name) || null, phone: row.phone, valid: row.valid, reason: row.reason, exists: row.valid && known.has(row.phone) })),
    recipients: valid.map((row) => ({ phone: row.phone, name: realName(row.name) || null })),
    summary: {
      total: rows.length, valid: valid.length, existing, fresh: valid.length - existing,
      duplicates: rows.filter((row) => row.reason === 'Número repetido').length,
      invalid: rows.filter((row) => !row.valid && row.reason !== 'Número repetido').length,
      truncated: rows.length >= MAX_ROWS
    }
  };
}

// Etiquetas limpias y sin repetir (sin distinguir mayúsculas: «VIP» y «vip» son la misma).
function cleanTags(tags) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(tags) ? tags : []) {
    const tag = String(raw || '').replace(/\s+/g, ' ').trim().slice(0, 30);
    if (!tag || seen.has(tag.toLowerCase())) continue;
    seen.add(tag.toLowerCase());
    out.push(tag);
  }
  return out.slice(0, 10);
}

// Ubica los contactos en una etapa de un tablero propio: crea su tarjeta, o (solo si se pidió) mueve la que tenían.
async function placeOnBoard(organizationId, segment, contactIds, { moveExisting, actorUserId }) {
  const cards = await prisma.crmCard.findMany({ where: { organizationId, boardId: segment.boardId, archivedAt: null, contactId: { in: contactIds } }, select: { id: true, contactId: true, stageId: true }, orderBy: { updatedAt: 'desc' } });
  const cardOf = new Map();
  for (const card of cards) if (!cardOf.has(card.contactId)) cardOf.set(card.contactId, card);
  const missing = contactIds.filter((id) => !cardOf.has(id));
  const chats = new Map();
  for (const part of chunk(missing, 5000)) {
    const rows = await prisma.conversation.findMany({ where: { organizationId, contactId: { in: part } }, select: { id: true, contactId: true }, orderBy: { updatedAt: 'desc' } });
    for (const row of rows) if (!chats.has(row.contactId)) chats.set(row.contactId, row.id);
  }
  for (const part of chunk(missing, 1000)) {
    await prisma.crmCard.createMany({ data: part.map((contactId) => ({ organizationId, boardId: segment.boardId, stageId: segment.stageId, contactId, conversationId: chats.get(contactId) || null, createdByUserId: actorUserId || null })) });
  }
  const elsewhere = [...cardOf.values()].filter((card) => card.stageId !== segment.stageId);
  let moved = 0;
  if (moveExisting && elsewhere.length) {
    moved = (await prisma.crmCard.updateMany({ where: { id: { in: elsewhere.map((card) => card.id) } }, data: { stageId: segment.stageId, stageEnteredAt: new Date() } })).count;
  }
  return { created: missing.length, moved, kept: cardOf.size - moved };
}

// Ubica los contactos en una etapa del embudo de ventas (sus tarjetas son las conversaciones).
async function placeOnFunnel(organizationId, segment, contactIds, { moveExisting }) {
  const target = crmBoards.FUNNEL_STAGES.find((stage) => stage.key === segment.systemKey);
  if (!target) throw new HttpError(400, 'Etapa del CRM inválida');
  const latest = new Map();
  for (const part of chunk(contactIds, 5000)) {
    const rows = await prisma.conversation.findMany({ where: { organizationId, contactId: { in: part }, channel: 'whatsapp' }, select: { id: true, contactId: true, tags: true, status: true, crmArchivedAt: true, updatedAt: true }, orderBy: { updatedAt: 'desc' } });
    for (const row of rows) if (!latest.has(row.contactId)) latest.set(row.contactId, row);
  }
  const missing = contactIds.filter((id) => !latest.has(id));
  if (missing.length) {
    // Los chats nuevos quedan DESPUÉS de los que ya tienen actividad: importar no puede tapar la bandeja con chats
    // vacíos. Suben solos cuando se les escribe o cuando el contacto escribe.
    const oldest = await prisma.conversation.findFirst({ where: { organizationId }, orderBy: { updatedAt: 'asc' }, select: { updatedAt: true } });
    const updatedAt = oldest ? new Date(oldest.updatedAt.getTime() - 1000) : new Date();
    for (const part of chunk(missing, 1000)) {
      await prisma.conversation.createMany({ data: part.map((contactId) => ({ organizationId, contactId, channel: 'whatsapp', status: target.status || 'OPEN', tags: [target.tag], updatedAt })) });
    }
  }
  // Los que ya estaban en el embudo conservan su etapa, salvo que se pida cambiarla. Los que habían salido del
  // tablero («Limpiar tablero») vuelven a entrar en la etapa elegida.
  const toMove = [...latest.values()].filter((row) => (row.crmArchivedAt || moveExisting) && (row.crmArchivedAt || crmBoards.deriveFunnelStage(row) !== target.key));
  for (const part of chunk(toMove, 100)) {
    await prisma.$transaction(part.map((row) => prisma.conversation.update({
      where: { id: row.id },
      // updatedAt se deja como estaba: cambiar la etapa en bloque no reordena la bandeja.
      data: { tags: [...row.tags.filter((tag) => !crmSegments.isStageTag(tag)), target.tag], crmArchivedAt: null, updatedAt: row.updatedAt, ...(target.status ? { status: target.status } : {}) }
    })));
  }
  return { created: missing.length, moved: toMove.length, kept: latest.size - toMove.length };
}

// Guarda la lista: crea los contactos que faltan, completa nombre y etiquetas de los que ya estaban y, si se eligió
// una etapa, los ubica en el CRM. No envía nada a nadie.
async function run(organizationId, { recipients = [], tags = [], segment = null, moveExisting = false }, actor = null) {
  const byPhone = new Map();
  for (const item of recipients.slice(0, MAX_ROWS)) {
    const phone = smsText.normalizePyPhone(item && item.phone) || smsText.internationalPhone(item && item.phone);
    if (!phone) continue;
    const name = realName(item.name) ? String(item.name).trim().slice(0, 120) : null;
    if (!byPhone.has(phone) || (!byPhone.get(phone) && name)) byPhone.set(phone, name);
  }
  if (byPhone.size === 0) throw new HttpError(400, 'No hay ningún número válido para importar. Usá un número por línea, por ejemplo 0985768793, Juan');
  const labels = cleanTags(tags);
  const stage = segment ? (await crmSegments.listSegments(organizationId)).find((item) => item.id === segment) : null;
  if (segment && !stage) throw new HttpError(400, 'Esa etapa del CRM ya no existe. Actualizá la página y elegila de nuevo.');

  const phones = [...byPhone.keys()];
  const before = await existingByPhone(organizationId, phones);
  const missing = phones.filter((phone) => !before.has(phone));
  for (const part of chunk(missing, 1000)) {
    await prisma.contact.createMany({ data: part.map((phone) => ({ organizationId, phone, name: byPhone.get(phone) || null, tags: labels })) });
  }
  // Los que ya existían: se completa el nombre si no tenían (nunca se pisa uno cargado) y se suman las etiquetas.
  const updates = [];
  for (const contact of before.values()) {
    const name = !realName(contact.name) && byPhone.get(contact.phone) ? byPhone.get(contact.phone) : null;
    const merged = labels.some((tag) => !contact.tags.includes(tag)) ? [...new Set([...contact.tags, ...labels])].slice(0, 30) : null;
    if (name || merged) updates.push(prisma.contact.update({ where: { id: contact.id }, data: { ...(name ? { name } : {}), ...(merged ? { tags: merged } : {}) } }));
  }
  for (const part of chunk(updates, 100)) await prisma.$transaction(part);

  let placed = null;
  if (stage) {
    const all = await existingByPhone(organizationId, phones);
    const contactIds = [...all.values()].map((contact) => contact.id);
    placed = stage.kind === 'funnel'
      ? await placeOnFunnel(organizationId, stage, contactIds, { moveExisting })
      : await placeOnBoard(organizationId, stage, contactIds, { moveExisting, actorUserId: actor && actor.id });
    try { require('./realtime').emitToOrg(organizationId, 'crm:card', { boardId: stage.boardId, cardId: null }); } catch { /* sin socket no pasa nada */ }
  }
  return {
    total: phones.length, created: missing.length, existing: before.size, updated: updates.length, tags: labels,
    stage: stage ? { id: stage.id, label: `${stage.boardName} · ${stage.stageName}`, ...placed } : null
  };
}

module.exports = { MAX_ROWS, MAX_FILE_BYTES, textFromFile, xlsxRows, preview, run };
