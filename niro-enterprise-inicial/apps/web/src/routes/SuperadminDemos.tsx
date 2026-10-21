import { useCallback, useEffect, useState } from 'react';
import { apiGet, apiPatch, ApiError } from '../lib/api';
import { useAlerts } from '../context/AlertContext';
import { getSocket } from '../lib/socket';
import { EmptyState, LoadingRows, PageHeader, PageShell, Panel, Pill, type Tone } from '../components/PageKit';
import { Ui } from '../components/Ui';

type DemoStatus = 'new' | 'contacted' | 'closed';
interface DemoRequest {
  id: string; name: string; company: string | null; phone: string; email: string | null;
  interest: 'whatsapp' | 'social' | 'combined'; message: string | null; status: DemoStatus; note: string | null; createdAt: string;
}
const STATUS: Record<DemoStatus, [string, Tone]> = { new: ['Nuevo', 'warning'], contacted: ['Contactado', 'primary'], closed: ['Cerrado', 'neutral'] };
const INTEREST = { whatsapp: 'WhatsApp', social: 'Redes sociales', combined: 'WhatsApp + Redes' };

/** Pedidos de "Solicitar una demostración" que llegan desde la página pública. */
export function SuperadminDemos() {
  const { notify } = useAlerts();
  const [rows, setRows] = useState<DemoRequest[] | null>(null);
  const [counts, setCounts] = useState<Partial<Record<DemoStatus, number>>>({});
  const [filter, setFilter] = useState<DemoStatus | 'all'>('new');

  const load = useCallback(async () => {
    try {
      const data = await apiGet<{ requests: DemoRequest[]; counts: Partial<Record<DemoStatus, number>> }>(`/api/superadmin/demo-requests${filter === 'all' ? '' : `?status=${filter}`}`);
      setRows(data.requests); setCounts(data.counts);
    } catch (err) { notify(err instanceof ApiError ? err.message : 'No se pudieron cargar los pedidos', { tone: 'error' }); }
  }, [filter, notify]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const socket = getSocket();
    const onNew = () => { load(); notify('Llegó un pedido de demostración nuevo', { tone: 'info' }); };
    socket?.on('demo:new', onNew);
    return () => { socket?.off('demo:new', onNew); };
  }, [load, notify]);

  async function update(row: DemoRequest, patch: Partial<Pick<DemoRequest, 'status' | 'note'>>) {
    try {
      const res = await apiPatch<{ request: DemoRequest }>(`/api/superadmin/demo-requests/${row.id}`, patch);
      setRows((list) => (list ? list.map((r) => (r.id === row.id ? res.request : r)) : list));
      if (patch.status) load();
    } catch (err) { notify(err instanceof ApiError ? err.message : 'No se pudo guardar', { tone: 'error' }); }
  }

  const waLink = (row: DemoRequest) => `https://wa.me/${row.phone.replace(/\D/g, '')}?text=${encodeURIComponent(`Hola ${row.name.split(' ')[0]}, te escribo de Niro por la demostración que pediste.`)}`;

  return (
    <PageShell>
      <PageHeader tone="amber" icon={<Ui name="calendar" size={22} />} title="Pedidos de demostración" subtitle="Lo que llega del botón «Solicitar una demostración» de niro.com.py"
        hero={{ eyebrow: 'Ventas', title: 'Cada pedido, una oportunidad.', compact: true }} />
      <div className="aff-tabs" role="tablist" style={{ marginBottom: 12 }}>
        {(['new', 'contacted', 'closed', 'all'] as const).map((key) => (
          <button key={key} role="tab" aria-selected={filter === key} className={`btn small ${filter === key ? '' : 'secondary'}`} onClick={() => setFilter(key)}>
            {key === 'all' ? 'Todos' : STATUS[key][0]}{key !== 'all' && counts[key] ? ` (${counts[key]})` : ''}
          </button>
        ))}
      </div>
      <Panel flush title="Pedidos">
        {!rows ? <LoadingRows /> : rows.length === 0 ? <EmptyState icon={<Ui name="calendar" size={26} />} title="No hay pedidos acá" text="Cuando alguien complete el formulario de la página pública, aparece en «Nuevos»." /> : (
          <div className="page-table-wrap"><table>
            <thead><tr><th>Fecha</th><th>Persona</th><th>Interés</th><th>Mensaje</th><th>Estado</th><th>Nota interna</th><th></th></tr></thead>
            <tbody>{rows.map((row) => (
              <tr key={row.id}>
                <td style={{ whiteSpace: 'nowrap' }}>{new Date(row.createdAt).toLocaleString('es-PY', { dateStyle: 'short', timeStyle: 'short' })}</td>
                <td><b>{row.name}</b>{row.company && <div style={{ fontSize: 12 }}>{row.company}</div>}<div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{row.phone}{row.email ? ` · ${row.email}` : ''}</div></td>
                <td>{INTEREST[row.interest] || row.interest}</td>
                <td style={{ maxWidth: 280, whiteSpace: 'pre-wrap', fontSize: 12.5 }}>{row.message || '—'}</td>
                <td><Pill tone={STATUS[row.status][1]} dot>{STATUS[row.status][0]}</Pill></td>
                <td><input className="input" style={{ minWidth: 180 }} defaultValue={row.note || ''} placeholder="Ej.: agendado jueves 10 h" onBlur={(e) => { if (e.target.value !== (row.note || '')) update(row, { note: e.target.value }); }} /></td>
                <td className="actions" style={{ whiteSpace: 'nowrap' }}>
                  <a className="btn secondary small" href={waLink(row)} target="_blank" rel="noreferrer"><Ui name="chat" size={14} /> WhatsApp</a>{' '}
                  {row.status !== 'contacted' && <button className="btn secondary small" onClick={() => update(row, { status: 'contacted' })}>Contactado</button>}{' '}
                  {row.status !== 'closed' && <button className="btn secondary small" onClick={() => update(row, { status: 'closed' })}>Cerrar</button>}
                </td>
              </tr>))}</tbody>
          </table></div>
        )}
      </Panel>
    </PageShell>
  );
}
