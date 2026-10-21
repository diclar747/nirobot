// Una publicación programada que falla no debe frenar la programación: lo pasajero se reintenta solo,
// lo permanente falla enseguida y nunca se reintenta algo que pudo haber salido (se duplicaría).
// Uso: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldRetry, retryDelayMs, MAX_JOB_ATTEMPTS } from "../schedule-retry.mjs";

const page = (message, extra = {}) => ({ message, attempts: 1, viaWhatsapp: false, finalClickAttempted: false, ...extra });

test("fallas de Business Suite antes del botón final se reintentan", () => {
  for (const message of [
    "Facebook no mostró el botón final para la publicación. Botones visibles: Siguiente.",
    "Business Suite no mostró el editor de Diclar. Verificá que la cuenta administre la página.",
    "Facebook no mostró el campo para escribir la publicación.",
    "locator.click: Timeout 30000ms exceeded.",
    "Business Suite no habilitó el botón para publicar (revisá el archivo).",
  ]) assert.equal(shouldRetry(page(message)), true, message);
});

test("errores del destino fallan enseguida", () => {
  for (const message of [
    "Tu solicitud para unirte todavía está pendiente: no podés publicar hasta que te aprueben.",
    "El grupo está en pausa: un administrador desactivó las publicaciones.",
    "Requiere reconexión: @cuenta no está conectada.",
    "Business Suite pide reconectar @cd.diclar: Volvé a conectar tu cuenta de Instagram",
    "La cuenta @cd.diclar ya no aparece en Business Suite. Reconectá Instagram.",
    "El destino de la programación ya no está disponible.",
  ]) assert.equal(shouldRetry(page(message)), false, message);
});

test("después del clic final no se reintenta (podría duplicar)", () => {
  assert.equal(shouldRetry(page("locator.click: Timeout 30000ms exceeded.", { finalClickAttempted: true })), false);
  assert.equal(shouldRetry(page("Business Suite informó un error al publicar en Instagram.", { finalClickAttempted: true })), false);
});

test("un corte por tiempo no se reintenta: la tarea sigue de fondo", () => {
  assert.equal(shouldRetry(page("Facebook tardó demasiado en publicar la programación.")), false);
  assert.equal(shouldRetry(page("Instagram sigue procesando: revisá antes de reintentar para no duplicar.")), false);
});

test("caída del navegador se reintenta incluso por WhatsApp; otros errores de WhatsApp no", () => {
  assert.equal(shouldRetry(page("page.goto: Timeout 45000ms exceeded.", { finalClickAttempted: true })), true);
  assert.equal(shouldRetry(page("Niro no responde (WhatsApp)", { viaWhatsapp: true })), true);
  assert.equal(shouldRetry(page("El número no está conectado", { viaWhatsapp: true })), false);
});

test("como mucho MAX_JOB_ATTEMPTS intentos, con espera creciente", () => {
  assert.equal(shouldRetry(page("Facebook no mostró el botón final para la publicación.", { attempts: MAX_JOB_ATTEMPTS - 1 })), true);
  assert.equal(shouldRetry(page("Facebook no mostró el botón final para la publicación.", { attempts: MAX_JOB_ATTEMPTS })), false);
  assert.equal(retryDelayMs(1), 2 * 60_000);
  assert.equal(retryDelayMs(2), 4 * 60_000);
});

test("sin confirmación de Facebook después del clic final no se reintenta sola; antes del clic sí", () => {
  // Después de apretar "Publicar" pudo haber salido: repetirla la duplicaría. Queda fallida para revisar.
  assert.equal(shouldRetry(page("Facebook no confirmó la publicación (el cuadro para publicar quedó abierto). Revisá en Facebook si salió antes de reintentar.", { finalClickAttempted: true })), false);
  // Fallas de preparación (antes del clic): se reintentan.
  assert.equal(shouldRetry(page("Facebook no mostró el campo para escribir el texto junto al archivo adjunto.")), true);
  assert.equal(shouldRetry(page("Business Suite no abrió el editor de @claudiodickel. Se reintenta.")), true);
  assert.equal(shouldRetry(page("Business Suite no abrió el editor de la página pedida.")), true);
});

test("el límite temporal de Facebook (protección contra spam) no se reintenta: insistir lo agrava", () => {
  const message = "Facebook limitó temporalmente lo que tu perfil puede publicar (protección contra spam) y no aceptó esta publicación. No es una falla de Niro: hay que esperar a que Facebook levante el límite y bajar el ritmo en grupos ajenos.";
  assert.equal(shouldRetry(page(message)), false);
  assert.equal(shouldRetry(page(message, { finalClickAttempted: true })), false);
});
