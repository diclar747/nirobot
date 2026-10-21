import { useEffect, useMemo, useState } from 'react';
import { apiGet, ApiError } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { EmptyState, LoadingRows, Panel, Pill, StatCard, StatGrid } from './PageKit';
import { Modal } from './Modal';
import { Ui } from './Ui';
import { ColleagueAvatar, ReadOnlyThread, type InternalColleague, type InternalMessage } from './InternalChat';

// Historial → Chats internos del equipo: la administración ve todas las conversaciones entre agentes;
// cada agente, las suyas. Con transferencias, búsqueda, fechas y filtro por persona.

type Member = { id: string; name: string; role: string; avatarUrl: string | null };
type ThreadRow = { id: string; createdAt: string; lastMessageAt: string; members: Member[]; lastMessage: InternalMessage | null; messageCount: number; transferCount: number };
type HistoryResponse = { total: number; page: number; pageSize: number; summary: { conversations: number; messages: number; attachments: number; transfers: number }; threads: ThreadRow[] };

const fullDate = (iso: string) => new Date(iso).toLocaleString('es-PY', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });

function previewOf(m: InternalMessage | null) {
  if (!m) return '—';
  if (m.kind === 'transfer') return `🔄 ${m.transfer?.from.name || ''} transfirió la conversación`;
  if (m.kind === 'event') return m.content;
  if (m.attachment) return m.voice ? '🎤 Nota de voz' : m.attachment.mimeType.startsWith('image/') ? '📷 Foto' : m.attachment.mimeType.startsWith('video/') ? '🎬 Video' : `📄 ${m.attachment.fileName}`;
  return m.content;
}

export function InternalHistory({ onOpenImage }: { onOpenImage: (url: string, fileName: string) => void }) {
  const { user } = useAuth();
  const isStaff = ['OWNER', 'ADMIN', 'SUPERVISOR'].includes(user?.role || '');
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [person, setPerson] = useState('');
  const [people, setPeople] = useState<InternalColleague[]>([]);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openThread, setOpenThread] = useState<ThreadRow | null>(null);

  useEffect(() => { const t = window.setTimeout(() => setQuery(q.trim()), 350); return () => window.clearTimeout(t); }, [q]);
  useEffect(() => { setPage(1); }, [query, from, to, person]);
  useEffect(() => { apiGet<{ colleagues: InternalColleague[] }>('/api/org/internal-chat').then((d) => setPeople(d.colleagues)).catch(() => {}); }, []);

  const qs = useMemo(() => {
    const p = new URLSearchParams({ page: String(page), pageSize: '20' });
    if (query) p.set('q', query);
    if (from) p.set('from', new Date(`${from}T00:00:00`).toISOString());
    if (to) p.set('to', new Date(`${to}T23:59:59`).toISOString());
    if (person) p.set('userId', person);
    return p.toString();
  }, [page, query, from, to, person]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    apiGet<HistoryResponse>(`/api/org/internal-chat/history?${qs}`)
      .then((d) => { if (alive) setData(d); })
      .catch((err) => { if (alive) setError(err instanceof ApiError ? err.message : 'No se pudo cargar el historial interno'); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [qs]);

  const pages = data ? Math.max(1, Math.ceil(data.total / data.pageSize)) : 1;

  return (
    <>
      {error && <div className="alert error">{error}</div>}
      {data && (
        <StatGrid>
          <StatCard label="Conversaciones" value={data.summary.conversations} icon={<Ui name="lock" size={16} />} />
          <StatCard label="Mensajes" value={data.summary.messages} tone="violet" icon={<Ui name="chat" size={16} />} />
          <StatCard label="Archivos y audios" value={data.summary.attachments} tone="success" icon={<Ui name="paperclip" size={16} />} />
          <StatCard label="Transferencias" value={data.summary.transfers} tone="warning" icon={<Ui name="transfer" size={16} />} />
        </StatGrid>
      )}

      <Panel flush title={isStaff ? 'Chats internos de todo el equipo' : 'Tus chats internos'}>
        <div style={{ padding: '14px 16px 0' }}>
          <div className="list-filters">
            <div className="list-filter-row">
              <label className="list-filter-search">
                <Ui name="search" size={14} />
                <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Buscar en los mensajes…" aria-label="Buscar en los mensajes" />
              </label>
              <label className="list-filter-field"><span>Desde</span><input className="input" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} /></label>
              <label className="list-filter-field"><span>Hasta</span><input className="input" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} /></label>
              {isStaff && (
                <label className="list-filter-field"><span>Persona</span>
                  <select className="input" value={person} onChange={(e) => setPerson(e.target.value)}>
                    <option value="">Todo el equipo</option>
                    {user && <option value={user.id}>{user.name} (vos)</option>}
                    {people.map((c) => <option key={c.user.id} value={c.user.id}>{c.user.name}</option>)}
                  </select>
                </label>
              )}
            </div>
          </div>
        </div>
        {loading ? (
          <LoadingRows />
        ) : !data || data.threads.length === 0 ? (
          <EmptyState icon={<Ui name="lock" size={28} />} title="Sin chats internos en este período" text="Probá ampliar las fechas o limpiar los filtros." />
        ) : (
          <>
            <div className="page-table-wrap">
              <table>
                <thead>
                  <tr><th>Conversación</th><th>Mensajes</th><th>Transferencias</th><th>Último mensaje</th><th>Fecha</th><th></th></tr>
                </thead>
                <tbody>
                  {data.threads.map((t) => (
                    <tr key={t.id}>
                      <td>
                        <div className="internal-history-people">
                          {t.members.map((m) => <ColleagueAvatar key={m.id} name={m.name} avatarUrl={m.avatarUrl} size={30} />)}
                          <span>{t.members.map((m) => m.name).join(' ↔ ')}</span>
                        </div>
                      </td>
                      <td>{t.messageCount}</td>
                      <td>{t.transferCount ? <Pill tone="warning">{t.transferCount}</Pill> : <span className="hist-muted">—</span>}</td>
                      <td className="hist-preview-cell">{previewOf(t.lastMessage)}</td>
                      <td className="hist-nowrap">{fullDate(t.lastMessageAt)}</td>
                      <td className="actions"><button type="button" className="btn secondary small" title="Ver conversación completa" onClick={() => setOpenThread(t)}><Ui name="eye" size={14} /></button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="hist-pagination">
              <span className="hist-muted">{data.total.toLocaleString('es-PY')} conversaciones · página {page} de {pages}</span>
              <div>
                <button className="btn secondary small" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}><Ui name="arrow-left" size={14} /> Anterior</button>
                <button className="btn secondary small" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Siguiente <Ui name="arrow-right" size={14} /></button>
              </div>
            </div>
          </>
        )}
      </Panel>

      {openThread && <InternalThreadModal thread={openThread} onClose={() => setOpenThread(null)} onOpenImage={onOpenImage} />}
    </>
  );
}

function InternalThreadModal({ thread, onClose, onOpenImage }: { thread: ThreadRow; onClose: () => void; onOpenImage: (url: string, fileName: string) => void }) {
  const [messages, setMessages] = useState<InternalMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    apiGet<{ messages: InternalMessage[] }>(`/api/org/internal-chat/history/${thread.id}`)
      .then((d) => setMessages(d.messages))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudo cargar la conversación'));
  }, [thread.id]);
  const names = new Map(thread.members.map((m) => [m.id, m.name]));
  return (
    <Modal title={thread.members.map((m) => m.name).join(' ↔ ')} onClose={onClose} className="internal-history-modal">
      <p className="hist-muted" style={{ marginTop: 0 }}>{thread.messageCount} mensajes · desde {fullDate(thread.createdAt)}</p>
      {error && <div className="alert error">{error}</div>}
      {!messages && !error && <p className="internal-muted">Cargando…</p>}
      {messages && <ReadOnlyThread messages={messages} names={names} highlightId={thread.members[0]?.id || ''} onOpenImage={onOpenImage} />}
    </Modal>
  );
}
