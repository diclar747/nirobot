// Qué hacer con una publicación programada que falló: reintentarla en unos minutos o darla por fallida.

// Errores de carga/navegador.
export const RETRYABLE_ERROR = /page\.goto: Timeout|Target page, context or browser has been closed|browser has disconnected|net::ERR_|Navigation failed|Chrome no responde|Niro no responde \(WhatsApp\)|no dejó apretar el botón/i;
// Problemas del destino que reintentar no arregla: fallan enseguida y la cola sigue con el resto.
export const PERMANENT_ERROR = /limitó temporalmente lo que tu perfil|solicitud para unirte|grupo está en pausa|desactivó las publicaciones|ya no está disponible|Requiere reconexión|pide reconectar|Reconectá Instagram|no tiene un identificador|Actualizá la lista de páginas|no tiene una sesión activa|no puede superar|Escribí el texto|No pude dejar solo la página/i;
// Corte por tiempo: la tarea sigue corriendo de fondo y podría terminar publicando.
const TIMED_OUT = /tardó demasiado|sigue procesando/i;

export const MAX_JOB_ATTEMPTS = 3;

// finalClickAttempted: ya se apretó el botón final ("Publicar"/"Compartir"); desde ahí pudo haber salido y
// reintentar la duplicaría. Antes de ese clic (editor que no apareció, botón que no cargó…) no salió nada.
export function shouldRetry({ message = "", attempts = 0, viaWhatsapp = false, finalClickAttempted = false }) {
  if (attempts >= MAX_JOB_ATTEMPTS || PERMANENT_ERROR.test(message)) return false;
  if (RETRYABLE_ERROR.test(message)) return true;
  return !viaWhatsapp && !TIMED_OUT.test(message) && !finalClickAttempted;
}

export function retryDelayMs(attempts) {
  return 2 * 60_000 * Math.max(1, attempts);
}
