import { useCallback, useEffect, useState } from 'react';
import { apiGet, apiPost, ApiError } from '../../lib/api';
import { getSocket } from '../../lib/socket';
import { Pill } from '../PageKit';
import { Ui } from '../Ui';
import { fmtWhen, NOTIFICATION_TONE, type StageNotification } from './types';

/** Avisos de cambio de etapa de una tarjeta (o de una conversación del embudo): qué se envió, cómo quedó y reintento. */
export function NotificationHistory({ cardId, conversationId }: { cardId?: string; conversationId?: string }) {
  const [rows, setRows] = useState<StageNotification[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const query = cardId ? `cardId=${cardId}` : `conversationId=${conversationId}`;

  const load = useCallback(() => {
    apiGet<{ notifications: StageNotification[] }>(`/api/org/crm/notifications?${query}`)
      .then((data) => setRows(data.notifications))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudo cargar el historial de avisos'));
  }, [query]);
  useEffect(() => { load(); }, [load]);
  // El estado cambia solo cuando el aviso sale de la cola (enviado, fallido, omitido).
  useEffect(() => {
    const socket = getSocket();
    const onChange = (event: { cardId: string | null; conversationId: string | null }) => {
      if ((cardId && event.cardId === cardId) || (conversationId && event.conversationId === conversationId)) load();
    };
    socket.on('crm:notification', onChange);
    return () => { socket.off('crm:notification', onChange); };
  }, [cardId, conversationId, load]);

  async function retry(id: string) {
    setBusy(id); setError(null);
    try { await apiPost(`/api/org/crm/notifications/${id}/retry`); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo reintentar'); }
    finally { setBusy(null); load(); }
  }

  if (!rows) return <p className="crm-muted">{error || 'Cargando avisos…'}</p>;
  if (rows.length === 0) return <p className="crm-muted">Todavía no se le envió ningún aviso por cambio de etapa.</p>;
  return (
    <div className="crm-history">
      {error && <div className="campaign-alert error" role="alert">{error}</div>}
      {rows.map((row) => (
        <div key={row.id} className="crm-history-row">
          <div className="crm-history-head">
            <b>{row.fromStageName ? `${row.fromStageName} → ${row.toStageName}` : `Ingresó a ${row.toStageName}`}</b>
            <Pill tone={NOTIFICATION_TONE[row.status]} dot>{row.statusLabel}{row.read ? ' y leído' : ''}</Pill>
          </div>
          <div className="crm-history-meta">{fmtWhen(row.createdAt)}{row.movedBy ? ` · movió ${row.movedBy}` : ''}{row.account ? ` · desde ${row.account}` : ''}{row.attempts > 1 ? ` · ${row.attempts} intentos` : ''}</div>
          {row.message && <p className="crm-history-message">{row.message}</p>}
          {row.reason && <p className={`crm-history-reason ${row.status === 'failed' ? 'danger' : ''}`}><Ui name={row.status === 'failed' ? 'alert' : 'info'} size={14} /> {row.reason}</p>}
          {row.canRetry && <button type="button" className="btn secondary small" disabled={busy === row.id} onClick={() => retry(row.id)}><Ui name="refresh" size={14} /> {busy === row.id ? 'Reintentando…' : 'Reintentar el envío'}</button>}
        </div>
      ))}
    </div>
  );
}
