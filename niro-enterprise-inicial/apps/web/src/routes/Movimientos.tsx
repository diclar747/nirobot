import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { apiDelete, apiGet, apiPatch, apiPost, ApiError } from '../lib/api';
import { useAlerts } from '../context/AlertContext';
import { EmptyState, LoadingRows, PageHeader, PageShell, Panel, Pill, StatCard, StatGrid, type Tone } from '../components/PageKit';
import { Modal } from '../components/Modal';
import { formatGs } from '../lib/management';
import type { FinanceBalance, FinanceMovement, FinanceStatus, FinanceType } from '../types';
import '../styles/movimientos.css';

type Tab = 'movimientos' | 'balance' | 'reportes';
type Preset = 'today' | '7d' | '30d' | 'month' | 'custom';

const PRESETS: { key: Preset; label: string }[] = [
  { key: 'today', label: 'Hoy' }, { key: '7d', label: '7 días' }, { key: '30d', label: '30 días' }, { key: 'month', label: 'Este mes' }, { key: 'custom', label: 'Fechas' }
];

const TYPE_META: Record<FinanceType, { label: string; emoji: string; tone: Tone }> = {
  EXPENSE: { label: 'Gasto', emoji: '💸', tone: 'danger' },
  INCOME: { label: 'Ingreso', emoji: '📈', tone: 'success' },
  EXPENSE_PENDING: { label: 'Gasto pendiente', emoji: '📌', tone: 'warning' },
  INCOME_PENDING: { label: 'Ingreso pendiente', emoji: '📌', tone: 'warning' },
  LENT: { label: 'Presté (me deben)', emoji: '🤝', tone: 'primary' },
  BORROWED: { label: 'Me prestaron (lo debo)', emoji: '🫱', tone: 'violet' },
  TRANSFER: { label: 'Transferencia', emoji: '🔁', tone: 'neutral' }
};
const STATUS_META: Record<FinanceStatus, { label: string; tone: Tone }> = {
  CONFIRMED: { label: 'Confirmado', tone: 'success' }, PENDING: { label: 'Pendiente', tone: 'warning' },
  SETTLED: { label: 'Saldado', tone: 'primary' }, CANCELLED: { label: 'Anulado', tone: 'neutral' }
};
const TYPE_OPTIONS = Object.keys(TYPE_META) as FinanceType[];

const startOfDay = (d: Date) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };
function rangeFor(preset: Preset, from: string, to: string) {
  const now = new Date();
  if (preset === 'today') return { from: startOfDay(now), to: new Date(now.getTime() + 1) };
  if (preset === '7d') return { from: startOfDay(new Date(now.getTime() - 6 * 86400000)), to: new Date(now.getTime() + 1) };
  if (preset === '30d') return { from: startOfDay(new Date(now.getTime() - 29 * 86400000)), to: new Date(now.getTime() + 1) };
  if (preset === 'custom') return { from: from ? new Date(`${from}T00:00:00`) : startOfDay(new Date(now.getTime() - 29 * 86400000)), to: to ? new Date(`${to}T23:59:59`) : new Date(now.getTime() + 1) };
  return { from: new Date(now.getFullYear(), now.getMonth(), 1), to: new Date(now.getTime() + 1) };
}
const dateLabel = (v: string) => new Intl.DateTimeFormat('es', { day: 'numeric', month: 'short', year: '2-digit' }).format(new Date(v));
const todayYmd = () => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, '0')}-${String(n.getDate()).padStart(2, '0')}`; };
const PENDING_TYPES: FinanceType[] = ['EXPENSE_PENDING', 'INCOME_PENDING', 'LENT', 'BORROWED'];

interface FormState {
  id: string | null; type: FinanceType; amount: string; description: string; counterparty: string;
  category: string; date: string; dueDate: string; installments: string; status: FinanceStatus;
}
const emptyForm = (): FormState => ({ id: null, type: 'EXPENSE', amount: '', description: '', counterparty: '', category: '', date: todayYmd(), dueDate: '', installments: '', status: 'CONFIRMED' });

export function Movimientos() {
  const { notify, confirm } = useAlerts();
  const [tab, setTab] = useState<Tab>('movimientos');
  const [preset, setPreset] = useState<Preset>('month');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [typeFilter, setTypeFilter] = useState<'' | FinanceType>('');
  const [q, setQ] = useState('');
  const [movements, setMovements] = useState<FinanceMovement[]>([]);
  const [balance, setBalance] = useState<FinanceBalance | null>(null);
  const [byCategory, setByCategory] = useState<{ category: string; total: number; count: number }[]>([]);
  const [loading, setLoading] = useState(true);
  const [modal, setModal] = useState<FormState | null>(null);
  const [saving, setSaving] = useState(false);

  const range = useMemo(() => rangeFor(preset, customFrom, customTo), [preset, customFrom, customTo]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = `from=${encodeURIComponent(range.from.toISOString())}&to=${encodeURIComponent(range.to.toISOString())}`;
      const [list, rep] = await Promise.all([
        apiGet<{ movements: FinanceMovement[] }>(`/api/org/movimientos?${qs}${typeFilter ? `&type=${typeFilter}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`),
        apiGet<{ balance: FinanceBalance; byCategory: { category: string; total: number; count: number }[] }>(`/api/org/movimientos/reporte?${qs}`)
      ]);
      setMovements(list.movements || []);
      setBalance(rep.balance);
      setByCategory(rep.byCategory || []);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo cargar', { tone: 'error' });
    } finally { setLoading(false); }
  }, [range, typeFilter, q, notify]);

  useEffect(() => { void load(); }, [load]);

  const openEdit = (m: FinanceMovement) => setModal({
    id: m.id, type: m.type, amount: String(m.amount), description: m.description || '', counterparty: m.counterparty || '',
    category: m.category || '', date: m.occurredAt.slice(0, 10), dueDate: m.dueAt ? m.dueAt.slice(0, 10) : '',
    installments: m.installments ? String(m.installments) : '', status: m.status
  });

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!modal) return;
    const amount = Number(String(modal.amount).replace(/[.\s]/g, ''));
    if (!amount || amount <= 0) { notify('Poné un monto válido', { tone: 'error' }); return; }
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        type: modal.type, amount, description: modal.description.trim() || undefined, counterparty: modal.counterparty.trim() || undefined,
        category: modal.category.trim() || undefined, occurredAt: `${modal.date}T12:00:00.000Z`,
        dueAt: modal.dueDate ? `${modal.dueDate}T12:00:00.000Z` : undefined,
        installments: modal.installments ? Number(modal.installments) : undefined
      };
      if (modal.id) { await apiPatch(`/api/org/movimientos/${modal.id}`, { ...body, status: modal.status, dueAt: modal.dueDate ? `${modal.dueDate}T12:00:00.000Z` : null, category: modal.category.trim() || null, description: modal.description.trim() || null, counterparty: modal.counterparty.trim() || null }); notify('Movimiento actualizado', { tone: 'success' }); }
      else { await apiPost('/api/org/movimientos', body); notify('Movimiento registrado', { tone: 'success' }); }
      setModal(null);
      await load();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo guardar', { tone: 'error' });
    } finally { setSaving(false); }
  };

  const remove = async () => {
    if (!modal?.id) return;
    if (!(await confirm({ message: '¿Eliminar este movimiento?', tone: 'danger', confirmLabel: 'Eliminar' }))) return;
    setSaving(true);
    try { await apiDelete(`/api/org/movimientos/${modal.id}`); notify('Eliminado', { tone: 'success' }); setModal(null); await load(); }
    catch (err) { notify(err instanceof ApiError ? err.message : 'No se pudo eliminar', { tone: 'error' }); }
    finally { setSaving(false); }
  };

  const markSettled = async () => {
    if (!modal?.id) return;
    setSaving(true);
    try { await apiPatch(`/api/org/movimientos/${modal.id}`, { status: 'SETTLED' }); notify('Marcado como saldado', { tone: 'success' }); setModal(null); await load(); }
    catch (err) { notify(err instanceof ApiError ? err.message : 'No se pudo actualizar', { tone: 'error' }); }
    finally { setSaving(false); }
  };

  const maxCat = Math.max(1, ...byCategory.map((c) => c.total));
  const isPending = modal ? PENDING_TYPES.includes(modal.type) : false;

  return (
    <PageShell>
      <PageHeader
        title="Movimientos"
        subtitle="Tus gastos e ingresos. Mandá la foto de un comprobante a tu propio WhatsApp y Niro lo registra solo."
        actions={<button type="button" className="btn primary" onClick={() => setModal(emptyForm())}>+ Nuevo movimiento</button>}
      />

      <Panel flush>
        <div className="mov-toolbar">
          <div className="mov-tabs">
            {(['movimientos', 'balance', 'reportes'] as Tab[]).map((t) => (
              <button key={t} type="button" className={`mov-tab ${tab === t ? 'active' : ''}`} onClick={() => setTab(t)}>{t === 'movimientos' ? 'Movimientos' : t === 'balance' ? 'Balance' : 'Reportes'}</button>
            ))}
          </div>
          <div className="mov-filters">
            {PRESETS.map((p) => <button key={p.key} type="button" className={`mov-chip ${preset === p.key ? 'on' : ''}`} onClick={() => setPreset(p.key)}>{p.label}</button>)}
            {preset === 'custom' && (
              <span className="mov-custom">
                <input className="input" type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} />
                <input className="input" type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} />
              </span>
            )}
          </div>
        </div>

        {loading ? <div style={{ padding: 16 }}><LoadingRows rows={6} /></div> : tab === 'movimientos' ? (
          <div className="mov-list-wrap">
            <div className="mov-list-filters">
              <select className="input" value={typeFilter} onChange={(e) => setTypeFilter(e.target.value as '' | FinanceType)}>
                <option value="">Todos los tipos</option>
                {TYPE_OPTIONS.map((t) => <option key={t} value={t}>{TYPE_META[t].emoji} {TYPE_META[t].label}</option>)}
              </select>
              <input className="input" placeholder="Buscar descripción, persona, categoría…" value={q} onChange={(e) => setQ(e.target.value)} />
            </div>
            {movements.length === 0 ? (
              <EmptyState icon="💸" title="Sin movimientos" text="Registrá uno o mandá un comprobante a tu WhatsApp." action={<button type="button" className="btn primary" onClick={() => setModal(emptyForm())}>+ Nuevo movimiento</button>} />
            ) : (
              <ul className="mov-list">
                {movements.map((m) => (
                  <li key={m.id} className="mov-item" onClick={() => openEdit(m)}>
                    <div className={`mov-item-icon tone-${TYPE_META[m.type].tone}`}>{TYPE_META[m.type].emoji}</div>
                    <div className="mov-item-main">
                      <div className="mov-item-title">{m.description || m.counterparty || TYPE_META[m.type].label}</div>
                      <div className="mov-item-meta">
                        <Pill tone={TYPE_META[m.type].tone}>{TYPE_META[m.type].label}</Pill>
                        {m.category && <span className="mov-tag">🏷️ {m.category}</span>}
                        {m.counterparty && m.description && <span className="mov-tag">👤 {m.counterparty}</span>}
                        <span className="mov-tag">📅 {dateLabel(m.occurredAt)}</span>
                        {m.dueAt && <span className="mov-tag">⏳ vence {dateLabel(m.dueAt)}</span>}
                        {m.receiptAttachmentId && <span className="mov-tag">🧾 comprobante</span>}
                        {m.status !== 'CONFIRMED' && <Pill tone={STATUS_META[m.status].tone}>{STATUS_META[m.status].label}</Pill>}
                      </div>
                    </div>
                    <div className={`mov-item-amount tone-${TYPE_META[m.type].tone}`}>{formatGs(m.amount)}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : tab === 'balance' ? (
          <div className="mov-balance">
            <StatGrid>
              <StatCard label="Ingresos" value={formatGs(balance?.ingresos || 0)} tone="success" />
              <StatCard label="Gastos" value={formatGs(balance?.gastos || 0)} tone="danger" />
              <StatCard label="Saldo neto" value={formatGs(balance?.saldoNeto || 0)} tone={(balance?.saldoNeto || 0) >= 0 ? 'primary' : 'danger'} />
              <StatCard label="Por cobrar" value={formatGs(balance?.porCobrar || 0)} tone="warning" />
              <StatCard label="Por pagar" value={formatGs(balance?.porPagar || 0)} tone="warning" />
              <StatCard label="Me deben" value={formatGs(balance?.meDeben || 0)} tone="primary" />
              <StatCard label="Debo" value={formatGs(balance?.debo || 0)} tone="violet" />
            </StatGrid>
          </div>
        ) : (
          <div className="mov-report">
            <h3 className="mov-report-title">Gastos por categoría</h3>
            {byCategory.length === 0 ? (
              <EmptyState icon="📊" title="Sin gastos en este período" />
            ) : (
              <ul className="mov-cat-bars">
                {byCategory.map((c) => (
                  <li key={c.category} className="mov-cat-row">
                    <span className="mov-cat-name">{c.category}</span>
                    <span className="mov-cat-bar"><i style={{ width: `${Math.max(4, (c.total / maxCat) * 100)}%` }} /></span>
                    <span className="mov-cat-val">{formatGs(c.total)}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </Panel>

      {modal && (
        <Modal title={modal.id ? 'Editar movimiento' : 'Nuevo movimiento'} onClose={() => setModal(null)} className="mov-modal">
          <form onSubmit={save} className="mov-form">
            <div className="mov-form-row">
              <label className="field">
                <span>Tipo</span>
                <select className="input" value={modal.type} onChange={(e) => setModal({ ...modal, type: e.target.value as FinanceType })}>
                  {TYPE_OPTIONS.map((t) => <option key={t} value={t}>{TYPE_META[t].emoji} {TYPE_META[t].label}</option>)}
                </select>
              </label>
              <label className="field">
                <span>Monto (₲)</span>
                <input className="input" inputMode="numeric" value={modal.amount} onChange={(e) => setModal({ ...modal, amount: e.target.value })} placeholder="150000" autoFocus />
              </label>
            </div>
            <label className="field">
              <span>Descripción <small>(opcional)</small></span>
              <input className="input" value={modal.description} onChange={(e) => setModal({ ...modal, description: e.target.value })} placeholder="Ej: combustible, super, alquiler…" />
            </label>
            <div className="mov-form-row">
              <label className="field">
                <span>Persona / comercio <small>(opcional)</small></span>
                <input className="input" value={modal.counterparty} onChange={(e) => setModal({ ...modal, counterparty: e.target.value })} placeholder="Ej: Juan, Petrobras…" />
              </label>
              <label className="field">
                <span>Categoría <small>(opcional)</small></span>
                <input className="input" value={modal.category} onChange={(e) => setModal({ ...modal, category: e.target.value })} placeholder="Ej: Transporte" />
              </label>
            </div>
            <div className="mov-form-row">
              <label className="field">
                <span>Fecha</span>
                <input className="input" type="date" value={modal.date} onChange={(e) => setModal({ ...modal, date: e.target.value })} />
              </label>
              {isPending && (
                <label className="field">
                  <span>Vencimiento <small>(opcional)</small></span>
                  <input className="input" type="date" value={modal.dueDate} onChange={(e) => setModal({ ...modal, dueDate: e.target.value })} />
                </label>
              )}
              {isPending && (
                <label className="field">
                  <span>Cuotas <small>(opcional)</small></span>
                  <input className="input" inputMode="numeric" value={modal.installments} onChange={(e) => setModal({ ...modal, installments: e.target.value })} placeholder="1" />
                </label>
              )}
            </div>

            <div className="mov-modal-actions">
              <div className="mov-modal-left">
                {modal.id && modal.status === 'PENDING' && <button type="button" className="btn secondary small" disabled={saving} onClick={markSettled}>✓ Marcar saldado</button>}
                {modal.id && <button type="button" className="btn danger small" disabled={saving} onClick={remove}>Eliminar</button>}
              </div>
              <div className="mov-modal-right">
                <button type="button" className="btn secondary" onClick={() => setModal(null)}>Cerrar</button>
                <button type="submit" className="btn primary" disabled={saving}>{saving ? 'Guardando…' : modal.id ? 'Guardar' : 'Registrar'}</button>
              </div>
            </div>
          </form>
        </Modal>
      )}
    </PageShell>
  );
}
