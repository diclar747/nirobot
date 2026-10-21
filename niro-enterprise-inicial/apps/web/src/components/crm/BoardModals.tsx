import { FormEvent, useEffect, useState } from 'react';
import { apiDelete, apiGet, apiPatch, apiPost, ApiError } from '../../lib/api';
import { contactLabel, formatPhone } from '../../lib/format';
import { useAlerts } from '../../context/AlertContext';
import { Modal } from '../Modal';
import { Ui } from '../Ui';
import type { Contact, Conversation, Order } from '../../types';
import { fmtWhen, newMoveId, type Board, type BoardCard, type BoardStage, type NotificationSetup, type StageNotification } from './types';

const PRESETS: { label: string; name: string; stages: string[] }[] = [
  { label: 'Pedidos', name: 'Pedidos', stages: ['Recibido', 'En cocina', 'Listo', 'En camino', 'Entregado'] },
  { label: 'Ventas', name: 'Ventas', stages: ['Nuevo contacto', 'Contactado', 'Propuesta enviada', 'Cliente activo'] },
  { label: 'Servicios', name: 'Servicios', stages: ['Solicitud recibida', 'En proceso', 'Finalizado'] }
];
const message = (err: unknown, fallback: string) => (err instanceof ApiError ? err.message : fallback);

/** Tablero nuevo: nombre del proceso y sus etapas (con ejemplos para arrancar rápido). */
export function NewBoardModal({ onClose, onCreated }: { onClose: () => void; onCreated: (board: Board) => void }) {
  const [name, setName] = useState('');
  const [stages, setStages] = useState<string[]>(['', '', '']);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try { onCreated((await apiPost<{ board: Board }>('/api/org/crm/boards', { name, stages: stages.map((s) => s.trim()).filter(Boolean) })).board); }
    catch (err) { setError(message(err, 'No se pudo crear el tablero')); setBusy(false); }
  }
  return (
    <Modal title="Nuevo tablero" onClose={onClose}>
      <form onSubmit={submit} className="crm-form">
        <p className="crm-muted">Se agrega como una pestaña más y empieza vacío: no reemplaza al embudo de ventas ni a tus otros tableros. El nombre identifica el proceso y las columnas son sus etapas; después podés renombrarlas y escribir el mensaje de cada una.</p>
        <div className="crm-presets"><span>Empezar con un ejemplo:</span>
          {PRESETS.map((preset) => <button key={preset.label} type="button" className="btn secondary small" onClick={() => { setName(preset.name); setStages(preset.stages); }}>{preset.label}</button>)}
        </div>
        <label className="field"><span>Nombre del tablero</span><input className="input" required minLength={2} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="Ej.: Pedidos" /></label>
        <div className="field"><span>Etapas (en orden)</span>
          <div className="crm-stage-list">
            {stages.map((stage, index) => (
              <div key={index} className="crm-stage-list-row">
                <span className="crm-stage-number">{index + 1}</span>
                <input className="input" maxLength={40} value={stage} onChange={(e) => setStages(stages.map((s, i) => (i === index ? e.target.value : s)))} placeholder={`Etapa ${index + 1}`} aria-label={`Nombre de la etapa ${index + 1}`} />
                <button type="button" className="btn secondary small" disabled={stages.length <= 2} onClick={() => setStages(stages.filter((_, i) => i !== index))} aria-label={`Quitar la etapa ${index + 1}`}><Ui name="x" size={14} /></button>
              </div>
            ))}
          </div>
          {stages.length < 12 && <button type="button" className="btn secondary small" onClick={() => setStages([...stages, ''])}><Ui name="plus" size={14} /> Agregar etapa</button>}
        </div>
        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div className="crm-form-actions">
          <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={busy}>{busy ? 'Creando…' : 'Crear tablero'}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Ajustes de un tablero: nombre, interruptor de avisos y, en los tableros propios, sus etapas. */
export function BoardSettingsModal({ board, setup, onClose, onChanged, onDeleted, onEditStage }: {
  board: Board; setup: NotificationSetup; onClose: () => void; onChanged: () => void; onDeleted: () => void; onEditStage: (stage: BoardStage) => void;
}) {
  const [name, setName] = useState(board.name);
  const [newStage, setNewStage] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const custom = board.kind === 'custom';
  const { confirm } = useAlerts();

  async function run(task: () => Promise<unknown>, fallback: string) {
    setBusy(true); setError(null);
    try { await task(); onChanged(); } catch (err) { setError(message(err, fallback)); } finally { setBusy(false); }
  }
  const move = (index: number, delta: number) => {
    const ids = board.stages.map((s) => s.id);
    const [item] = ids.splice(index, 1);
    ids.splice(index + delta, 0, item);
    return run(() => apiPost(`/api/org/crm/boards/${board.id}/stages/reorder`, { stageIds: ids }), 'No se pudo reordenar');
  };
  async function removeBoard() {
    if (!(await confirm({ title: 'Eliminar tablero', message: `¿Eliminar el tablero «${board.name}»? Solo se puede si no tiene tarjetas activas. Los contactos y las conversaciones no se tocan.`, confirmLabel: 'Eliminar', tone: 'danger' }))) return;
    setBusy(true); setError(null);
    try { await apiDelete(`/api/org/crm/boards/${board.id}`); onDeleted(); } catch (err) { setError(message(err, 'No se pudo eliminar el tablero')); setBusy(false); }
  }

  return (
    <Modal title={`Tablero «${board.name}»`} onClose={onClose} className="crm-stage-modal">
      <div className="crm-form">
        <form className="crm-inline" onSubmit={(e) => { e.preventDefault(); run(() => apiPatch(`/api/org/crm/boards/${board.id}`, { name }), 'No se pudo renombrar'); }}>
          <label className="field"><span>Nombre del tablero</span><input className="input" required minLength={2} maxLength={60} value={name} onChange={(e) => setName(e.target.value)} /></label>
          <button className="btn secondary" disabled={busy || name.trim() === board.name}>Renombrar</button>
        </form>
        <p className="crm-muted">Renombrar el tablero o una etapa no envía notificaciones.</p>

        <label className="transcribe-switch">
          <input type="checkbox" role="switch" checked={board.notifyEnabled} disabled={busy} onChange={(e) => run(() => apiPatch(`/api/org/crm/boards/${board.id}`, { notifyEnabled: e.target.checked }), 'No se pudo cambiar')} />
          <span className="transcribe-track" />
          <span><b>Notificaciones de este tablero</b><small>{board.notifyEnabled ? 'Activadas: cada etapa avisa si tiene su propio aviso prendido.' : 'Apagadas: ninguna etapa de este tablero avisa. Apagarlas cancela los avisos que estuvieran en cola.'}</small></span>
        </label>
        {board.notifyEnabled && !setup.enabled && (
          <div className="crm-callout warning">
            <Ui name="alert" size={16} />
            <span>Falta el interruptor general «Activar notificaciones del CRM» (también está en Configuración).</span>
            <button type="button" className="btn small" disabled={busy} onClick={() => run(() => apiPatch('/api/org/settings', { crmNotificationsEnabled: true }), 'No se pudo activar')}>Activar ahora</button>
          </div>
        )}

        <div className="field"><span>Etapas</span>
          <div className="crm-stage-list">
            {board.stages.map((stage, index) => (
              <div key={stage.id} className="crm-stage-list-row">
                <span className="crm-board-column-dot" style={{ background: stage.color }} />
                <span className="crm-stage-list-name"><b>{stage.name}</b><small>{stage.cards} tarjeta{stage.cards === 1 ? '' : 's'} · {stage.notifyEnabled ? 'avisa al contacto' : 'sin aviso'}</small></span>
                {custom && <button type="button" className="btn secondary small" disabled={busy || index === 0} onClick={() => move(index, -1)} aria-label={`Subir ${stage.name}`}>↑</button>}
                {custom && <button type="button" className="btn secondary small" disabled={busy || index === board.stages.length - 1} onClick={() => move(index, 1)} aria-label={`Bajar ${stage.name}`}>↓</button>}
                <button type="button" className="btn secondary small" onClick={() => onEditStage(stage)}><Ui name="edit" size={14} /> Mensaje</button>
                {custom && <button type="button" className="btn secondary small" disabled={busy || board.stages.length <= 2} onClick={async () => { if (await confirm({ title: 'Eliminar etapa', message: `¿Eliminar la etapa «${stage.name}»? Solo se puede si está vacía.`, confirmLabel: 'Eliminar', tone: 'danger' })) run(() => apiDelete(`/api/org/crm/stages/${stage.id}`), 'No se pudo eliminar la etapa'); }} aria-label={`Eliminar ${stage.name}`}><Ui name="trash" size={14} /></button>}
              </div>
            ))}
          </div>
          {custom ? (
            <form className="crm-inline" onSubmit={(e) => { e.preventDefault(); if (newStage.trim()) run(async () => { await apiPost(`/api/org/crm/boards/${board.id}/stages`, { name: newStage }); setNewStage(''); }, 'No se pudo agregar la etapa'); }}>
              <input className="input" maxLength={40} value={newStage} onChange={(e) => setNewStage(e.target.value)} placeholder="Nueva etapa" aria-label="Nombre de la nueva etapa" />
              <button className="btn secondary" disabled={busy || !newStage.trim()}><Ui name="plus" size={14} /> Agregar etapa</button>
            </form>
          ) : <p className="crm-muted">Las cinco etapas del embudo de ventas están ligadas al estado de cada conversación: se pueden renombrar y configurar, no agregar ni quitar.</p>}
        </div>

        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div className="crm-form-actions">
          {custom && <button type="button" className="btn secondary" disabled={busy} onClick={removeBoard}><Ui name="trash" size={14} /> Eliminar tablero</button>}
          <button type="button" className="btn" onClick={onClose}>Listo</button>
        </div>
      </div>
    </Modal>
  );
}

type Scope = 'board' | 'stage' | 'before';

/** «Limpiar tablero»: archiva tarjetas (todo, una etapa o por fecha). No borra nada ni envía notificaciones. */
export function CleanBoardModal({ board, onClose, onDone }: { board: Board; onClose: () => void; onDone: (archived: number) => void }) {
  const [scope, setScope] = useState<Scope>('board');
  const [stageId, setStageId] = useState(board.stages[0]?.id || '');
  const [before, setBefore] = useState('');
  const [count, setCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = scope === 'board' || (scope === 'stage' && stageId) || (scope === 'before' && before);

  useEffect(() => {
    setCount(null);
    if (!ready) return;
    const params = new URLSearchParams({ scope, ...(scope === 'stage' ? { stageId } : {}), ...(scope === 'before' ? { before } : {}) });
    let alive = true;
    apiGet<{ count: number }>(`/api/org/crm/boards/${board.id}/archive-count?${params}`).then((data) => { if (alive) setCount(data.count); }).catch((err) => { if (alive) setError(message(err, 'No se pudo contar las tarjetas')); });
    return () => { alive = false; };
  }, [scope, stageId, before, board.id, ready]);

  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      const res = await apiPost<{ archived: number }>(`/api/org/crm/boards/${board.id}/archive`, { scope, ...(scope === 'stage' ? { stageId } : {}), ...(scope === 'before' ? { before } : {}), confirm: true });
      onDone(res.archived);
    } catch (err) { setError(message(err, 'No se pudo limpiar el tablero')); setBusy(false); }
  }
  const what = scope === 'board' ? 'de este tablero' : scope === 'stage' ? `de la etapa «${board.stages.find((s) => s.id === stageId)?.name || ''}»` : 'anteriores a esa fecha';
  return (
    <Modal title={`Limpiar «${board.name}»`} onClose={onClose}>
      <form onSubmit={submit} className="crm-form">
        <div className="crm-options" role="radiogroup" aria-label="Qué limpiar">
          <label className={scope === 'board' ? 'on' : ''}><input type="radio" name="scope" checked={scope === 'board'} onChange={() => setScope('board')} /> <span><b>Todo el tablero</b><small>Archiva todas las tarjetas y lo deja vacío.</small></span></label>
          <label className={scope === 'stage' ? 'on' : ''}><input type="radio" name="scope" checked={scope === 'stage'} onChange={() => setScope('stage')} /> <span><b>Una etapa</b><small>Solo las tarjetas de una columna.</small></span></label>
          <label className={scope === 'before' ? 'on' : ''}><input type="radio" name="scope" checked={scope === 'before'} onChange={() => setScope('before')} /> <span><b>Por fecha</b><small>Las tarjetas sin movimiento desde antes de una fecha.</small></span></label>
        </div>
        {scope === 'stage' && <label className="field"><span>Etapa</span><select className="input" value={stageId} onChange={(e) => setStageId(e.target.value)}>{board.stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>}
        {scope === 'before' && <label className="field"><span>Archivar las anteriores al</span><input className="input" type="date" required value={before} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setBefore(e.target.value)} /></label>}

        <div className="crm-callout">
          <Ui name="info" size={16} />
          <span>{count === null ? (ready ? 'Contando tarjetas…' : 'Elegí qué limpiar.') : <>{count === 1 ? 'Se archivará' : 'Se archivarán'} <b>{count}</b> tarjeta{count === 1 ? '' : 's'} {what}. Sus contactos, conversaciones e historial se conservarán. Esta acción no enviará notificaciones.</>}</span>
        </div>
        <p className="crm-muted">Las columnas y la configuración del tablero quedan igual. Las tarjetas archivadas se pueden consultar y restaurar desde «Archivadas».</p>
        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div className="crm-form-actions">
          <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={busy || !count}>{busy ? 'Archivando…' : count ? `Archivar ${count} tarjeta${count === 1 ? '' : 's'}` : 'Nada para archivar'}</button>
        </div>
      </form>
    </Modal>
  );
}

interface Archived { kind: 'funnel' | 'custom'; cards?: BoardCard[]; conversations?: (Conversation & { stageKey: string; crmArchivedAt?: string | null })[] }

/** Tarjetas archivadas de un tablero: consultar y restaurar (restaurar no envía notificaciones). */
export function ArchivedModal({ board, onClose, onRestored }: { board: Board; onClose: () => void; onRestored: () => void }) {
  const [data, setData] = useState<Archived | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => apiGet<Archived>(`/api/org/crm/boards/${board.id}/archived`).then(setData).catch((err) => setError(message(err, 'No se pudieron cargar las archivadas')));
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [board.id]);

  async function restore(body: { ids?: string[]; all?: boolean }, key: string) {
    setBusy(key); setError(null);
    try { await apiPost(`/api/org/crm/boards/${board.id}/restore`, body); await load(); onRestored(); }
    catch (err) { setError(message(err, 'No se pudo restaurar')); }
    finally { setBusy(null); }
  }
  const rows = data
    ? data.kind === 'funnel'
      ? (data.conversations || []).map((c) => ({ id: c.id, name: contactLabel(c.contact), detail: c.contact.phone ? formatPhone(c.contact.phone) : 'Sin teléfono', stage: board.stages.find((s) => s.systemKey === c.stageKey)?.name || '', when: c.crmArchivedAt || null }))
      : (data.cards || []).map((c) => ({ id: c.id, name: c.title || c.contact?.name || c.contact?.phone || 'Sin nombre', detail: c.order ? `Pedido #${c.order.number}` : c.contact?.phone ? formatPhone(c.contact.phone) : '', stage: c.stageName || '', when: c.archivedAt }))
    : [];
  return (
    <Modal title={`Archivadas de «${board.name}»`} onClose={onClose} className="crm-stage-modal">
      <div className="crm-form">
        <p className="crm-muted">Restaurar devuelve la tarjeta a la etapa donde estaba. No se le envía ninguna notificación al contacto.</p>
        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        {!data ? <p className="crm-muted">Cargando…</p> : rows.length === 0 ? <p className="crm-muted">No hay tarjetas archivadas en este tablero.</p> : (
          <>
            <div className="crm-archived">
              {rows.map((row) => (
                <div key={row.id} className="crm-archived-row">
                  <span><b>{row.name}</b><small>{[row.detail, row.stage && `estaba en ${row.stage}`, row.when && `archivada ${fmtWhen(row.when)}`].filter(Boolean).join(' · ')}</small></span>
                  <button type="button" className="btn secondary small" disabled={busy !== null} onClick={() => restore({ ids: [row.id] }, row.id)}>{busy === row.id ? 'Restaurando…' : 'Restaurar'}</button>
                </div>
              ))}
            </div>
            <div className="crm-form-actions">
              <button type="button" className="btn secondary" disabled={busy !== null} onClick={() => restore({ all: true }, 'all')}>{busy === 'all' ? 'Restaurando…' : `Restaurar las ${rows.length}`}</button>
              <button type="button" className="btn" onClick={onClose}>Listo</button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

/** Tarjeta nueva en un tablero propio: contacto, etapa y (opcional) el pedido que acompaña. */
export function AddCardModal({ board, onClose, onCreated }: { board: Board; onClose: () => void; onCreated: (card: BoardCard, notification: StageNotification | null) => void }) {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<Contact[]>([]);
  const [contact, setContact] = useState<Contact | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [orderId, setOrderId] = useState('');
  const [stageId, setStageId] = useState(board.stages[0]?.id || '');
  const [title, setTitle] = useState('');
  const [notify, setNotify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const stage = board.stages.find((s) => s.id === stageId);

  useEffect(() => {
    if (contact || query.trim().length < 2) { setResults([]); return; }
    const timer = setTimeout(() => {
      apiGet<{ contacts: Contact[] }>(`/api/org/contacts?limit=8&q=${encodeURIComponent(query.trim())}`).then((data) => setResults(data.contacts)).catch(() => setResults([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [query, contact]);
  useEffect(() => {
    setOrders([]); setOrderId('');
    if (!contact) return;
    apiGet<{ orders: Order[] }>(`/api/org/orders?contactId=${contact.id}`).then((data) => setOrders(data.orders)).catch(() => {});
  }, [contact]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!contact) { setError('Elegí un contacto.'); return; }
    setBusy(true); setError(null);
    try {
      const res = await apiPost<{ card: BoardCard; notification: StageNotification | null }>(`/api/org/crm/boards/${board.id}/cards`, { contactId: contact.id, stageId, orderId: orderId || null, title: title.trim() || undefined, notify, moveId: newMoveId() });
      onCreated(res.card, res.notification);
    } catch (err) { setError(message(err, 'No se pudo crear la tarjeta')); setBusy(false); }
  }
  return (
    <Modal title={`Nueva tarjeta en «${board.name}»`} onClose={onClose}>
      <form onSubmit={submit} className="crm-form">
        {contact ? (
          <div className="crm-picked"><span><b>{contactLabel(contact)}</b><small>{contact.phone ? formatPhone(contact.phone) : 'Sin teléfono'}</small></span><button type="button" className="btn secondary small" onClick={() => { setContact(null); setQuery(''); }}>Cambiar</button></div>
        ) : (
          <label className="field"><span>Contacto</span>
            <input className="input" autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar por nombre o teléfono…" />
            {results.length > 0 && <div className="crm-results">{results.map((item) => <button key={item.id} type="button" onClick={() => setContact(item)}><b>{contactLabel(item)}</b><small>{item.phone ? formatPhone(item.phone) : 'Sin teléfono'}</small></button>)}</div>}
            {query.trim().length >= 2 && results.length === 0 && <small className="crm-muted">Sin resultados. El contacto tiene que existir en Contactos.</small>}
          </label>
        )}
        <div className="crm-form-row">
          <label className="field"><span>Etapa</span><select className="input" value={stageId} onChange={(e) => setStageId(e.target.value)}>{board.stages.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
          <label className="field"><span>Pedido asociado (opcional)</span>
            <select className="input" value={orderId} disabled={!contact} onChange={(e) => setOrderId(e.target.value)}>
              <option value="">{contact ? (orders.length ? 'Sin pedido' : 'Este contacto no tiene pedidos') : 'Elegí primero el contacto'}</option>
              {orders.map((o) => <option key={o.id} value={o.id}>#{o.id.slice(-6).toUpperCase()} · {new Date(o.createdAt).toLocaleDateString('es-PY')} · {o.total.toLocaleString('es-PY')} Gs</option>)}
            </select></label>
        </div>
        <label className="field"><span>Título (opcional)</span><input className="input" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Ej.: Pedido para retirar a las 20 h" /></label>
        <label className="aff-terms-check crm-check"><input type="checkbox" checked={notify} disabled={!stage?.notifyEnabled} onChange={(e) => setNotify(e.target.checked)} /> Avisarle al contacto que ingresó a «{stage?.name}»{!stage?.notifyEnabled && ' (esta etapa no tiene aviso activado)'}. Por defecto, crear una tarjeta no envía nada.</label>
        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div className="crm-form-actions">
          <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={busy || !contact}>{busy ? 'Creando…' : 'Crear tarjeta'}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Mover todas las tarjetas de una etapa a otra. Hay que elegir expresamente si se avisa a los contactos. */
export function BulkMoveModal({ board, fromStage, onClose, onDone }: { board: Board; fromStage: BoardStage; onClose: () => void; onDone: (moved: number, notifications: number) => void }) {
  const others = board.stages.filter((s) => s.id !== fromStage.id);
  const [toStageId, setToStageId] = useState(others[0]?.id || '');
  const [notify, setNotify] = useState<'' | 'yes' | 'no'>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const target = board.stages.find((s) => s.id === toStageId);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!notify) { setError('Elegí si querés notificar a los contactos.'); return; }
    setBusy(true); setError(null);
    try {
      const res = await apiPost<{ moved: number; notifications: number }>(`/api/org/crm/boards/${board.id}/bulk-move`, { fromStageId: fromStage.id, toStageId, notify: notify === 'yes' });
      onDone(res.moved, res.notifications);
    } catch (err) { setError(message(err, 'No se pudieron mover las tarjetas')); setBusy(false); }
  }
  return (
    <Modal title={`Mover las ${fromStage.cards} tarjetas de «${fromStage.name}»`} onClose={onClose}>
      <form onSubmit={submit} className="crm-form">
        <label className="field"><span>Mover a la etapa</span><select className="input" value={toStageId} onChange={(e) => setToStageId(e.target.value)}>{others.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
        <div className="crm-options" role="radiogroup" aria-label="¿Notificar a los contactos?">
          <label className={notify === 'no' ? 'on' : ''}><input type="radio" name="notify" checked={notify === 'no'} onChange={() => setNotify('no')} /> <span><b>Mover sin notificar</b><small>Las tarjetas cambian de etapa y nadie recibe un mensaje.</small></span></label>
          <label className={notify === 'yes' ? 'on' : ''}><input type="radio" name="notify" checked={notify === 'yes'} disabled={!target?.notifyEnabled} onChange={() => setNotify('yes')} /> <span><b>Mover y notificar a cada contacto</b><small>{target?.notifyEnabled ? `Cada contacto recibe el mensaje de «${target.name}».` : 'La etapa de destino no tiene aviso activado.'}</small></span></label>
        </div>
        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div className="crm-form-actions">
          <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={busy || !toStageId || fromStage.cards === 0}>{busy ? 'Moviendo…' : 'Mover tarjetas'}</button>
        </div>
      </form>
    </Modal>
  );
}
