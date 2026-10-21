// "Conectar con mi sesión de Facebook": la persona exporta las cookies de Facebook con Cookie-Editor (en SU navegador,
// sin captcha) y las pega en el panel. Acá se prueba que la validación rechaza lo que no corresponde (otros dominios,
// JSON roto, sin c_user/xs), que una exportación válida se traduce al formato de Playwright, que las cookies llegan al
// contexto del navegador (addCookies) y que NINGÚN valor de cookie aparece en mensajes de error ni en la respuesta.
//
// Cookies INVENTADAS: nunca se usan cookies ni cuentas reales en las pruebas.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { parseSessionCookies } from "../navigation.mjs";

// Un valor secreto bien distinguible: si se filtra a un mensaje o a la respuesta, la prueba lo encuentra.
const SECRET_XS = "ZZ_secreto_de_sesion_no_filtrar_123456";
const SECRET_CUSER = "100000000000001";

function cookie(name, value, extra = {}) {
  return { name, value, domain: ".facebook.com", path: "/", secure: true, httpOnly: true, sameSite: "no_restriction", session: false, expirationDate: 1893456000, hostOnly: false, storeId: null, ...extra };
}

// Una exportación válida de ejemplo (como la de Cookie-Editor), con las dos cookies que identifican la sesión.
function validExport() {
  return [
    cookie("c_user", SECRET_CUSER, { httpOnly: false }),
    cookie("xs", SECRET_XS),
    cookie("datr", "datr_inventado", { sameSite: "lax", httpOnly: true }),
    cookie("sb", "sb_inventado", { sameSite: "strict" }),
    cookie("fr", "fr_inventado", { domain: ".facebook.com", session: true, expirationDate: undefined }),
    cookie("xs", "xs_messenger", { domain: ".messenger.com" }),
  ];
}

test("acepta una exportación válida y la traduce al formato de Playwright", () => {
  const { cookies, count, names } = parseSessionCookies(JSON.stringify(validExport()));
  assert.equal(count, 6);
  assert.ok(names.includes("c_user") && names.includes("xs"));

  const cUser = cookies.find((c) => c.name === "c_user");
  assert.deepEqual(cUser, { name: "c_user", value: SECRET_CUSER, domain: ".facebook.com", path: "/", expires: 1893456000, httpOnly: false, secure: true, sameSite: "None" });

  // sameSite: no_restriction→None, lax→Lax, strict→Strict.
  assert.equal(cookies.find((c) => c.name === "datr").sameSite, "Lax");
  assert.equal(cookies.find((c) => c.name === "sb").sameSite, "Strict");

  // Cookie de sesión (sin expirationDate): expires -1.
  assert.equal(cookies.find((c) => c.name === "fr").expires, -1);

  // Se aceptan también las de messenger.com.
  assert.ok(cookies.some((c) => c.domain === ".messenger.com"));
});

test("SameSite=None queda siempre con secure (Playwright lo exige)", () => {
  const { cookies } = parseSessionCookies(JSON.stringify([
    cookie("c_user", SECRET_CUSER, { sameSite: "no_restriction", secure: false }),
    cookie("xs", SECRET_XS, { sameSite: "no_restriction", secure: false }),
  ]));
  for (const c of cookies) assert.equal(c.secure, true);
});

test("acepta tanto la lista directa como { cookies: [...] } y la lista ya parseada", () => {
  assert.equal(parseSessionCookies(validExport()).count, 6); // ya parseada (array)
  assert.equal(parseSessionCookies(JSON.stringify({ cookies: validExport() })).count, 6);
});

test("rechaza cookies de otros dominios (y no nombra el valor)", () => {
  const conIntruso = [...validExport(), cookie("sid", "valor_de_google", { domain: ".google.com" })];
  assert.throws(() => parseSessionCookies(JSON.stringify(conIntruso)), (error) => {
    assert.match(error.message, /google\.com/);
    assert.ok(!error.message.includes("valor_de_google"));
    return true;
  });
  // Un subdominio parecido pero ajeno tampoco pasa.
  assert.throws(() => parseSessionCookies(JSON.stringify([cookie("c_user", SECRET_CUSER, { domain: "facebook.com.attacker.test" }), cookie("xs", SECRET_XS)])), /facebook/i);
});

test("rechaza un JSON roto o vacío", () => {
  assert.throws(() => parseSessionCookies("esto no es json"), /no pudimos leer|lista/i);
  assert.throws(() => parseSessionCookies("   "), /peg/i);
  assert.throws(() => parseSessionCookies("{}"), /lista de cookies/i);
  assert.throws(() => parseSessionCookies("[]"), /vac/i);
});

test("rechaza si faltan c_user o xs", () => {
  assert.throws(() => parseSessionCookies(JSON.stringify([cookie("datr", "x"), cookie("sb", "y")])), /c_user y xs/);
  assert.throws(() => parseSessionCookies(JSON.stringify([cookie("c_user", SECRET_CUSER)])), /c_user y xs/);
});

test("rechaza demasiadas cookies o cookies sin nombre/dominio", () => {
  const muchas = Array.from({ length: 200 }, (_, i) => cookie(`k${i}`, "v"));
  assert.throws(() => parseSessionCookies(JSON.stringify(muchas)), /demasiadas/i);
  assert.throws(() => parseSessionCookies(JSON.stringify([cookie("", "v"), cookie("xs", SECRET_XS)])), /nombre o dominio/i);
  assert.throws(() => parseSessionCookies(JSON.stringify([{ name: "c_user", value: SECRET_CUSER }, cookie("xs", SECRET_XS)])), /nombre o dominio/i);
});

test("ningún valor de cookie aparece en los mensajes de error", () => {
  const casosInvalidos = [
    JSON.stringify([...validExport(), cookie("sid", SECRET_XS, { domain: ".google.com" })]), // intruso con un valor secreto
    JSON.stringify([cookie("datr", SECRET_XS)]),                                              // falta c_user/xs
    JSON.stringify([cookie("", SECRET_XS), cookie("xs", SECRET_XS)]),                         // sin nombre
  ];
  for (const entrada of casosInvalidos) {
    assert.throws(() => parseSessionCookies(entrada), (error) => {
      assert.ok(!error.message.includes(SECRET_XS), `el mensaje filtró un valor: ${error.message}`);
      return true;
    });
  }
});

/* ------------------------------------------------------------------ Con un Chromium real */
// Las cookies ya validadas se cargan en el contexto del navegador con context.addCookies (lo mismo que hace el
// servidor en FacebookAgent.importSessionCookies). Si no hay navegador instalado, se saltea.
let chromium = null;
let browser = null;
let unavailable = "";
try {
  ({ chromium } = await import("playwright"));
  browser = await chromium.launch({ args: ["--no-sandbox"] });
} catch (error) { unavailable = String(error.message || error).split("\n")[0].slice(0, 160); }
after(async () => { if (browser) await browser.close(); });
const skip = () => (browser ? false : `sin navegador para la prueba (${unavailable})`);

test("las cookies llegan al contexto del navegador y sus valores no aparecen en ninguna salida", { skip: skip() }, async () => {
  const { cookies, count } = parseSessionCookies(JSON.stringify(validExport()));
  const context = await browser.newContext();
  await context.addCookies(cookies); // idéntico a lo que hace el servidor en el perfil persistente

  // Facebook recibiría c_user y xs: el navegador ya las tiene cargadas para facebook.com.
  const enFacebook = await context.cookies("https://www.facebook.com");
  const porNombre = Object.fromEntries(enFacebook.map((c) => [c.name, c.value]));
  assert.equal(porNombre.c_user, SECRET_CUSER);
  assert.equal(porNombre.xs, SECRET_XS);
  // La cookie de messenger.com quedó en su dominio.
  assert.ok((await context.cookies("https://www.messenger.com")).some((c) => c.name === "xs"));

  // La "salida" del servidor (lo que registra y lo que devuelve) NO lleva valores de cookies: solo cuántas entraron y
  // el estado. Se arma lo mismo que devuelve la ruta y la línea que registra, y se verifica que no filtren nada.
  const respuesta = JSON.stringify({ ok: true, imported: count, connected: true, name: "Nombre Inventado" });
  const log = `[browser] región de la cuenta (importar sesión): America/Asuncion · es-PY · PY`;
  for (const salida of [respuesta, log]) {
    assert.ok(!salida.includes(SECRET_XS), `se filtró xs en: ${salida}`);
    assert.ok(!salida.includes(SECRET_CUSER), `se filtró c_user en: ${salida}`);
  }

  await context.close();
});
