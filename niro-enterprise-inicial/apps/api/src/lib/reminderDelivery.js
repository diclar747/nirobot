// Envío compartido de recordatorios (Agenda y Movimientos): WhatsApp al chat contigo mismo por la línea que
// corresponde (ver whatsapp.sendSelfReminder) y notificación push a los que administran la cuenta.
// Devuelve si llegó por algún lado: "enviado" solo cuando de verdad salió (antes un push sin dispositivos
// suscriptos o sin claves contaba como entregado).

const push = require('./push');

const RETRY_MS = 3 * 60 * 1000; // si no llegó por ningún lado, se vuelve a intentar a los 3 min

async function deliverReminder({ organizationId, channel, targetPhone, text, pushPayload, logTag }) {
  let waOk = false;
  let waError = null;
  // WHATSAPP y BOTH van por WhatsApp. PUSH también lo intenta: esos avisos se guardaban como PUSH solo porque la
  // línea estaba caída al crearlos (no es una elección del usuario), y si ahora está conectada conviene que lleguen.
  try {
    await require('./whatsapp').sendSelfReminder(organizationId, targetPhone, text);
    waOk = true;
  } catch (err) {
    waError = err && err.message ? err.message : String(err);
    console.warn(`[${logTag}] WhatsApp no salió:`, waError);
  }
  let pushed = 0;
  if (channel !== 'WHATSAPP' || !waOk) {
    pushed = await push.sendToOrgManagers(organizationId, pushPayload, { skipOnline: false }).catch((err) => {
      console.warn(`[${logTag}] push falló:`, err && err.message ? err.message : err);
      return 0;
    });
  }
  return { delivered: waOk || pushed > 0, waOk, pushed: Number(pushed) || 0, waError };
}

module.exports = { deliverReminder, RETRY_MS };
