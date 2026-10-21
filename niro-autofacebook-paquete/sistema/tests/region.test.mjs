// Región del Chrome del servidor: hora, idioma y conexión del país de quien usa la cuenta.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { regionFrom, proxyFor, zonedToUtc } from "../navigation.mjs";

test("la región sale de la hora y el idioma del navegador de la persona; el idioma queda en español", () => {
  assert.deepEqual(regionFrom({ timezone: "America/Asuncion", language: "es-419" }), { timezone: "America/Asuncion", locale: "es-419", country: "PY" });
  assert.deepEqual(regionFrom({ timezone: "America/Asuncion", language: "es" }), { timezone: "America/Asuncion", locale: "es-PY", country: "PY" });
  assert.deepEqual(regionFrom({ timezone: "America/Mexico_City", language: "es-MX" }), { timezone: "America/Mexico_City", locale: "es-MX", country: "MX" });
  assert.deepEqual(regionFrom({ timezone: "America/Argentina/Salta", language: "es-AR" }), { timezone: "America/Argentina/Salta", locale: "es-AR", country: "AR" });
  // Portugués o inglés: la hora sí, el idioma no (el panel lee Facebook por sus rótulos en español).
  assert.deepEqual(regionFrom({ timezone: "America/Sao_Paulo", language: "pt-BR" }), { timezone: "America/Sao_Paulo", locale: "es-419", country: "BR" });
  assert.equal(regionFrom({ timezone: "America/New_York", language: "en-US" }).locale, "es-419");
  // Lo que no es una zona horaria no se usa.
  assert.equal(regionFrom({ timezone: "Nada/Raro", language: "es-PY" }).timezone, null);
  assert.equal(regionFrom({ timezone: "<script>", language: "" }).timezone, null);
});

test("el proxy del país (o el general); sin configurar, conexión directa", () => {
  const env = { NIRO_PROXIES: JSON.stringify({ PY: "http://us%40r:cl%3Ave@py.proxy.test:8000", "*": "http://general.test:3128" }) };
  assert.deepEqual(proxyFor("PY", env), { server: "http://py.proxy.test:8000", username: "us@r", password: "cl:ve" });
  assert.deepEqual(proxyFor("MX", env), { server: "http://general.test:3128" });
  assert.equal(proxyFor("PY", {}), null);
  assert.equal(proxyFor("PY", { NIRO_PROXIES: "esto no es json" }), null);
  assert.equal(proxyFor("PY", { NIRO_PROXIES: JSON.stringify({ PY: "ftp://raro" }) }), null);
});

test("todos los países con un solo proveedor: el país y una sesión fija por cuenta van en el usuario", () => {
  const env = { NIRO_PROXIES: JSON.stringify({ "*": "http://cliente-country-{country}-session-{session}:clave@gate.proveedor.test:7000", "org:cuentaVip": "http://vip:clave@ip-dedicada.test:8000" }) };
  const paraguay = proxyFor("PY", env, "cuentaA");
  const mexico = proxyFor("MX", env, "cuentaB");
  assert.equal(paraguay.server, "http://gate.proveedor.test:7000");
  assert.match(paraguay.username, /^cliente-country-py-session-[0-9a-f]{12}$/);
  assert.match(mexico.username, /^cliente-country-mx-session-[0-9a-f]{12}$/);
  // Cada cuenta, su propia sesión (no comparten IP); la misma cuenta, siempre la misma.
  assert.notEqual(paraguay.username.split("-session-")[1], proxyFor("PY", env, "cuentaC").username.split("-session-")[1]);
  assert.equal(proxyFor("PY", env, "cuentaA").username, paraguay.username);
  // Un cliente con IP dedicada usa la suya, sea del país que sea.
  assert.deepEqual(proxyFor("MX", env, "cuentaVip"), { server: "http://ip-dedicada.test:8000", username: "vip", password: "clave" });
  // Sin saber todavía el país: directo, no por un país al azar.
  assert.equal(proxyFor(null, env, "cuentaNueva"), null);
});

test("las horas que muestra Facebook se convierten desde la zona del navegador", () => {
  // Paraguay: UTC−3 todo el año.
  assert.equal(zonedToUtc(2026, 9, 14, 21, 30, "America/Asuncion"), "2026-10-15T00:30:00.000Z");
  assert.equal(zonedToUtc(2026, 0, 10, 9, 15, "America/Mexico_City"), "2026-01-10T15:15:00.000Z");
  // Sin zona (como hasta ahora): la hora es UTC.
  assert.equal(zonedToUtc(2026, 9, 14, 21, 30, "UTC"), "2026-10-14T21:30:00.000Z");
  assert.equal(zonedToUtc(2026, 9, 14, 21, 30, "Nada/Raro"), "2026-10-14T21:30:00.000Z");
});

// Con un Chromium real: el navegador abierto con la región dice la hora e idioma de la persona y sale por su proxy.
let chromium = null;
try { ({ chromium } = await import("playwright")); } catch { chromium = null; }
let browser = null;
let unavailable = "";
if (chromium) { try { browser = await chromium.launch({ args: ["--no-sandbox"] }); } catch (error) { unavailable = String(error.message).split("\n")[0]; } } else unavailable = "sin playwright";
after(async () => { if (browser) await browser.close(); });

test("Chrome abierto con la región: hora de Paraguay, español y salida por el proxy del país", { skip: browser ? false : `sin navegador (${unavailable})` }, async () => {
  const seen = [];
  const proxy = http.createServer((request, response) => { seen.push({ url: request.url, auth: request.headers["proxy-authorization"] || null }); response.writeHead(200, { "content-type": "text/html" }); response.end("<p>hola desde el proxy</p>"); });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const region = regionFrom({ timezone: "America/Asuncion", language: "es" });
  const server = proxyFor(region.country, { NIRO_PROXIES: JSON.stringify({ PY: `http://cuenta:secreta@127.0.0.1:${proxy.address().port}` }) });
  const context = await browser.newContext({ timezoneId: region.timezone, locale: region.locale, proxy: server });
  const page = await context.newPage();
  await page.goto("http://facebook.ejemplo.test/");
  const seenByPage = await page.evaluate(() => ({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone, language: navigator.language, offset: new Date("2026-10-15T00:30:00Z").getTimezoneOffset(), text: document.body.innerText }));
  assert.deepEqual(seenByPage, { zone: "America/Asuncion", language: "es-PY", offset: 180, text: "hola desde el proxy" });
  assert.equal(seen.length > 0, true);
  assert.match(seen.at(-1).url, /facebook\.ejemplo\.test/);
  await context.close();
  proxy.close();
});
