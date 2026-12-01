// Versión de WhatsApp Web que Baileys anuncia al conectar.
//
// WhatsApp rechaza con 405 ("Connection Failure") a los clientes que anuncian una versión vieja, y
// entonces nunca llega a generarse el QR. fetchLatestBaileysVersion() lee un archivo del repo de
// Baileys en GitHub que puede quedar semanas atrasado (pasó el 2026-12-01: GitHub decía
// 2.3000.1043857760 y WhatsApp Web ya estaba en 2.3000.1056670190). Por eso se consulta primero a
// WhatsApp Web directamente, también a GitHub, y se usa la más nueva de las dos.
//
// WHATSAPP_WEB_VERSION=2.3000.1234567890 fuerza una versión a mano si alguna vez hiciera falta.
const baileys = require('@whiskeysockets/baileys');

const CACHE_MS = 60 * 60 * 1000;
let cached = null;
let cachedAt = 0;
let pending = null;

function parseVersion(value) {
  const parts = String(value || '').trim().split('.').map((n) => Number(n));
  return parts.length === 3 && parts.every((n) => Number.isInteger(n) && n >= 0) ? parts : null;
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function tryFetch(name, logTag) {
  const fn = baileys[name];
  if (typeof fn !== 'function') return null;
  try {
    const result = await fn();
    return result && Array.isArray(result.version) && result.version.length === 3 ? result.version : null;
  } catch (err) {
    console.warn(`[${logTag}] no se pudo consultar la versión (${name}):`, (err && err.message) || err);
    return null;
  }
}

async function lookup(logTag, timeoutMs) {
  const [web, github] = await Promise.all([
    withTimeout(tryFetch('fetchLatestWaWebVersion', logTag), timeoutMs),
    withTimeout(tryFetch('fetchLatestBaileysVersion', logTag), timeoutMs)
  ]);
  const candidates = [web, github].filter(Boolean);
  if (!candidates.length) return null;
  return candidates.sort(compareVersions)[candidates.length - 1];
}

/**
 * Devuelve { version: [major, minor, patch] } o null (null = usar la versión integrada en Baileys).
 * El resultado se cachea una hora para no consultar en cada reconexión.
 */
async function resolveWaVersion(logTag = 'whatsapp') {
  const forced = parseVersion(process.env.WHATSAPP_WEB_VERSION);
  if (forced) return { version: forced };

  if (cached && Date.now() - cachedAt < CACHE_MS) return { version: cached };
  if (!pending) {
    const timeoutMs = Math.max(1000, Number(process.env.WHATSAPP_VERSION_TIMEOUT_MS || 8000));
    pending = lookup(logTag, timeoutMs)
      .then((version) => {
        if (version) {
          cached = version;
          cachedAt = Date.now();
        }
        return version;
      })
      .finally(() => {
        pending = null;
      });
  }
  const version = await pending;
  if (version) return { version };
  if (cached) return { version: cached };
  console.warn(`[${logTag}] no se pudo obtener la versión de WhatsApp Web; se usará la integrada en Baileys`);
  return null;
}

function resetWaVersionCache() {
  cached = null;
  cachedAt = 0;
  pending = null;
}

module.exports = { resolveWaVersion, resetWaVersionCache, compareVersions, parseVersion };
