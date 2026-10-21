import { useCallback, useEffect, useRef, useState } from 'react';
import { Ui } from '../components/Ui';
import { apiGet, apiPost, apiPatch, apiDelete, ApiError } from '../lib/api';
import { getSocket } from '../lib/socket';
import { Modal } from '../components/Modal';
import { EmptyState, LoadingRows, PageHeader, PageShell, Panel, Pill } from '../components/PageKit';
import { useAuth } from '../context/AuthContext';
import { isAdminRole } from '../lib/permissions';

type LineStatus = 'connected' | 'connecting' | 'qr' | 'disconnected';

interface Line {
  id: string;
  name: string;
  phone: string | null;
  isDefault: boolean;
  position: number;
  status: LineStatus;
  qr: string | null;
  avatarUrl: string | null;
  profileName: string | null;
  lastError: string | null;
  needsRelink: boolean;
  needsManualReconnect: boolean;
  neverConnected: boolean;
}

interface LineLimit { maxLines: number; linesUsed: number; full: boolean; planName: string | null; }

// Texto y color del estado EN VIVO de cada línea.
function statusPill(line: Line): { tone: 'success' | 'primary' | 'violet' | 'warning' | 'neutral' | 'danger'; label: string; dot?: boolean } {
  if (line.status === 'connected') return { tone: 'success', label: 'En línea', dot: true };
  if (line.status === 'qr') return { tone: 'primary', label: 'Escaneá el QR' };
  if (line.status === 'connecting') return { tone: 'warning', label: line.lastError ? 'Reconectando…' : 'Conectando…' };
  if (line.needsRelink) return { tone: 'danger', label: 'Volvé a vincular' };
  if (line.needsManualReconnect) return { tone: 'neutral', label: 'Detenida' };
  if (line.neverConnected) return { tone: 'neutral', label: 'Sin conectar', dot: true };
  return { tone: 'neutral', label: 'Desconectada', dot: true };
}

function initials(line: Line) {
  const base = (line.name || 'WA').trim();
  return base.slice(0, 2).toUpperCase();
}

export function Conexiones() {
  const { user } = useAuth();
  const canManage = isAdminRole(user);
  const [lines, setLines] = useState<Line[] | null>(null);
  const [limit, setLimit] = useState<LineLimit | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [removing, setRemoving] = useState<Line | null>(null);
  const [showQr, setShowQr] = useState<string | null>(null); // lineId con el QR abierto en grande
  const linesRef = useRef<Line[] | null>(null);
  linesRef.current = lines;

  const load = useCallback(async () => {
    try {
      const data = await apiGet<{ lines: Line[]; limit: LineLimit }>('/api/org/whatsapp/lines');
      setLines(data.lines);
      setLimit(data.limit);
      setError(null);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudieron cargar las conexiones');
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Tiempo real: cada cambio de estado de una línea llega por socket y actualiza su tarjeta sin recargar.
  useEffect(() => {
    const socket = getSocket();
    const onLine = (payload: Partial<Line> & { lineId: string }) => {
      setLines((prev) => {
        if (!prev) return prev;
        let found = false;
        const next = prev.map((l) => {
          if (l.id !== payload.lineId) return l;
          found = true;
          return { ...l, ...payload, id: l.id };
        });
        // Línea nueva que todavía no estaba en la lista (recién creada): recargar para traerla completa.
        if (!found) { load(); }
        return next;
      });
    };
    socket.on('whatsapp:line_status', onLine);
    return () => { socket.off('whatsapp:line_status', onLine); };
  }, [load]);

  async function connectNew() {
    setError(null); setBusyId('new');
    try {
      await apiPost('/api/org/whatsapp/lines', { name: newName.trim() || undefined });
      setCreating(false); setNewName('');
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo conectar la línea');
    } finally { setBusyId(null); }
  }

  async function action(line: Line, kind: 'connect' | 'suspend' | 'fresh') {
    setError(null); setBusyId(line.id);
    try {
      if (kind === 'suspend') await apiPost(`/api/org/whatsapp/lines/${line.id}/suspend`);
      else await apiPost(`/api/org/whatsapp/lines/${line.id}/connect`, { fresh: kind === 'fresh' });
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo completar la acción');
    } finally { setBusyId(null); }
  }

  async function confirmRemove() {
    if (!removing) return;
    setBusyId(removing.id);
    try {
      await apiDelete(`/api/org/whatsapp/lines/${removing.id}`);
      setRemoving(null);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo eliminar la línea');
      setRemoving(null);
    } finally { setBusyId(null); }
  }

  async function rename(line: Line) {
    const name = window.prompt('Nombre de la línea', line.name);
    if (name == null) return;
    try { await apiPatch(`/api/org/whatsapp/lines/${line.id}`, { name }); await load(); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo renombrar'); }
  }

  const full = !!limit?.full;
  const qrLine = showQr ? (lines || []).find((l) => l.id === showQr && l.qr) : null;

  return (
    <PageShell>
      <PageHeader tone="emerald" icon={<Ui name="chat" size={22} />}
        hero={{ eyebrow: 'Conexiones', title: 'Tus líneas de WhatsApp.', compact: true }}
        title="Conexiones"
        subtitle="Conectá uno o varios números de WhatsApp y seguí su estado en tiempo real."
        actions={canManage && (
          <button className="btn" disabled={full} title={full ? 'Llegaste al máximo de líneas de tu plan' : undefined}
            onClick={() => setCreating(true)}>＋ Conectar número</button>
        )} />

      {limit && (
        <div style={{ margin: '0 0 12px', fontSize: 13, color: 'var(--text-muted)' }}>
          {limit.linesUsed} de {limit.maxLines} línea{limit.maxLines === 1 ? '' : 's'} usada{limit.linesUsed === 1 ? '' : 's'}
          {limit.planName ? ` · plan ${limit.planName}` : ''}
          {full && <> · <span style={{ color: 'var(--warning, #b45309)' }}>Mejorá tu plan para conectar más números.</span></>}
        </div>
      )}

      {error && <div className="campaign-alert error" style={{ marginBottom: 12 }}>{error}</div>}

      <Panel flush title="Líneas conectadas">
        {!lines ? <LoadingRows /> : lines.length === 0 ? (
          <EmptyState title="Todavía no hay líneas" text="Conectá tu primer número de WhatsApp con el botón de arriba." />
        ) : (
          <div style={{ display: 'grid', gap: 10, padding: 12 }}>
            {lines.map((line) => {
              const pill = statusPill(line);
              const busy = busyId === line.id;
              return (
                <div key={line.id} style={{ display: 'flex', alignItems: 'center', gap: 14, padding: '12px 14px', border: '1px solid var(--border)', borderRadius: 12, background: 'var(--surface)' }}>
                  <div style={{ width: 46, height: 46, borderRadius: '50%', flexShrink: 0, background: line.avatarUrl ? `center/cover url(${line.avatarUrl})` : 'var(--primary-soft, #e0f2f1)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--primary-text, #0f766e)', fontWeight: 700, overflow: 'hidden' }}>
                    {!line.avatarUrl && initials(line)}
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <b style={{ fontSize: 14.5 }}>{line.name}</b>
                      {line.isDefault && <Pill tone="neutral">Principal</Pill>}
                      <Pill tone={pill.tone} dot={pill.dot}>{pill.label}</Pill>
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 2 }}>
                      {line.phone ? `+${line.phone}` : 'Sin número vinculado'}
                      {line.profileName ? ` · ${line.profileName}` : ''}
                      {line.lastError && line.status !== 'connected' ? ` · ${line.lastError}` : ''}
                    </div>
                  </div>
                  {line.status === 'qr' && line.qr && (
                    <button className="btn secondary small" onClick={() => setShowQr(line.id)}>Ver QR</button>
                  )}
                  {canManage && (
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      <button className="btn secondary small" disabled={busy} onClick={() => action(line, line.needsRelink ? 'fresh' : 'connect')}>
                        {busy ? '…' : line.needsRelink ? 'Volver a vincular' : 'Reconectar'}
                      </button>
                      <button className="btn secondary small" disabled={busy || line.status === 'disconnected'} onClick={() => action(line, 'suspend')}>Detener</button>
                      <button className="btn secondary small" onClick={() => rename(line)}>Renombrar</button>
                      {!line.isDefault && <button className="btn danger small" disabled={busy} onClick={() => setRemoving(line)}>Eliminar</button>}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Panel>

      {creating && (
        <Modal title="Conectar un número nuevo" onClose={() => { setCreating(false); setNewName(''); }}>
          <div style={{ display: 'grid', gap: 12 }}>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--text-muted)' }}>
              Se genera un código QR para vincular otro número de WhatsApp. Escanealo desde el teléfono de esa línea
              en WhatsApp {'>'} Dispositivos vinculados {'>'} Vincular un dispositivo.
            </p>
            <label className="field"><span>Nombre de la línea (opcional)</span>
              <input className="input" maxLength={40} value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Ej. Ventas, Soporte" autoFocus /></label>
            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
              <button className="btn secondary" onClick={() => { setCreating(false); setNewName(''); }}>Cancelar</button>
              <button className="btn" disabled={busyId === 'new'} onClick={connectNew}>{busyId === 'new' ? 'Generando…' : 'Generar QR'}</button>
            </div>
          </div>
        </Modal>
      )}

      {qrLine && (
        <Modal title={`Escaneá el QR · ${qrLine.name}`} onClose={() => setShowQr(null)}>
          <div style={{ textAlign: 'center', padding: '6px 0' }}>
            <div style={{ display: 'inline-flex', padding: 12, background: '#fff', borderRadius: 16, border: '2px solid #25d366' }}>
              <img src={qrLine.qr!} width={220} height={220} alt="Código QR de WhatsApp" />
            </div>
            <p style={{ fontSize: 13, color: 'var(--text-muted)', margin: '14px 0 0' }}>
              Abrí WhatsApp en el teléfono {'>'} Dispositivos vinculados {'>'} Vincular un dispositivo.
            </p>
          </div>
        </Modal>
      )}

      {removing && (
        <Modal title="Eliminar línea" onClose={() => setRemoving(null)}>
          <p style={{ margin: '0 0 14px', lineHeight: 1.5 }}>
            ¿Eliminar la línea <b>{removing.name}</b>{removing.phone ? ` (+${removing.phone})` : ''}? Se desvincula el
            teléfono y se borra su sesión. Esta acción no se puede deshacer.
          </p>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button className="btn secondary" onClick={() => setRemoving(null)}>Cancelar</button>
            <button className="btn danger" disabled={busyId === removing.id} onClick={confirmRemove}>Sí, eliminar</button>
          </div>
        </Modal>
      )}
    </PageShell>
  );
}
