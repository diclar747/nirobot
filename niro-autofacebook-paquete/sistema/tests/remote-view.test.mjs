// Ventana remota de Facebook: detectar cuándo el cursor está en una contraseña (para ocultar lo que se escribe en el
// panel) y dónde está el captcha (para ampliarlo). Corre en un Chromium real contra una página de ejemplo; si no hay
// navegador, se saltea.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { remotePageInfo } from "../navigation.mjs";

let browser = null;
let unavailable = "";
try {
  const { chromium } = await import("playwright");
  browser = await chromium.launch({ args: ["--no-sandbox"] });
} catch (error) { unavailable = String(error.message || error).split("\n")[0].slice(0, 160); }
after(async () => { if (browser) await browser.close(); });
const skip = () => (browser ? false : `sin navegador para la prueba (${unavailable})`);

const LOGIN = `<!doctype html><body style="margin:0">
  <form style="padding:40px"><input id="email" name="email" placeholder="Correo"><input id="pass" type="password" name="pass" placeholder="Contraseña"><button>Entrar</button></form>
  <div style="height:200px"></div>
  <iframe id="captcha-frame" title="Verificación de seguridad" src="about:blank#https://www.fbsbx.com/captcha/recaptcha/iframe/" style="position:absolute;left:300px;top:250px;width:400px;height:580px;border:0"></iframe>
  <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="" width="20" height="20">
</body>`;

test("la contraseña: solo cuando el cursor está en el campo de contraseña", { skip: skip() }, async () => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  await page.setContent(LOGIN);
  assert.equal((await page.evaluate(remotePageInfo)).password, false);
  await page.focus("#email");
  assert.equal((await page.evaluate(remotePageInfo)).password, false);
  await page.focus("#pass");
  assert.equal((await page.evaluate(remotePageInfo)).password, true);
  await page.close();
});

test("el captcha: dónde está, en proporción de la pantalla; sin captcha, nada", { skip: skip() }, async () => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 900 } });
  await page.setContent(LOGIN);
  const info = await page.evaluate(remotePageInfo);
  assert.deepEqual(info.viewport, { width: 1000, height: 900 });
  assert.deepEqual(info.captcha, { x: 0.3, y: 250 / 900, w: 0.4, h: 580 / 900 });
  // Un captcha que quedó fuera de la vista (más abajo) no cuenta hasta que se desplaza.
  await page.evaluate(() => { document.getElementById("captcha-frame").style.top = "1500px"; });
  assert.equal((await page.evaluate(remotePageInfo)).captcha, null);
  await page.setContent("<!doctype html><body><p>Inicio de Facebook</p><iframe src='about:blank' title='Anuncio' style='width:300px;height:250px'></iframe></body>");
  assert.equal((await page.evaluate(remotePageInfo)).captcha, null);
  await page.close();
});
