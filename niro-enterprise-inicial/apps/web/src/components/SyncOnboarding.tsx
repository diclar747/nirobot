import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiGet, apiPatch, ApiError } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { Modal } from './Modal';
import { Ui, type UiIconName } from './Ui';
import '../styles/sync-settings.css';

type SyncType = 'contacts' | 'message_history' | 'groups' | 'avatars' | 'statuses';
interface State { connected: boolean; decided: boolean }

const OPTIONS: { type: SyncType; icon: UiIconName; title: string; text: string }[] = [
  { type: 'contacts', icon: 'contact', title: 'Contactos', text: 'Los contactos que WhatsApp entregue de tu teléfono.' },
  { type: 'message_history', icon: 'chat', title: 'Historial de chats', text: 'Los mensajes anteriores. WhatsApp los entrega solo al vincular el número: si lo activás ahora, se importan la próxima vez que lo vincules.' },
  { type: 'groups', icon: 'users', title: 'Grupos', text: 'Tus grupos con sus participantes.' },
  { type: 'avatars', icon: 'image', title: 'Fotos de perfil', text: 'Las fotos de tus contactos y grupos.' },
  { type: 'statuses', icon: 'clock', title: 'Estados', text: 'Los estados que publiquen tus contactos, desde ahora.' }
];
const NONE: Record<SyncType, boolean> = { contacts: false, message_history: false, groups: false, avatars: false, statuses: false };

/**
 * Primera vez que una cuenta conecta su WhatsApp: se le pregunta qué quiere traer de su teléfono. Mientras no elija,
 * no se descarga nada (solo entran los mensajes nuevos). Lo que active se baja solo, de a poco y sin avisos.
 */
export function SyncOnboarding() {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState(NONE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const allowed = Boolean(user && ['OWNER', 'ADMIN'].includes(user.role) && user.organization?.services?.whatsapp !== false);

  useEffect(() => {
    if (!allowed) return undefined;
    let alive = true;
    let timer: number | undefined;
    // Recién vinculado, WhatsApp puede tardar unos segundos en quedar conectado: se vuelve a mirar un par de veces.
    const check = (attempt: number) => {
      apiGet<State>('/api/org/sync').then((state) => {
        if (!alive || state.decided) return;
        if (state.connected) setOpen(true);
        else if (attempt < 6) timer = window.setTimeout(() => check(attempt + 1), 15000);
      }).catch(() => {});
    };
    check(0);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [allowed]);

  async function save(flags: Record<SyncType, boolean>) {
    setBusy(true); setError(null);
    try {
      await apiPatch('/api/org/sync', { ...Object.fromEntries(Object.entries(flags).filter(([, on]) => on)), decided: true });
      setOpen(false);
    } catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo guardar. Probá de nuevo.'); }
    finally { setBusy(false); }
  }

  if (!open) return null;
  const any = Object.values(choice).some(Boolean);
  return (
    <Modal title="¿Qué querés traer de tu WhatsApp?" onClose={() => setOpen(false)} className="sync-onboarding-modal">
      <div className="sync-onboarding">
        <p className="sync-onboarding-lead">Tu número ya está conectado y los mensajes nuevos llegan con normalidad. <b>Hasta ahora no se descargó nada de tu teléfono.</b> Elegí qué querés importar: se baja solo, de a poco y sin avisos ni sonidos.</p>
        <div className="sync-onboarding-list">
          {OPTIONS.map((option) => (
            <label key={option.type} className={`sync-row ${choice[option.type] ? 'on' : ''}`}>
              <span className="sync-ico"><Ui name={option.icon} size={18} /></span>
              <span className="sync-row-text"><b>{option.title}</b><small>{option.text}</small></span>
              <span className="sync-switch">
                <input type="checkbox" role="switch" aria-label={option.title} checked={choice[option.type]} disabled={busy} onChange={(e) => setChoice({ ...choice, [option.type]: e.target.checked })} />
                <span className="sync-track" />
              </span>
            </label>
          ))}
        </div>
        <p className="sync-onboarding-note">Lo podés cambiar cuando quieras en <Link to="/settings" onClick={() => setOpen(false)}>Configuración → Sincronización</Link>, y borrar lo importado sin tocar tu teléfono.</p>
        {error && <div className="alert error" role="alert">{error}</div>}
        <div className="sync-modal-actions">
          <button type="button" className="btn secondary" disabled={busy} onClick={() => save(NONE)}>No importar nada</button>
          <button type="button" className="btn" disabled={busy || !any} onClick={() => save(choice)}>{busy ? 'Guardando…' : 'Importar lo elegido'}</button>
        </div>
      </div>
    </Modal>
  );
}
