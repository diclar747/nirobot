import { useEffect, useRef, useState } from 'react';
import { getPushStatus, subscribeToPush } from '../lib/push';
import '../styles/push-prompt.css';

// Al abrir la app, si el navegador puede recibir notificaciones push y todavía no están activadas,
// mostramos un aviso para pedir permiso. El permiso real se pide solo cuando el usuario toca
// "Activar" (los navegadores exigen un gesto del usuario; no se puede forzar al cargar).
const DISMISS_KEY = 'niro_push_prompt_dismissed_at';
const DISMISS_MS = 7 * 24 * 60 * 60 * 1000; // si lo postergan, no volver a molestar por 7 días

function recentlyDismissed(): boolean {
  try {
    const ts = Number(localStorage.getItem(DISMISS_KEY) || 0);
    return ts > 0 && Date.now() - ts < DISMISS_MS;
  } catch {
    return false;
  }
}

export function PushPrompt() {
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const checked = useRef(false);

  useEffect(() => {
    if (checked.current) return;
    checked.current = true;
    if (recentlyDismissed()) return;
    let active = true;
    // Pequeño retraso para no competir con el primer render / otros avisos de bienvenida.
    const timer = window.setTimeout(() => {
      getPushStatus()
        .then((status) => { if (active && (status === 'default' || status === 'available')) setVisible(true); })
        .catch(() => {});
    }, 2500);
    return () => { active = false; window.clearTimeout(timer); };
  }, []);

  if (!visible) return null;

  function remindLater() {
    try { localStorage.setItem(DISMISS_KEY, String(Date.now())); } catch { /* sin storage: solo se cierra */ }
    setVisible(false);
  }

  async function enable() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await subscribeToPush();
      try { localStorage.removeItem(DISMISS_KEY); } catch { /* noop */ }
      setVisible(false);
    } catch (err) {
      // Permiso denegado u otro fallo: no insistir más y dejar un rastro para el log.
      console.error('[push-prompt]', err);
      setError('No se pudo activar. Podés habilitarlas desde los permisos del navegador.');
      try { localStorage.setItem(DISMISS_KEY, String(Date.now())); } catch { /* noop */ }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="push-prompt" role="dialog" aria-live="polite" aria-label="Activar notificaciones">
      <img className="push-prompt-logo" src="/icons/niro-192.png" alt="" width={40} height={40} />
      <div className="push-prompt-body">
        <strong className="push-prompt-title">Activá las notificaciones</strong>
        <p className="push-prompt-text">
          {error || 'Te avisamos de recordatorios y vencimientos aunque tengas Niro cerrado.'}
        </p>
        {!error && (
          <div className="push-prompt-actions">
            <button type="button" className="push-prompt-btn ghost" onClick={remindLater} disabled={busy}>Ahora no</button>
            <button type="button" className="push-prompt-btn primary" onClick={enable} disabled={busy}>
              {busy ? 'Activando…' : 'Activar'}
            </button>
          </div>
        )}
        {error && (
          <div className="push-prompt-actions">
            <button type="button" className="push-prompt-btn ghost" onClick={() => setVisible(false)}>Entendido</button>
          </div>
        )}
      </div>
      <button type="button" className="push-prompt-close" onClick={remindLater} aria-label="Cerrar">×</button>
    </div>
  );
}
