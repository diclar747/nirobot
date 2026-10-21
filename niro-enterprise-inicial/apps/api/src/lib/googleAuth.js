const crypto = require('crypto');
const jwt = require('jsonwebtoken');

// Verificación del id_token de "Entrar con Google" (Google Identity Services).
// No se usa google-auth-library: Node 22 ya valida la firma RS256 con la clave
// pública publicada por Google (JWKS). El id_token NUNCA se registra ni se
// devuelve: solo se extraen los datos del usuario ya verificados.

const DEFAULT_CERTS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
// accounts.google.com y https://accounts.google.com son ambos emisores válidos.
const GOOGLE_ISSUERS = ['accounts.google.com', 'https://accounts.google.com'];

// Caché de las claves públicas de Google. Se respeta el Cache-Control que manda
// Google (max-age) para no pedir el JWKS en cada login ni quedarnos con claves
// viejas cuando Google las rota.
let certsCache = { url: null, keys: null, expiresAt: 0 };

function clientId() {
  return process.env.GOOGLE_CLIENT_ID || null;
}

function isEnabled() {
  return Boolean(clientId());
}

function certsUrl() {
  return process.env.GOOGLE_CERTS_URL || DEFAULT_CERTS_URL;
}

function parseMaxAgeMs(cacheControl) {
  const match = /max-age=(\d+)/i.exec(String(cacheControl || ''));
  if (!match) return 60 * 60 * 1000; // una hora por defecto
  return Math.max(0, Number(match[1])) * 1000;
}

async function fetchCerts() {
  const url = certsUrl();
  const now = Date.now();
  if (certsCache.keys && certsCache.url === url && certsCache.expiresAt > now) {
    return certsCache.keys;
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`No se pudo obtener el JWKS de Google (${response.status})`);
  const body = await response.json();
  const keys = new Map();
  for (const jwk of body.keys || []) {
    if (jwk.kid) keys.set(jwk.kid, jwk);
  }
  if (keys.size === 0) throw new Error('El JWKS de Google llegó vacío');
  certsCache = { url, keys, expiresAt: now + parseMaxAgeMs(response.headers.get('cache-control')) };
  return keys;
}

async function publicKeyForKid(kid) {
  let keys = await fetchCerts();
  let jwk = keys.get(kid);
  if (!jwk) {
    // Google pudo rotar sus claves antes de que venza la caché: refrescar una vez.
    certsCache = { url: null, keys: null, expiresAt: 0 };
    keys = await fetchCerts();
    jwk = keys.get(kid);
  }
  if (!jwk) throw new Error('La clave que firmó el token no está en el JWKS de Google');
  return crypto.createPublicKey({ key: jwk, format: 'jwk' });
}

// Devuelve los datos del usuario (email, name, picture, sub) ya validados, o
// lanza un error si el token no es confiable. El llamador traduce cualquier
// error a HTTP 401 sin exponer el detalle.
async function verifyIdToken(idToken) {
  if (!isEnabled()) throw new Error('GOOGLE_CLIENT_ID no está configurado');
  if (typeof idToken !== 'string' || !idToken) throw new Error('Falta el token de Google');

  const decoded = jwt.decode(idToken, { complete: true });
  if (!decoded || !decoded.header) throw new Error('Token de Google ilegible');
  if (decoded.header.alg !== 'RS256') throw new Error('Algoritmo de firma no permitido');
  if (!decoded.header.kid) throw new Error('El token no indica la clave de firma');

  const publicKey = await publicKeyForKid(decoded.header.kid);
  // jwt.verify valida firma RS256, audience (nuestro Client ID), emisor y exp.
  const payload = jwt.verify(idToken, publicKey, {
    algorithms: ['RS256'],
    audience: clientId(),
    issuer: GOOGLE_ISSUERS
  });

  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (!email) throw new Error('El token de Google no trae correo');
  // Google marca email_verified como boolean o string "true".
  const emailVerified = payload.email_verified === true || payload.email_verified === 'true';
  if (!emailVerified) throw new Error('El correo de Google no está verificado');
  if (!payload.sub) throw new Error('El token de Google no trae identificador');

  return {
    email,
    emailVerified: true,
    sub: String(payload.sub),
    name: typeof payload.name === 'string' ? payload.name.trim() : '',
    picture: typeof payload.picture === 'string' ? payload.picture : ''
  };
}

module.exports = { verifyIdToken, isEnabled };
// Solo para pruebas: limpiar la caché de claves entre casos.
module.exports._resetCertsCache = () => { certsCache = { url: null, keys: null, expiresAt: 0 }; };
