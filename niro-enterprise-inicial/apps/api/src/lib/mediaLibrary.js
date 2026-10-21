// Biblioteca de imágenes de la empresa: generadas con Niro IA o subidas a mano.
// - Una imagen generada queda "pendiente de aprobación": solo las aprobadas se pueden publicar
//   (Estado de WhatsApp, panel de Facebook/Instagram).
// - La identidad visual (nombre, colores, estilo, tono, qué evitar) se suma sola al pedido de la IA.
// - El archivo se guarda en el almacenamiento propio: la URL que devuelve la IA es temporal.
const { prisma } = require('./prisma');
const { HttpError } = require('./errors');
const { saveFile, deleteFile, resolvePath } = require('./storage');
const niroAi = require('./niroAi');
const { KINDS, recordAiUsage } = require('./aiUsage');

const FORMATS = {
  square: { size: '1024x1024', aspectRatio: '1:1', label: 'Cuadrada 1:1', hint: 'Publicaciones del feed de Facebook e Instagram' },
  vertical: { size: '1024x1792', aspectRatio: '9:16', label: 'Vertical 9:16', hint: 'Historias y Estados de WhatsApp' },
  horizontal: { size: '1792x1024', aspectRatio: '16:9', label: 'Horizontal 16:9', hint: 'Portadas, enlaces y grupos' }
};
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };

function dailyLimit() { return Math.max(1, Number(process.env.AI_IMAGE_DAILY_LIMIT_PER_ORG) || 20); }

// Ancho y alto leyendo solo la cabecera del archivo (PNG, JPEG, WebP), sin librerías nativas.
function imageSize(buffer) {
  try {
    if (buffer.length > 24 && buffer.readUInt32BE(0) === 0x89504e47) return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
      let i = 2;
      while (i + 9 < buffer.length) {
        if (buffer[i] !== 0xff) { i += 1; continue; }
        const marker = buffer[i + 1];
        const len = buffer.readUInt16BE(i + 2);
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: buffer.readUInt16BE(i + 7), height: buffer.readUInt16BE(i + 5) };
        i += 2 + len;
      }
    }
    if (buffer.length > 30 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
      const chunk = buffer.toString('ascii', 12, 16);
      if (chunk === 'VP8X') return { width: 1 + buffer.readUIntLE(24, 3), height: 1 + buffer.readUIntLE(27, 3) };
      if (chunk === 'VP8L') { const b = buffer.readUInt32LE(21); return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }; }
      if (chunk === 'VP8 ') return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
    }
  } catch { /* cabecera rara: sin medidas */ }
  return { width: null, height: null };
}

function formatFromSize(width, height) {
  if (!width || !height) return 'square';
  const ratio = width / height;
  if (ratio > 1.2) return 'horizontal';
  if (ratio < 0.83) return 'vertical';
  return 'square';
}

function sniffMime(buffer, fallback) {
  if (buffer.length > 4 && buffer.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return fallback;
}

// ---------- Identidad visual ----------
const BRAND_FIELDS = ['businessName', 'colors', 'style', 'tone', 'avoid'];
function cleanBrand(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const text = (value, max) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
  const colors = (Array.isArray(src.colors) ? src.colors : String(src.colors || '').split(','))
    .map((c) => String(c).trim()).filter((c) => /^#[0-9a-fA-F]{6}$/.test(c)).slice(0, 5);
  return { businessName: text(src.businessName, 80), colors, style: text(src.style, 300), tone: text(src.tone, 200), avoid: text(src.avoid, 300) };
}

async function getBrand(organizationId) {
  const row = await prisma.organizationSettings.findUnique({ where: { organizationId }, select: { brandProfile: true } });
  const brand = cleanBrand(row && row.brandProfile);
  if (!brand.businessName) {
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { name: true } });
    brand.suggestedName = org ? org.name : '';
  }
  return brand;
}

async function saveBrand(organizationId, input) {
  const brand = cleanBrand(input);
  await prisma.organizationSettings.upsert({ where: { organizationId }, update: { brandProfile: brand }, create: { organizationId, brandProfile: brand } });
  return brand;
}

function buildPrompt(userPrompt, brand, format) {
  const parts = [String(userPrompt).trim()];
  const f = FORMATS[format];
  parts.push(`Formato ${f.label} (${f.hint.toLowerCase()}).`);
  if (brand) {
    if (brand.businessName) parts.push(`Marca: ${brand.businessName}.`);
    if (brand.colors && brand.colors.length) parts.push(`Usá la paleta de colores de la marca: ${brand.colors.join(', ')}.`);
    if (brand.style) parts.push(`Estilo visual: ${brand.style}.`);
    if (brand.tone) parts.push(`Tono: ${brand.tone}.`);
    if (brand.avoid) parts.push(`Evitá: ${brand.avoid}.`);
  }
  // Los modelos de imagen suelen inventar texto ilegible, precios o logos: se pide que no lo hagan.
  parts.push('Imagen publicitaria profesional y nítida. No inventes precios, datos, logos ni textos que no se hayan pedido; si hay texto, que sea corto y bien escrito.');
  return parts.join(' ').slice(0, 2000);
}

// ---------- Consumo ----------
async function usage(organizationId) {
  const since24 = new Date(Date.now() - 24 * 3600 * 1000);
  const since30 = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  const [today, month] = await Promise.all([
    prisma.aiUsageLog.aggregate({ where: { organizationId, kind: KINDS.IMAGE, createdAt: { gte: since24 } }, _count: true, _sum: { cost: true } }),
    prisma.aiUsageLog.aggregate({ where: { organizationId, kind: KINDS.IMAGE, createdAt: { gte: since30 } }, _count: true, _sum: { cost: true } })
  ]);
  const num = (v) => (v === null || v === undefined ? 0 : Number(v));
  return { today: today._count, limit: dailyLimit(), costToday: num(today._sum.cost), month: month._count, costMonth: num(month._sum.cost) };
}

// Evita que dos clics seguidos (o dos pestañas) disparen dos generaciones a la vez para la misma empresa.
const running = new Map();

async function generate(organizationId, userId, { prompt, format = 'square', title = '', useBrand = true }) {
  if (!FORMATS[format]) throw new HttpError(400, 'Elegí un formato válido');
  if (!niroAi.isConfigured()) throw new HttpError(503, 'La IA de imágenes todavía no está configurada en el servidor');
  const current = await usage(organizationId);
  if (current.today >= current.limit) throw new HttpError(429, `Llegaste al límite de ${current.limit} imágenes por día. Probá de nuevo mañana.`);
  if ((running.get(organizationId) || 0) >= 2) throw new HttpError(429, 'Ya se están generando imágenes. Esperá a que terminen.');
  running.set(organizationId, (running.get(organizationId) || 0) + 1);
  try {
    const brand = useBrand ? await getBrand(organizationId) : null;
    const f = FORMATS[format];
    let result;
    try {
      result = await niroAi.generateImage(buildPrompt(prompt, brand, format), { size: f.size, aspectRatio: f.aspectRatio });
    } catch (err) {
      if (err instanceof niroAi.NiroAiError) throw new HttpError(err.status === 402 ? 402 : 502, err.status === 402 ? 'No hay saldo de IA para generar imágenes' : err.message);
      throw err;
    }
    const mimeType = sniffMime(result.buffer, result.mimeType);
    if (!IMAGE_TYPES.has(mimeType)) throw new HttpError(502, 'La IA devolvió un archivo que no es una imagen');
    await recordAiUsage(organizationId, KINDS.IMAGE, result.cost);
    const { width, height } = imageSize(result.buffer);
    const storageKey = await saveFile(organizationId, result.buffer, EXT[mimeType]);
    return prisma.mediaAsset.create({
      data: {
        organizationId, source: 'ai', title: String(title || '').trim().slice(0, 120) || String(prompt).trim().slice(0, 60),
        prompt: String(prompt).trim().slice(0, 1500), format, storageKey, mimeType, size: result.buffer.length, width, height,
        approved: false, cost: result.cost === null || result.cost === undefined ? null : result.cost, model: result.model, createdByUserId: userId || null
      }
    });
  } finally {
    const left = (running.get(organizationId) || 1) - 1;
    if (left <= 0) running.delete(organizationId); else running.set(organizationId, left);
  }
}

// Lo que sube una persona ya está revisado por ella: queda aprobado.
async function saveUpload(organizationId, userId, file, { title = '' } = {}) {
  if (!file || !file.buffer || !file.buffer.length) throw new HttpError(400, 'Elegí una imagen');
  const mimeType = sniffMime(file.buffer, String(file.mimetype || '').toLowerCase());
  if (!IMAGE_TYPES.has(mimeType)) throw new HttpError(400, 'La imagen debe ser JPG, PNG o WebP');
  const { width, height } = imageSize(file.buffer);
  const storageKey = await saveFile(organizationId, file.buffer, EXT[mimeType]);
  const name = String(title || file.originalname || 'Imagen').replace(/\.[a-z0-9]{2,5}$/i, '').trim().slice(0, 120) || 'Imagen';
  return prisma.mediaAsset.create({
    data: { organizationId, source: 'upload', title: name, format: formatFromSize(width, height), storageKey, mimeType, size: file.buffer.length, width, height, approved: true, approvedAt: new Date(), approvedByUserId: userId || null, createdByUserId: userId || null }
  });
}

async function list(organizationId, { approved, source, format, limit = 60, before } = {}) {
  return prisma.mediaAsset.findMany({
    where: {
      organizationId,
      ...(approved === undefined ? {} : { approved }),
      ...(source ? { source } : {}),
      ...(format ? { format } : {}),
      ...(before ? { createdAt: { lt: new Date(before) } } : {})
    },
    orderBy: { createdAt: 'desc' },
    take: Math.min(200, Math.max(1, Number(limit) || 60))
  });
}

async function findOwned(organizationId, id) {
  const asset = await prisma.mediaAsset.findFirst({ where: { id: String(id), organizationId } });
  if (!asset) throw new HttpError(404, 'Imagen no encontrada');
  return asset;
}

async function update(organizationId, id, { title, approved }, userId) {
  const asset = await findOwned(organizationId, id);
  const data = {};
  if (title !== undefined) data.title = String(title).trim().slice(0, 120);
  if (approved !== undefined && approved !== asset.approved) {
    data.approved = approved;
    data.approvedAt = approved ? new Date() : null;
    data.approvedByUserId = approved ? userId || null : null;
  }
  if (Object.keys(data).length === 0) return asset;
  return prisma.mediaAsset.update({ where: { id: asset.id }, data });
}

async function remove(organizationId, id) {
  const asset = await findOwned(organizationId, id);
  await prisma.mediaAsset.delete({ where: { id: asset.id } });
  await deleteFile(asset.storageKey);
  return asset;
}

// Para publicar: solo imágenes aprobadas. Devuelve el archivo como lo espera statusPosts (estilo multer).
async function fileForPublish(organizationId, id) {
  const asset = await findOwned(organizationId, id);
  if (!asset.approved) throw new HttpError(409, 'Aprobá la imagen antes de publicarla');
  const buffer = await require('fs/promises').readFile(resolvePath(asset.storageKey)).catch(() => null);
  if (!buffer) throw new HttpError(404, 'El archivo de la imagen ya no está disponible');
  return { asset, file: { buffer, mimetype: asset.mimeType, originalname: `${asset.title || 'imagen'}${EXT[asset.mimeType] || ''}`, size: buffer.length } };
}

async function markUsed(id) {
  await prisma.mediaAsset.update({ where: { id }, data: { usedCount: { increment: 1 }, lastUsedAt: new Date() } }).catch(() => {});
}

function sanitize(asset) {
  return {
    id: asset.id, source: asset.source, title: asset.title, prompt: asset.prompt, format: asset.format,
    mimeType: asset.mimeType, size: asset.size, width: asset.width, height: asset.height,
    approved: asset.approved, approvedAt: asset.approvedAt, cost: asset.cost === null || asset.cost === undefined ? null : Number(asset.cost),
    model: asset.model, usedCount: asset.usedCount, lastUsedAt: asset.lastUsedAt, createdAt: asset.createdAt,
    fileUrl: `/api/org/media-library/${asset.id}/file`
  };
}

module.exports = { FORMATS, BRAND_FIELDS, dailyLimit, imageSize, formatFromSize, cleanBrand, getBrand, saveBrand, buildPrompt, usage, generate, saveUpload, list, findOwned, update, remove, fileForPublish, markUsed, sanitize };
