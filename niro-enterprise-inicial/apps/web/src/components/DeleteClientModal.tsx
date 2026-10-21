import { FormEvent, useEffect, useState } from 'react';
import { apiGet, apiPost, ApiError } from '../lib/api';
import { formatFileSize } from '../lib/format';
import { formatGs } from './BillingGate';
import { Modal } from './Modal';
import { Ui } from './Ui';

interface DeletionInfo {
  id: string; name: string; phone: string | null; confirmWith: string; whatsappLinked: boolean; facebook: boolean; deleting?: boolean;
  counts: {
    users: number; contacts: number; conversations: number; messages: number; campaigns: number; crmCards: number;
    files: number; fileBytes: number; payments: number; paidPayments: number; paidTotal: number;
    referrals: number; ownCommissions: number; keptCommissions: number;
  };
}
interface DeletionResult { deleted: boolean; name: string; warnings: string[] }

const n = (count: number, one: string, many: string) => `${count.toLocaleString('es-PY')} ${count === 1 ? one : many}`;
const digitsOf = (value: string) => value.replace(/\D/g, '');
const plain = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
// La misma regla que aplica el servidor: el nombre (sin importar mayúsculas ni acentos) o el número completo.
function matches(info: DeletionInfo, typed: string) {
  if (!typed.trim()) return false;
  if (plain(typed) === plain(info.name) || plain(typed) === plain(info.confirmWith)) return true;
  const digits = digitsOf(typed);
  return Boolean(info.phone) && digits.length >= 8 && digits === info.phone;
}

/**
 * Eliminar un cliente con todos sus datos. Antes de borrar se muestra qué se va, y hay que escribir el nombre o el
 * número de la cuenta: es una acción que no se puede deshacer.
 */
export function DeleteClientModal({ clientId, title, onClose, onDeleted }: { clientId: string; title: string; onClose: () => void; onDeleted: () => void }) {
  const [info, setInfo] = useState<DeletionInfo | null>(null);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DeletionResult | null>(null);

  useEffect(() => {
    let alive = true;
    apiGet<{ deletion: DeletionInfo }>(`/api/superadmin/organizations/${clientId}/deletion`)
      .then((res) => { if (alive) setInfo(res.deletion); })
      .catch((err) => { if (alive) setError(err instanceof ApiError ? err.message : 'No se pudo consultar la cuenta.'); });
    return () => { alive = false; };
  }, [clientId]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!info || !matches(info, typed) || busy) return;
    setBusy(true); setError(null);
    try {
      setResult(await apiPost<DeletionResult>(`/api/superadmin/organizations/${clientId}/delete`, { confirm: typed }));
      onDeleted(); // la lista de atrás se actualiza enseguida: el cliente ya no está
    } catch (err) {
      // Una cuenta muy grande puede tardar más que el pedido: si se cortó la espera pero el borrado sigue (o ya
      // terminó), se espera el resultado real en vez de mostrar un error que no es cierto.
      const answered = err instanceof ApiError && err.status >= 400 && err.status < 500;
      if (!answered && (await finishedMeanwhile())) { setResult({ deleted: true, name: info.name, warnings: [] }); onDeleted(); return; }
      setError(err instanceof ApiError && err.status < 502 ? err.message : 'No se pudo eliminar la cuenta. Probá de nuevo.');
      setBusy(false);
    }
  }
  // true si la cuenta ya no existe; mientras el servidor diga que la sigue eliminando, espera (hasta 10 minutos).
  async function finishedMeanwhile() {
    let unreachable = 0;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      try {
        const state = await apiGet<{ deletion: DeletionInfo }>(`/api/superadmin/organizations/${clientId}/deletion`);
        if (!state.deletion.deleting) return false;
        unreachable = 0;
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return true;
        unreachable += 1;
        if (unreachable >= 5) return false; // el servidor no contesta: no se queda esperando para siempre
      }
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
    return false;
  }

  if (result) {
    return (
      <Modal title="Cuenta eliminada" onClose={onClose} className="sa-delete-modal">
        <div className="sa-delete">
          <p className="sa-delete-done"><Ui name="check-circle" size={20} /> <span><b>{title}</b> ya no existe en Niro: se borraron sus datos, sus archivos y sus accesos.</span></p>
          {result.warnings.map((warning) => <div key={warning} className="sa-delete-note warn"><Ui name="alert" size={15} /> <span>{warning}</span></div>)}
          <div className="sa-delete-actions"><button type="button" className="btn" onClick={onClose}>Listo</button></div>
        </div>
      </Modal>
    );
  }

  const c = info?.counts;
  return (
    <Modal title={`Eliminar a ${title}`} onClose={busy ? () => {} : onClose} className="sa-delete-modal">
      <form className="sa-delete" onSubmit={submit}>
        <div className="sa-delete-note danger"><Ui name="alert" size={16} /> <span>Se borra la cuenta completa y <b>no se puede deshacer</b>.</span></div>
        {!info && !error && <p className="sa-delete-loading">Revisando qué tiene esta cuenta…</p>}
        {info && c && (
          <>
            <div>
              <h4>Se va a borrar</h4>
              <ul className="sa-delete-list">
                <li><b>{n(c.users, 'usuario', 'usuarios')}</b>: {c.users === 1 ? 'pierde' : 'pierden'} el acceso en el momento.</li>
                <li><b>{n(c.contacts, 'contacto', 'contactos')}</b>, <b>{n(c.conversations, 'chat', 'chats')}</b> y <b>{n(c.messages, 'mensaje', 'mensajes')}</b>.</li>
                {c.files > 0 && <li><b>{n(c.files, 'archivo', 'archivos')}</b> ({formatFileSize(c.fileBytes)}): fotos, audios y documentos.</li>}
                <li>Sus campañas{c.campaigns > 0 && <> (<b>{c.campaigns.toLocaleString('es-PY')}</b>)</>}, sus tableros del CRM{c.crmCards > 0 && <> (<b>{n(c.crmCards, 'tarjeta', 'tarjetas')}</b>)</>}, respuestas rápidas, bot, llamadas y toda su configuración.</li>
                <li>{info.whatsappLinked ? <>Su <b>WhatsApp vinculado</b>: Niro se quita de los dispositivos de su teléfono.</> : 'Sus datos de conexión de WhatsApp (ahora no tiene el teléfono vinculado).'}</li>
                {info.facebook && <li>Su <b>panel de Facebook / Instagram</b>, con la sesión guardada, las publicaciones programadas y sus datos.</li>}
                {c.payments > 0 && <li><b>{n(c.payments, 'pago registrado', 'pagos registrados')}</b>{c.paidTotal > 0 ? <> ({formatGs(c.paidTotal)} cobrados): {c.payments === 1 ? 'deja' : 'dejan'} de contar en «Cobrado».</> : '.'}</li>}
                {(c.referrals > 0 || c.ownCommissions > 0) && <li>Su actividad como socio: {n(c.ownCommissions, 'comisión', 'comisiones')} y sus retiros.{c.referrals > 0 && <> {n(c.referrals, 'cliente que trajo queda', 'clientes que trajo quedan')} sin socio.</>}</li>}
              </ul>
            </div>
            {c.keptCommissions > 0 && <div className="sa-delete-note"><Ui name="info" size={15} /> <span>El socio que lo trajo <b>conserva</b> {c.keptCommissions === 1 ? 'la comisión que ya ganó' : `las ${c.keptCommissions} comisiones que ya ganó`} por este cliente.</span></div>}
            <label className="field">
              <span>Para confirmar, escribí <b className="sa-delete-key">{info.confirmWith}</b></span>
              <input className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} disabled={busy} aria-label={`Escribí ${info.confirmWith} para confirmar`} />
            </label>
          </>
        )}
        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div className="sa-delete-actions">
          <button type="button" className="btn secondary" onClick={onClose} disabled={busy}>Cancelar</button>
          <button className="btn danger" disabled={busy || !info || !matches(info, typed)}><Ui name="trash" size={15} /> {busy ? 'Eliminando…' : 'Eliminar definitivamente'}</button>
        </div>
      </form>
    </Modal>
  );
}
