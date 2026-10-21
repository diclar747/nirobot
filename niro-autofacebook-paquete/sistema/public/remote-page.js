// Ventana del Chrome del servidor en una pestaña propia, a pantalla completa (en vez del recuadro dentro del panel).
// ?modo=login (iniciar sesión / revisar Facebook) o ?modo=instagram&pagina=<id> (vincular Instagram a una página).
import { createRemoteView } from "./remote-view.js?v=0.9.32";
import { createSessionImport } from "./session-import.js?v=0.9.32";

const BASE = window.NIRO_BASE || "";
const params = new URLSearchParams(location.search);
const MODES = {
  login: { title: "Facebook en el servidor", hint: "Esta es la sesión de Facebook que usa Niro. Hacé clic sobre la imagen y escribí como en una ventana normal: las teclas van directo a Facebook." },
  instagram: { title: "Vincular Instagram (en el servidor)", hint: "Completá la vinculación en Business Suite. Al terminar tocá Listo y, en Niro, “Revisar ahora”." },
};
const mode = MODES[params.get("modo")] ? params.get("modo") : "login";

// Mismo tema y colores que el panel que abrió esta pestaña.
try {
  const source = window.opener?.document?.documentElement;
  if (source) for (const attr of ["data-theme", "data-accent", "style"]) { const value = source.getAttribute(attr); if (value) document.documentElement.setAttribute(attr, value); }
} catch { /* abierta sin panel: tema por defecto */ }

function toast(message, { error = false } = {}) {
  const node = document.createElement("div");
  node.className = `toast ${error ? "error" : ""}`;
  node.textContent = message;
  let stack = document.querySelector(".rv-toasts");
  if (!stack) { stack = document.createElement("div"); stack.className = "rv-toasts"; document.body.appendChild(stack); }
  stack.appendChild(node);
  setTimeout(() => node.remove(), error ? 9000 : 5000);
}

// "Conectar con mi sesión": pegar la sesión exportada desde el navegador propio (sin captcha), también desde acá.
const sessionImport = createSessionImport({ base: BASE, toast, onConnected: () => toast("Sesión conectada. Ya podés cerrar esta pestaña y volver a Niro.") });
const view = createRemoteView({ base: BASE, toast, refresh: async () => {}, onSessionImport: () => sessionImport.open() });
view.open({ ...MODES[mode], fullPage: true });

// Deja el Chrome del servidor en la página que corresponde (abre Facebook o Business Suite de esa página).
(async () => {
  const pageId = params.get("pagina");
  const [path, body] = mode === "instagram" && pageId ? ["/api/instagram/connect", { pageId }] : ["/api/browser/open", {}];
  // Quien abre esta ventana es quien inicia sesión en Facebook: el Chrome del servidor toma su hora e idioma antes
  // de abrirse (así Facebook ve un ingreso coherente con el lugar donde está la persona).
  try {
    await fetch(`${BASE}/api/browser/region`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, language: navigator.language, force: true }) });
  } catch { /* sin región: sigue con la del servidor */ }
  try {
    const response = await fetch(`${BASE}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || result.ok === false) toast(result.error || `No se pudo abrir Facebook en el servidor (HTTP ${response.status}).`, { error: true });
  } catch (error) {
    toast(error.message, { error: true });
  }
})();
