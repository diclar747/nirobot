import { createHash } from "node:crypto";

// ¿La pestaña ya está en el destino pedido? Si es así no hace falta navegar (no se pierde lo que haya en pantalla).
//
// Mismo destino = mismo sitio, misma ruta Y los parámetros que pide el enlace. Business Suite usa UNA sola ruta para
// todas las páginas y cuentas de Instagram (/latest/composer/?asset_id=<página>): comparando solo la ruta, la pestaña
// se quedaba en el editor de la página anterior. Eso cortaba publicaciones a los 5 minutos, hacía que Instagram
// "ya no apareciera" y dejaba cuentas de Instagram sin detectar. Los parámetros que el sitio agrega solo
// (business_id, etc.) no cuentan.
//
// fresh: navegar siempre (un editor de publicación tiene que arrancar limpio, aunque la dirección sea la misma).
// sameThread: los dos enlaces son el mismo chat de Messenger (se calcula afuera).
export function alreadyOnTarget(currentHref, targetHref, { fresh = false, sameThread = false } = {}) {
  if (fresh) return false;
  if (sameThread) return true;
  let current;
  let target;
  try { current = new URL(currentHref); target = new URL(targetHref); } catch { return false; }
  if (current.href === target.href) return true;
  // Pedir el inicio de Facebook estando ya en Facebook: se queda donde está.
  if (target.pathname === "/" && !target.search && current.hostname.endsWith("facebook.com")) return true;
  const host = (url) => url.hostname.replace(/^www\./, "");
  const path = (url) => url.pathname.replace(/\/+$/, "");
  if (host(current) !== host(target) || path(current) !== path(target)) return false;
  return [...target.searchParams].every(([key, value]) => current.searchParams.get(key) === value);
}

// Corre DENTRO de la pestaña remota (page.evaluate): qué necesita saber la ventana del panel. Si el cursor está en un
// campo de contraseña (para ocultar lo que se escribe) y dónde hay un captcha (para ampliarlo). Coordenadas relativas
// a la pantalla (0 a 1). Está acá, y no en server.mjs, para poder probarla contra una página de ejemplo.
export function remotePageInfo() {
  const width = window.innerWidth;
  const height = window.innerHeight;
  const active = document.activeElement;
  const password = Boolean(active && active.tagName === "INPUT" && String(active.type).toLowerCase() === "password");
  const pattern = /captcha|arkoselabs|funcaptcha|recaptcha|hcaptcha/i;
  let captcha = null;
  for (const element of document.querySelectorAll("iframe, img")) {
    const hint = `${element.src || ""} ${element.title || ""} ${element.getAttribute("aria-label") || ""} ${element.id || ""} ${element.getAttribute("name") || ""}`;
    if (!pattern.test(hint)) continue;
    const box = element.getBoundingClientRect();
    if (box.width < 80 || box.height < 40 || box.bottom <= 0 || box.right <= 0 || box.top >= height || box.left >= width) continue;
    if (!captcha || box.width * box.height > captcha.area) captcha = { x: box.left / width, y: box.top / height, w: box.width / width, h: box.height / height, area: box.width * box.height };
  }
  if (captcha) delete captcha.area;
  return { password, captcha, viewport: { width, height } };
}

/* ------------------------------------------------------------------ Región del navegador del servidor
   El Chrome del servidor usa la hora y el idioma de quien inicia sesión en Facebook (los detecta el navegador de esa
   persona). Así Facebook ve lo mismo que cuando entra desde su casa: hora de Paraguay, de México… Si además hay un
   proxy de ese país configurado (NIRO_PROXIES), sale a internet por ahí. */

// Zona horaria → país (para elegir el proxy). Lo que no está acá se toma del idioma ("es-PY") o queda sin país.
const ZONE_COUNTRY = {
  "America/Asuncion": "PY", "America/Argentina/Buenos_Aires": "AR", "America/Buenos_Aires": "AR", "America/Argentina/Cordoba": "AR", "America/Argentina/Mendoza": "AR",
  "America/Montevideo": "UY", "America/Santiago": "CL", "America/La_Paz": "BO", "America/Lima": "PE", "America/Bogota": "CO", "America/Caracas": "VE",
  "America/Guayaquil": "EC", "America/Panama": "PA", "America/Costa_Rica": "CR", "America/Managua": "NI", "America/Tegucigalpa": "HN", "America/El_Salvador": "SV",
  "America/Guatemala": "GT", "America/Santo_Domingo": "DO", "America/Puerto_Rico": "PR", "America/Havana": "CU",
  "America/Mexico_City": "MX", "America/Monterrey": "MX", "America/Merida": "MX", "America/Cancun": "MX", "America/Chihuahua": "MX", "America/Hermosillo": "MX", "America/Mazatlan": "MX", "America/Tijuana": "MX", "America/Matamoros": "MX", "America/Bahia_Banderas": "MX",
  "America/Sao_Paulo": "BR", "America/Manaus": "BR", "America/Fortaleza": "BR", "America/Recife": "BR", "America/Bahia": "BR", "America/Cuiaba": "BR", "America/Campo_Grande": "BR",
  "America/New_York": "US", "America/Chicago": "US", "America/Denver": "US", "America/Los_Angeles": "US", "America/Phoenix": "US",
  "Europe/Madrid": "ES", "Atlantic/Canary": "ES",
};

export function validTimeZone(zone) {
  if (!zone || typeof zone !== "string" || zone.length > 64) return false;
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
}

// { timezone, language } del navegador de la persona → { timezone, locale, country }. El idioma queda siempre en
// español: el panel lee Facebook por sus rótulos en español ("Comentario de", "Responder", "A las…").
export function regionFrom({ timezone, language } = {}) {
  const zone = validTimeZone(timezone) ? timezone : null;
  const lang = String(language || "").trim();
  const fromLanguage = lang.match(/^[a-z]{2,3}-([A-Za-z]{2})$/)?.[1]?.toUpperCase() || null;
  const country = (zone && ZONE_COUNTRY[zone]) || (zone?.startsWith("America/Argentina/") ? "AR" : null) || fromLanguage;
  const spanish = /^es(-[A-Za-z]{2}|-419)?$/i.test(lang);
  const locale = spanish && lang.includes("-") ? `es-${lang.split("-")[1].toUpperCase()}` : country && /^(AR|BO|CL|CO|CR|CU|DO|EC|ES|GT|HN|MX|NI|PA|PE|PR|PY|SV|UY|VE)$/.test(country) ? `es-${country}` : "es-419";
  return { timezone: zone, locale, country: country || null };
}

// NIRO_PROXIES = {"org:<id>":"…","PY":"http://usuario:clave@host:puerto","MX":"…","*":"…"}. Se usa, en este orden:
// el de la cuenta (una IP dedicada para un cliente), el de su país o el general "*".
// Para todos los países con UNA sola cuenta de un proveedor que elige el país por el usuario, el "*" puede llevar
// marcadores: {country} (código del país en minúsculas, {COUNTRY} en mayúsculas) y {session} (fijo por cuenta, así cada
// cuenta conserva su IP mientras el proveedor la mantenga y dos cuentas no comparten la misma). Ejemplo:
//   {"*":"http://USUARIO-country-{country}-session-{session}:CLAVE@gate.proveedor.com:7000"}
// Si el proxy necesita el país y todavía no se sabe de dónde es la cuenta, sale directo (no por un país cualquiera).
export function proxyFor(country, env = process.env, account = env.NIRO_ORG_ID || "") {
  let map = {};
  try { map = JSON.parse(env.NIRO_PROXIES || "{}") || {}; } catch { return null; }
  let raw = (account && map[`org:${account}`]) || (country && map[country]) || map["*"];
  if (!raw || typeof raw !== "string") return null;
  if (/\{country\}/i.test(raw) && !country) return null;
  const session = createHash("sha1").update(String(account || "niro")).digest("hex").slice(0, 12);
  raw = raw.replaceAll("{country}", String(country || "").toLowerCase()).replaceAll("{COUNTRY}", String(country || "").toUpperCase()).replaceAll("{session}", session);
  try {
    const url = new URL(raw);
    if (!/^(https?|socks5?):$/.test(url.protocol) || !url.hostname) return null;
    const proxy = { server: `${url.protocol}//${url.host}` };
    if (url.username) proxy.username = decodeURIComponent(url.username);
    if (url.password) proxy.password = decodeURIComponent(url.password);
    return proxy;
  } catch { return null; }
}

// Fecha y hora "de pared" en una zona horaria → instante UTC (ISO). Facebook muestra las horas en la zona del navegador.
export function zonedToUtc(year, month, day, hours, minutes, timeZone = "UTC") {
  const guess = Date.UTC(year, month, day, hours, minutes);
  if (!validTimeZone(timeZone) || timeZone === "UTC") return new Date(guess).toISOString();
  const format = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const offset = (instant) => {
    const parts = Object.fromEntries(format.formatToParts(new Date(instant)).map((part) => [part.type, part.value]));
    return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)) - instant;
  };
  let utc = guess - offset(guess);
  utc = guess - offset(utc); // segunda pasada: días de cambio de horario
  return new Date(utc).toISOString();
}

/* ------------------------------------------------------------------ Importar la sesión de Facebook
   "Conectar con mi sesión": en vez de iniciar sesión en el Chrome del servidor (que entra desde Francia y dispara el
   captcha), la persona inicia sesión en SU navegador (su país, su equipo, sin captcha), exporta las cookies de
   facebook.com con la extensión Cookie-Editor (botón Exportar → JSON) y las pega en el panel. Acá se valida ese texto
   y se traduce al formato que entiende Playwright (context.addCookies), para cargarlo en el perfil del navegador del
   servidor. No se guarda nada fuera del perfil de Chrome ni se registran los valores en ningún lado.

   Cookie-Editor exporta una lista de objetos { name, value, domain, path, secure, httpOnly, sameSite, expirationDate,
   session, hostOnly, storeId }. Playwright pide { name, value, domain, path, expires, httpOnly, secure, sameSite }
   con sameSite en "Strict" | "Lax" | "None" y expires en segundos (o -1 para una cookie de sesión). */

// Solo estos dominios: la sesión de Facebook vive en facebook.com y messenger.com. Cualquier otro se rechaza entero
// (no vaya a ser que alguien pegue cookies de otro sitio por error o a propósito).
const SESSION_DOMAINS = ["facebook.com", "messenger.com"];
// Las dos cookies que identifican la sesión: sin estas, Facebook no reconoce a la persona.
const REQUIRED_COOKIES = ["c_user", "xs"];
const SAME_SITE = { no_restriction: "None", none: "None", lax: "Lax", strict: "Strict", unspecified: "Lax", "": "Lax" };

function sessionDomainOk(domain) {
  const host = String(domain || "").replace(/^\./, "").toLowerCase();
  return SESSION_DOMAINS.some((root) => host === root || host.endsWith(`.${root}`));
}

// Texto pegado (string) o lista ya parseada → { cookies: [...formato Playwright...], count, names }. Si algo no cierra,
// lanza un Error con un mensaje claro para alguien no técnico. El mensaje NUNCA incluye el valor de una cookie.
export function parseSessionCookies(input, { maxCookies = 150, maxValueLength = 8192 } = {}) {
  let data = input;
  if (typeof input === "string") {
    const text = input.trim();
    if (!text) throw new Error("Pegá el texto que exportó Cookie-Editor antes de conectar.");
    if (text.length > 600_000) throw new Error("El texto es demasiado largo. Pegá solo lo que exportó Cookie-Editor para facebook.com.");
    try { data = JSON.parse(text); }
    catch { throw new Error("No pudimos leer el texto. Tiene que ser el contenido completo que copia Cookie-Editor (una lista que empieza con «[» y termina con «]»)."); }
  }
  const list = Array.isArray(data) ? data : Array.isArray(data?.cookies) ? data.cookies : null;
  if (!list) throw new Error("El texto no tiene la lista de cookies esperada. Usá el botón «Exportar» de Cookie-Editor y elegí el formato JSON.");
  if (!list.length) throw new Error("La lista está vacía. Abrí Facebook, iniciá sesión y volvé a exportar las cookies.");
  if (list.length > maxCookies) throw new Error(`Hay demasiadas cookies (${list.length}). Exportá las cookies desde una pestaña de Facebook, no de todo el navegador.`);

  const cookies = [];
  const names = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") throw new Error("El texto tiene un formato que no reconocemos. Volvé a exportar las cookies con Cookie-Editor (formato JSON).");
    const name = typeof raw.name === "string" ? raw.name : "";
    const value = typeof raw.value === "string" ? raw.value : raw.value == null ? "" : String(raw.value);
    const domain = typeof raw.domain === "string" ? raw.domain : "";
    if (!name || !domain) throw new Error("Alguna cookie no tiene nombre o dominio. Volvé a exportar las cookies con Cookie-Editor (formato JSON).");
    // Seguridad: una sola cookie de otro sitio y se rechaza todo (el nombre del dominio no es secreto; el valor no se nombra).
    if (!sessionDomainOk(domain)) throw new Error(`Encontramos cookies de «${String(domain).replace(/[^a-zA-Z0-9.\-_]/g, "").slice(0, 60)}». Pegá solo las cookies de Facebook: exportalas con la pestaña de Facebook abierta.`);
    if (name.length > 256 || domain.length > 256 || String(raw.path ?? "").length > 1024) throw new Error("Alguna cookie tiene datos fuera de lo normal. Volvé a exportarlas con Cookie-Editor.");
    if (value.length > maxValueLength) throw new Error("Alguna cookie es demasiado grande. Volvé a exportarlas con Cookie-Editor.");

    const sameSite = SAME_SITE[String(raw.sameSite ?? "").toLowerCase()] || "Lax";
    const secure = sameSite === "None" ? true : Boolean(raw.secure); // Playwright exige secure cuando SameSite=None
    const session = raw.session === true || raw.expirationDate == null;
    const expiresSeconds = Number(raw.expirationDate);
    const expires = session || !Number.isFinite(expiresSeconds) ? -1 : Math.round(expiresSeconds);
    cookies.push({
      name,
      value,
      domain,
      path: typeof raw.path === "string" && raw.path ? raw.path : "/",
      expires,
      httpOnly: Boolean(raw.httpOnly),
      secure,
      sameSite,
    });
    names.push(name);
  }

  const missing = REQUIRED_COOKIES.filter((cookie) => !names.includes(cookie));
  if (missing.length) throw new Error("Faltan las cookies de la sesión (c_user y xs). Parece que exportaste las cookies sin haber iniciado sesión en Facebook: iniciá sesión y volvé a exportarlas.");

  return { cookies, count: cookies.length, names };
}
