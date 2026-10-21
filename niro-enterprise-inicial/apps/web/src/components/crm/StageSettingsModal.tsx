import { FormEvent, useEffect, useRef, useState } from 'react';
import { apiPatch, apiPost, ApiError } from '../../lib/api';
import { Modal } from '../Modal';
import { Ui } from '../Ui';
import type { Board, BoardStage, NotificationSetup } from './types';

const COLORS = ['#0284c7', '#f59e0b', '#10b981', '#8b5cf6', '#ef4444', '#06b6d4', '#ec4899', '#64748b'];
interface Preview { text: string; problem: string | null; usesOrder: boolean; unknown: string[] }

/** Configuración de una etapa: nombre, color y el aviso que recibe el contacto cuando su tarjeta entra a ella. */
export function StageSettingsModal({ board, stage, setup, onClose, onSaved, onChanged }: { board: Board; stage: BoardStage; setup: NotificationSetup; onClose: () => void; onSaved: () => void; onChanged: () => void }) {
  const [name, setName] = useState(stage.name);
  const [color, setColor] = useState(stage.color);
  const [notify, setNotify] = useState(stage.notifyEnabled);
  const [once, setOnce] = useState(stage.notifyOnce);
  const [template, setTemplate] = useState(stage.messageTemplate);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [activating, setActivating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editor = useRef<HTMLTextAreaElement>(null);

  // Vista previa con datos de ejemplo: la arma el servidor con las mismas reglas con las que después envía.
  useEffect(() => {
    if (!template.trim()) { setPreview(null); return; }
    const timer = setTimeout(() => {
      apiPost<Preview>(`/api/org/crm/stages/${stage.id}/preview`, { template }).then(setPreview).catch(() => setPreview(null));
    }, 350);
    return () => clearTimeout(timer);
  }, [template, stage.id]);

  function insert(variable: string) {
    const field = editor.current;
    const token = `{${variable}}`;
    if (!field) { setTemplate((cur) => cur + token); return; }
    const start = field.selectionStart ?? template.length;
    const end = field.selectionEnd ?? template.length;
    setTemplate(template.slice(0, start) + token + template.slice(end));
    requestAnimationFrame(() => { field.focus(); field.setSelectionRange(start + token.length, start + token.length); });
  }

  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      const res = await apiPatch<{ cancelled: number }>(`/api/org/crm/stages/${stage.id}`, { name, color, notifyEnabled: notify, notifyOnce: once, messageTemplate: template });
      void res;
      onSaved();
    } catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo guardar la etapa'); setBusy(false); }
  }

  // Un aviso sale solo con los tres interruptores prendidos. Desde acá se pueden activar los dos que no son de la etapa.
  async function activateMissing() {
    setActivating(true); setError(null);
    try {
      if (!setup.enabled) await apiPatch('/api/org/settings', { crmNotificationsEnabled: true });
      if (!board.notifyEnabled) await apiPatch(`/api/org/crm/boards/${board.id}`, { notifyEnabled: true });
      onChanged();
    } catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudieron activar las notificaciones'); }
    finally { setActivating(false); }
  }

  const blocked = [!setup.enabled && 'el interruptor general de Configuración', !board.notifyEnabled && `las notificaciones del tablero «${board.name}»`].filter(Boolean) as string[];
  return (
    <Modal title={`Etapa «${stage.name}»`} onClose={onClose} className="crm-stage-modal">
      <form onSubmit={save} className="crm-form">
        <div className="crm-form-row">
          <label className="field"><span>Nombre de la etapa</span>
            <input className="input" required maxLength={40} value={name} onChange={(e) => setName(e.target.value)} />
            <small className="crm-muted">Renombrar la etapa no envía ningún aviso.</small></label>
          <div className="field"><span>Color</span>
            <div className="crm-colors" role="radiogroup" aria-label="Color de la etapa">
              {COLORS.map((item) => <button key={item} type="button" role="radio" aria-checked={color === item} aria-label={`Color ${item}`} className={color === item ? 'on' : ''} style={{ background: item }} onClick={() => setColor(item)} />)}
            </div></div>
        </div>

        <fieldset className="crm-fieldset">
          <legend><Ui name="bell" size={15} /> Aviso al contacto</legend>
          <label className="transcribe-switch">
            <input type="checkbox" role="switch" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
            <span className="transcribe-track" />
            <span><b>Activar notificación al ingresar a esta etapa</b><small>{notify ? 'Cuando una tarjeta entre a esta etapa, el contacto recibe el mensaje de abajo.' : 'Apagado: mover una tarjeta a esta etapa no le avisa a nadie.'}</small></span>
          </label>
          {notify && blocked.length > 0 && (
            <div className="crm-callout warning">
              <Ui name="alert" size={16} />
              <span>Este aviso todavía no va a salir: falta activar {blocked.join(' y ')}.</span>
              <button type="button" className="btn small" disabled={activating} onClick={activateMissing}>{activating ? 'Activando…' : 'Activar ahora'}</button>
            </div>
          )}

          <label className="field"><span>Mensaje</span>
            <textarea ref={editor} className="input" rows={4} maxLength={setup.maxLength} value={template} onChange={(e) => setTemplate(e.target.value)}
              placeholder="Hola, {nombre_cliente} 👋 Tu pedido #{numero_pedido} ya está en preparación." />
          </label>
          <div className="crm-variables">
            <span>Variables:</span>
            {setup.variables.map((variable) => <button key={variable.key} type="button" className="crm-variable" title={variable.label} onClick={() => insert(variable.key)}>{`{${variable.key}}`}</button>)}
          </div>
          <p className="crm-muted">Si al momento de enviar falta un dato de una variable (por ejemplo, la tarjeta no tiene pedido), el mensaje <b>no se envía</b> y queda el motivo en el historial. El nombre de la etapa solo le llega al cliente si lo escribís en el mensaje.</p>

          {preview && (
            <div className="crm-preview">
              <span className="crm-preview-label">Vista previa (con datos de ejemplo)</span>
              <div className="crm-preview-bubble">{preview.text}</div>
              {preview.problem && <p className="crm-history-reason danger"><Ui name="alert" size={14} /> {preview.problem}</p>}
              {preview.usesOrder && <p className="crm-muted">Usa el número de pedido: solo sale en tarjetas que tengan un pedido asociado.</p>}
            </div>
          )}

          <label className="aff-terms-check crm-check"><input type="checkbox" checked={once} onChange={(e) => setOnce(e.target.checked)} /> Notificar solo la primera vez que la tarjeta ingrese a esta etapa (si vuelve atrás y entra de nuevo, no se repite).</label>
          <p className="crm-account"><Ui name="smartphone" size={14} /> Canal y cuenta de envío: WhatsApp · {setup.account.phone || 'sin número conectado'} {setup.account.connected ? <span className="ok">conectado</span> : <span className="bad">desconectado: los avisos quedan pendientes hasta reconectar</span>}</p>
        </fieldset>

        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div className="crm-form-actions">
          <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={busy}>{busy ? 'Guardando…' : 'Guardar etapa'}</button>
        </div>
      </form>
    </Modal>
  );
}
