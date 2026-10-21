const { resolvePath } = require('./storage');

// Extension/allowlist is deliberately narrow: images, audio, video and common office/document
// formats. Anything executable or script-bearing (.exe, .js, .html, .svg — SVG can embed
// <script>) is rejected outright, both by extension AND by the reported MIME type.
const ALLOWED_TYPES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'audio/mpeg': '.mp3',
  'audio/ogg': '.ogg',
  'audio/webm': '.webm',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'application/pdf': '.pdf',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'text/plain': '.txt'
};

const MAX_SIZE = 15 * 1024 * 1024;

// Tipos que SOLO se aceptan cuando los manda un contacto por WhatsApp. Nunca al subir desde el panel, el widget
// público o la API (isAllowedMimeType sigue siendo la lista corta de arriba). Se guardan tal cual y se sirven
// siempre como descarga (sendAttachmentFile), jamás se abren dentro del navegador.
//  · Comprimidos: se reciben siempre.
//  · Aplicaciones Android (.apk): se reciben salvo que la empresa lo haya apagado en Configuración.
const INBOUND_ARCHIVES = {
  'application/zip': '.zip', 'application/x-zip-compressed': '.zip', 'application/x-zip': '.zip',
  'application/vnd.rar': '.rar', 'application/x-rar-compressed': '.rar', 'application/x-rar': '.rar',
  'application/x-7z-compressed': '.7z'
};
const INBOUND_APPS = { 'application/vnd.android.package-archive': '.apk' };
const GENERIC_TYPES = ['', 'application/octet-stream', 'binary/octet-stream'];
const CANONICAL = { '.zip': 'application/zip', '.rar': 'application/vnd.rar', '.7z': 'application/x-7z-compressed', '.apk': 'application/vnd.android.package-archive' };
// Estos archivos suelen ser grandes y se bajan enteros a memoria: tienen un tope propio.
const INBOUND_EXTRA_MAX_MB = Math.max(1, Number(process.env.WHATSAPP_INBOUND_FILE_MAX_MB) || 100);

// Qué hacer con un adjunto que llega por WhatsApp. Devuelve si se guarda, con qué extensión y tipo, y su tope de
// tamaño; si no se guarda, el motivo ('type' = tipo no admitido, 'apps' = aplicaciones desactivadas).
function inboundPolicy(mimeType, fileName, { allowApps = false } = {}) {
  const mime = normalizeMimeType(mimeType);
  if (isAllowedMimeType(mime)) return { ok: true, kind: 'standard', mimeType: mime, extension: extensionFor(mime), maxBytes: null };
  const dot = String(fileName || '').toLowerCase().match(/\.[a-z0-9]{1,5}$/);
  const nameExtension = dot ? dot[0] : '';
  // WhatsApp a veces manda estos archivos con un tipo genérico: ahí manda la extensión del nombre.
  const extension = INBOUND_ARCHIVES[mime] || INBOUND_APPS[mime] || (GENERIC_TYPES.includes(mime) && CANONICAL[nameExtension] ? nameExtension : '');
  if (!extension) return { ok: false, reason: 'type' };
  const maxBytes = INBOUND_EXTRA_MAX_MB * 1024 * 1024;
  if (extension === '.apk') {
    return allowApps ? { ok: true, kind: 'app', mimeType: CANONICAL[extension], extension, maxBytes } : { ok: false, reason: 'apps' };
  }
  return { ok: true, kind: 'archive', mimeType: CANONICAL[extension], extension, maxBytes };
}

function isAllowedMimeType(mimeType) {
  return Object.prototype.hasOwnProperty.call(ALLOWED_TYPES, normalizeMimeType(mimeType));
}

function extensionFor(mimeType) {
  return ALLOWED_TYPES[normalizeMimeType(mimeType)] || '';
}

function normalizeMimeType(mimeType) {
  return String(mimeType || '').split(';')[0].trim().toLowerCase();
}

function safeDownloadName(name) {
  const cleaned = (name || 'archivo').replace(/[^\w.\- ]/g, '_').trim();
  return cleaned.slice(0, 150) || 'archivo';
}

function sanitizeAttachment(attachment) {
  if (!attachment) return null;
  return { id: attachment.id, fileName: attachment.fileName, mimeType: attachment.mimeType, size: attachment.size };
}

// Images, video and audio render inline in a chat bubble (an <img>/<video>/<audio> tag can't
// play a resource served as Content-Disposition: attachment); documents force a download
// instead of letting the browser try to display/execute an arbitrary uploaded file.
function sendAttachmentFile(res, attachment) {
  const filePath = resolvePath(attachment.storageKey);
  const isInlineable = /^(image|video|audio)\//.test(attachment.mimeType);
  const disposition = isInlineable ? 'inline' : 'attachment';
  res.setHeader('Content-Type', attachment.mimeType);
  res.setHeader('Content-Disposition', `${disposition}; filename="${safeDownloadName(attachment.fileName)}"`);
  res.sendFile(filePath, (err) => {
    if (err && !res.headersSent) res.status(404).json({ error: 'Archivo no encontrado' });
  });
}

module.exports = { ALLOWED_TYPES, MAX_SIZE, INBOUND_EXTRA_MAX_MB, inboundPolicy, isAllowedMimeType, extensionFor, normalizeMimeType, safeDownloadName, sanitizeAttachment, sendAttachmentFile };
