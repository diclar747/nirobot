import { FormEvent, useCallback, useEffect, useState } from 'react';
import { displayContact } from '../lib/format';
import { apiGet, apiPatch, apiPost, apiUpload, ApiError } from '../lib/api';
import { formatGs } from '../components/BillingGate';
import { Modal } from '../components/Modal';
import { EmptyState, LoadingRows, PageHeader, PageShell, Panel, Pill, StatCard, StatGrid, type Tone } from '../components/PageKit';
import { Ui } from '../components/Ui';
import { AdminApplications } from '../components/partner/AdminApplications';
import { useAlerts } from '../context/AlertContext';
import { PayoutDestination } from '../components/partner/PartnerTabs';
import { COMMISSION_STATE, KIND_LABEL, MEMBERSHIP_LABEL, PAYOUT_STATE, fmtDate, fmtDay, localToday, type Membership, type Payout } from '../components/partner/types';
import '../styles/affiliates.css';
import '../styles/partner.css';

interface Balance { pending: number; available: number; requested: number; paid: number; lost: number; earned: number }
interface AffiliateRow {
  id: string; name: string; phone: string | null; owner: { name: string; email: string } | null; enabled: boolean; verifiedAt: string | null;
  code: string | null; link: string | null; rate: number; customRate: number | null; planActive: boolean; membership: Membership; referrals: number; balance: Balance;
}
type PayoutRow = Payout & { affiliate: string; affiliateOrgId: string };
type PayoutKind = 'approve' | 'pay' | 'reject';
interface Admin {
  settings: ProgramSettings;
  summary: { affiliates: number; requests: number; suspended: number; pendingPayouts: number; pendingAmount: number };
  affiliates: AffiliateRow[]; payouts: PayoutRow[];
}
export interface ProgramSettings { defaultRate: number; minPayoutGs: number; holdDays: number; renewals: boolean }
interface Detail {
  overview: { link: string | null; balance: Balance; counts: { referrals: number; activeReferrals: number } };
  referrals: { id: string; name: string; state: string; totalPaid: number; payments: number; commission: number }[];
  earnings: { id: string; kind: string; client: string | null; amount: number; rate: number; status: string; note: string | null; availableAt: string | null; createdAt: string }[];
}

export function SuperadminAffiliates() {
  const { confirm } = useAlerts();
  const [data, setData] = useState<Admin | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ row: AffiliateRow; data: Detail } | null>(null);
  const [payoutAction, setPayoutAction] = useState<{ payout: PayoutRow; kind: PayoutKind } | null>(null);
  const [rateFor, setRateFor] = useState<AffiliateRow | null>(null);

  const load = useCallback(async () => {
    try { setData(await apiGet<Admin>('/api/superadmin/affiliates')); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo cargar el programa de socios'); }
  }, []);
  useEffect(() => { load(); }, [load]);

  async function setEnabled(row: AffiliateRow, enabled: boolean) {
    setBusy(row.id); setError(null);
    try { await apiPatch(`/api/superadmin/affiliates/${row.id}`, { enabled }); await load(); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo cambiar el estado'); }
    finally { setBusy(null); }
  }
  async function openDetail(row: AffiliateRow) {
    try { setDetail({ row, data: await apiGet<Detail>(`/api/superadmin/affiliates/${row.id}`) }); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo abrir el detalle'); }
  }
  async function commissionAction(id: string, action: 'void' | 'refund') {
    const note = window.prompt(action === 'void'
      ? 'Motivo de la anulación (queda en el historial):'
      : 'Motivo de la devolución. Si la comisión ya se depositó, se descuenta de las próximas ganancias del socio:');
    if (note === null) return;
    try { await apiPost(`/api/superadmin/affiliates/commissions/${id}/${action}`, { note: note || undefined }); if (detail) await openDetail(detail.row); await load(); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo aplicar'); }
  }
  async function addAdjustment(row: AffiliateRow) {
    const raw = window.prompt('Monto del ajuste en Gs (negativo para descontar), ej. 20000 o -15000:');
    if (raw === null) return;
    const amount = Number(String(raw).replace(/[^0-9-]/g, ''));
    const note = window.prompt('Motivo del ajuste (lo ve el socio):');
    if (note === null) return;
    try { await apiPost(`/api/superadmin/affiliates/${row.id}/adjustments`, { amount, note }); await openDetail(row); await load(); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo registrar el ajuste'); }
  }

  const active = (data?.affiliates || []).filter((a) => a.enabled);
  const s = data?.summary;

  return (
    <PageShell>
      <PageHeader tone="emerald" icon={<Ui name="crown" size={22} />} title="Socios"
        subtitle={data ? `Comisión general ${data.settings.defaultRate} % · retiro mínimo ${formatGs(data.settings.minPayoutGs)}` : 'Revendedores, solicitudes y retiros'}
        hero={{ eyebrow: 'Programa de socios', title: 'Revisá solicitudes, seguí a tus socios y pagá sus retiros.', compact: true }} />
      {error && <div className="campaign-alert error">{error}</div>}

      {data && <ProgramSettingsCard settings={data.settings} onChanged={(next) => setData((cur) => (cur ? { ...cur, settings: next } : cur))} />}

      <div className="aff-actions">
        <a className="btn secondary small" href="/api/superadmin/affiliates/export/commissions.csv"><Ui name="download" size={14} /> Exportar comisiones (CSV)</a>
        <a className="btn secondary small" href="/api/superadmin/affiliates/export/payouts.csv"><Ui name="download" size={14} /> Exportar liquidaciones (CSV)</a>
        <small>Cada decisión (solicitudes, suspensiones, %, devoluciones, ajustes, retiros) queda con el administrador y la fecha en Reportes → Registro de auditoría.</small>
      </div>

      <StatGrid>
        <StatCard label="Socios habilitados" value={s?.affiliates ?? '—'} hint={s && s.suspended > 0 ? `${s.suspended} suspendido${s.suspended === 1 ? '' : 's'}` : 'Aprobados y verificados'} tone="success" />
        <StatCard label="Solicitudes por revisar" value={s?.requests ?? '—'} hint="Esperan una decisión" tone="warning" />
        <StatCard label="Retiros en curso" value={s?.pendingPayouts ?? '—'} hint={s ? `${formatGs(s.pendingAmount)} reservados (pendientes y aprobados)` : ''} tone="violet" />
      </StatGrid>

      <AdminApplications onChanged={load} />

      <Panel flush title="Socios habilitados">
        {!data ? <LoadingRows /> : active.length === 0 ? <EmptyState title="Todavía no hay socios habilitados" text="Un cliente pasa a ser socio cuando se aprueba su solicitud." /> : (
          <div className="page-table-wrap"><table>
            <thead><tr><th>Socio</th><th className="num">%</th><th>Membresía</th><th className="num">Referidos</th><th className="num">Disponible</th><th className="num">Pagado</th><th className="num">Perdido</th><th></th></tr></thead>
            <tbody>{active.map((r) => (
              <tr key={r.id}><td><b>{r.name}</b><div className="aff-sub">{[displayContact(r.owner?.email, r.phone), r.code && `código ${r.code}`].filter(Boolean).join(' · ')}</div></td>
                <td className="num">{r.rate} %{r.customRate ? '*' : ''}</td>
                <td><Pill tone={r.membership.active ? 'success' : 'danger'} dot>{MEMBERSHIP_LABEL[r.membership.state]}</Pill>{r.membership.endsAt && <div className="aff-sub">vence {fmtDay(r.membership.endsAt)}</div>}</td>
                <td className="num">{r.referrals}</td><td className="num">{formatGs(r.balance.available)}{r.balance.pending > 0 && <div className="aff-sub">{formatGs(r.balance.pending)} en garantía</div>}{r.balance.requested > 0 && <div className="aff-sub">{formatGs(r.balance.requested)} en retiro</div>}</td>
                <td className="num">{formatGs(r.balance.paid)}</td><td className="num">{formatGs(r.balance.lost)}</td>
                <td className="actions"><div className="sa-row-actions">
                  <button className="btn secondary small" onClick={() => openDetail(r)}>Detalle</button>
                  <button className="btn secondary small" onClick={() => setRateFor(r)}>% propio</button>
                  <button className="btn secondary small" disabled={busy === r.id} onClick={async () => { if (await confirm({ title: 'Suspender programa de socios', message: `¿Suspender el programa de socios de ${r.name}? Pierde el panel y deja de generar comisiones. Su solicitud sigue aprobada: se reactiva desde «Clientes y cobros».`, confirmLabel: 'Suspender', tone: 'danger' })) setEnabled(r, false); }}>Suspender</button>
                </div></td></tr>))}</tbody></table></div>
        )}
        <p className="aff-sub" style={{ padding: '8px 16px' }}>* % propio distinto del general.</p>
      </Panel>

      <Panel flush title="Solicitudes de retiro">
        {!data ? <LoadingRows /> : data.payouts.length === 0 ? <EmptyState title="Sin retiros todavía" /> : (
          <div className="page-table-wrap"><table>
            <thead><tr><th>Pedido</th><th>Socio</th><th className="num">Importe</th><th>Estado</th><th>Destino confirmado</th><th>Observaciones / comprobante</th><th></th></tr></thead>
            <tbody>{data.payouts.map((p) => { const st = PAYOUT_STATE[p.status]; return (
              <tr key={p.id}><td>{fmtDate(p.requestedAt)}</td><td><b>{p.affiliate}</b></td><td className="num"><b>{formatGs(p.amount)}</b></td>
                <td><Pill tone={st.tone} dot>{st.label}</Pill>
                  {p.status === 'approved' && <div className="aff-sub">Aprobado {fmtDay(p.approvedAt)} · falta pagar</div>}
                  {p.status === 'paid' && <div className="aff-sub">Transferido {fmtDay(p.paidAt)}</div>}
                  {p.status === 'rejected' && <div className="aff-sub">{fmtDay(p.processedAt)}</div>}</td>
                <td><PayoutDestination payout={p} /></td>
                <td className="aff-wrap">{p.note || (p.receipt ? '' : '—')}{p.receipt && <div><a href={p.receipt.url} target="_blank" rel="noreferrer">Ver comprobante</a>{p.reference ? ` · Ref. ${p.reference}` : ''}</div>}</td>
                <td className="actions">{(p.status === 'pending' || p.status === 'approved') && <div className="sa-row-actions">
                  {p.status === 'pending' && <button className="btn small" onClick={() => setPayoutAction({ payout: p, kind: 'approve' })}>Aprobar</button>}
                  {p.status === 'approved' && <button className="btn small" onClick={() => setPayoutAction({ payout: p, kind: 'pay' })}>Registrar pago</button>}
                  <button className="btn secondary small" onClick={() => setPayoutAction({ payout: p, kind: 'reject' })}>Rechazar</button>
                </div>}</td></tr>); })}</tbody></table></div>
        )}
        <p className="aff-sub" style={{ padding: '8px 16px' }}>Pendiente → Aprobado → Pagado. «Aprobado» todavía no es pagado: para marcarlo pagado hay que registrar la transferencia con su fecha, referencia y comprobante.</p>
      </Panel>

      {detail && (
        <Modal title={`Socio · ${detail.row.name}`} onClose={() => setDetail(null)}>
          <div style={{ display: 'grid', gap: 14 }}>
            <div style={{ fontSize: 13 }}>Enlace: <code>{detail.data.overview.link}</code></div>
            <div><h4 style={{ margin: '0 0 6px' }}>Clientes referidos ({detail.data.referrals.length})</h4>
              {detail.data.referrals.length === 0 ? <span className="aff-sub">Sin referidos</span> : detail.data.referrals.map((r) => <div key={r.id} style={{ fontSize: 13, padding: '3px 0' }}>{r.name} · {r.state} · pagó {formatGs(r.totalPaid)} ({r.payments}) · comisión {formatGs(r.commission)}</div>)}</div>
            <div><h4 style={{ margin: '0 0 6px' }}>Comisiones</h4>
              {detail.data.earnings.length === 0 ? <span className="aff-sub">Sin comisiones</span> : detail.data.earnings.map((e) => { const st = COMMISSION_STATE[e.status] || { label: e.status, tone: 'neutral' as Tone };
                return <div key={e.id} style={{ fontSize: 13, padding: '3px 0', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>{fmtDate(e.createdAt)} · {KIND_LABEL[e.kind] || e.kind} · {e.client || '—'} · <b>{formatGs(e.amount)}</b>{e.kind === 'sale' ? ` (${e.rate} %)` : ''} <Pill tone={st.tone}>{st.label}</Pill>{e.note && <span className="aff-sub">{e.note}</span>}
                  {['available', 'pending'].includes(e.status) && <button className="btn secondary small" onClick={() => commissionAction(e.id, 'void')}>Anular</button>}
                  {e.kind === 'sale' && ['available', 'pending', 'paid'].includes(e.status) && <button className="btn secondary small" onClick={() => commissionAction(e.id, 'refund')}>Registrar devolución</button>}</div>; })}
              <button className="btn secondary small" style={{ marginTop: 8 }} onClick={() => addAdjustment(detail.row)}><Ui name="plus" size={14} /> Ajuste manual</button></div>
          </div>
        </Modal>
      )}
      {payoutAction && <PayoutModal {...payoutAction} onClose={() => setPayoutAction(null)} onDone={() => { setPayoutAction(null); load(); }} />}
      {rateFor && <RateModal row={rateFor} defaultRate={data?.settings.defaultRate || 50} onClose={() => setRateFor(null)} onDone={() => { setRateFor(null); load(); }} />}
    </PageShell>
  );
}

function PayoutModal({ payout, kind, onClose, onDone }: { payout: PayoutRow; kind: PayoutKind; onClose: () => void; onDone: () => void }) {
  const [reference, setReference] = useState('');
  const [transferDate, setTransferDate] = useState(localToday());
  const [receipt, setReceipt] = useState<File | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (kind === 'pay' && !receipt) { setError('Adjuntá el comprobante de la transferencia.'); return; }
    setBusy(true); setError(null);
    try {
      const url = `/api/superadmin/affiliates/payouts/${payout.id}/${kind}`;
      if (kind === 'pay') {
        const body = new FormData();
        body.append('reference', reference.trim()); body.append('transferDate', transferDate);
        if (note.trim()) body.append('note', note.trim());
        if (receipt) body.append('receipt', receipt);
        await apiUpload(url, body);
      } else {
        await apiPost(url, kind === 'reject' ? { note: note.trim() } : { note: note.trim() || undefined });
      }
      onDone();
    } catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo procesar el retiro'); setBusy(false); }
  }
  const title = { approve: `Aprobar retiro de ${payout.affiliate}`, pay: `Registrar el pago a ${payout.affiliate}`, reject: `Rechazar retiro de ${payout.affiliate}` }[kind];
  return (
    <Modal title={title} onClose={onClose}>
      <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
        <div className="aff-payout-amount"><span>Importe solicitado</span><strong>{formatGs(payout.amount)}</strong><small>Pedido el {fmtDate(payout.requestedAt)}</small></div>
        <div><span className="aff-sub">Cuenta de destino confirmada por el socio al pedirlo</span><PayoutDestination payout={payout} /></div>
        {kind === 'approve' && <p className="aff-sub" style={{ margin: 0 }}>Aprobar no es pagar: el importe sigue reservado hasta que registres la transferencia.</p>}
        {kind === 'pay' && (
          <>
            <label className="field"><span>Fecha de la transferencia</span><input className="input" type="date" required max={localToday()} value={transferDate} onChange={(e) => setTransferDate(e.target.value)} /></label>
            <label className="field"><span>Referencia o número de la transferencia</span><input className="input" required minLength={2} maxLength={200} value={reference} onChange={(e) => setReference(e.target.value)} /></label>
            <label className="field"><span>Comprobante (imagen o PDF, hasta 8 MB)</span><input className="input" type="file" required accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => setReceipt(e.target.files?.[0] || null)} /></label>
          </>
        )}
        <label className="field"><span>{kind === 'reject' ? 'Motivo del rechazo (se lo mostramos al socio)' : 'Observaciones (opcional, las ve el socio)'}</span><textarea className="input" rows={3} maxLength={500} required={kind === 'reject'} minLength={kind === 'reject' ? 3 : undefined} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        {kind === 'reject' && <p className="aff-sub" style={{ margin: 0 }}>El importe reservado vuelve al saldo disponible del socio.</p>}
        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={busy}>{busy ? 'Guardando…' : { approve: 'Aprobar retiro', pay: 'Marcar como pagado', reject: 'Rechazar retiro' }[kind]}</button>
        </div>
      </form>
    </Modal>
  );
}

function RateModal({ row, defaultRate, onClose, onDone }: { row: AffiliateRow; defaultRate: number; onClose: () => void; onDone: () => void }) {
  const [rate, setRate] = useState(String(row.customRate ?? ''));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try { await apiPatch(`/api/superadmin/affiliates/${row.id}`, { rate: rate.trim() === '' ? null : Number(rate) }); onDone(); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo guardar'); setBusy(false); }
  }
  return (
    <Modal title={`% de comisión de ${row.name}`} onClose={onClose}>
      <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
        <label className="field"><span>Porcentaje propio (vacío = el general, {defaultRate} %)</span>
          <input className="input aff-rate-input" type="number" min={1} max={90} value={rate} onChange={(e) => setRate(e.target.value)} placeholder={String(defaultRate)} />
        </label>
        <small className="aff-sub">Se aplica a los pagos que lleguen desde ahora; las comisiones ya registradas no cambian.</small>
        {error && <div className="campaign-alert error">{error}</div>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={busy}>{busy ? 'Guardando…' : 'Guardar'}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Reglas del programa: % general, días de garantía, renovaciones y mínimo de retiro. */
function ProgramSettingsCard({ settings, onChanged }: { settings: ProgramSettings; onChanged: (next: ProgramSettings) => void }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ rate: String(settings.defaultRate), holdDays: String(settings.holdDays), minPayoutGs: String(settings.minPayoutGs), renewals: settings.renewals });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (!editing) setForm({ rate: String(settings.defaultRate), holdDays: String(settings.holdDays), minPayoutGs: String(settings.minPayoutGs), renewals: settings.renewals }); }, [settings, editing]);

  async function save() {
    const rate = Number(form.rate); const holdDays = Number(form.holdDays); const minPayoutGs = Number(String(form.minPayoutGs).replace(/\D/g, ''));
    if (!Number.isInteger(rate) || rate < 1 || rate > 90) { setError('La comisión va de 1 a 90 %'); return; }
    if (!Number.isInteger(holdDays) || holdDays < 0 || holdDays > 90) { setError('Los días de garantía van de 0 a 90'); return; }
    setBusy(true); setError(null);
    try {
      const res = await apiPatch<{ settings: { rate: number; holdDays: number; renewals: boolean; minPayoutGs: number } }>('/api/superadmin/affiliates/settings', { rate, holdDays, renewals: form.renewals, minPayoutGs });
      onChanged({ defaultRate: res.settings.rate, holdDays: res.settings.holdDays, renewals: res.settings.renewals, minPayoutGs: res.settings.minPayoutGs });
      setEditing(false);
    } catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo guardar'); }
    finally { setBusy(false); }
  }

  return (
    <Panel title="Reglas del programa de socios" actions={!editing && <button className="btn secondary small" onClick={() => setEditing(true)}>Cambiar</button>}>
      {!editing ? (
        <div className="aff-rules">
          <div><span>Comisión general</span><strong>{settings.defaultRate} %</strong><small>Sobre el monto cobrado del plan. Un % propio por socio la reemplaza.</small></div>
          <div><span>Garantía</span><strong>{settings.holdDays} día(s)</strong><small>{settings.holdDays > 0 ? 'La comisión queda pendiente y después se aprueba.' : 'Se aprueba en el momento del pago.'}</small></div>
          <div><span>Renovaciones</span><strong>{settings.renewals ? 'Sí comisionan' : 'Solo el 1er pago'}</strong><small>{settings.renewals ? 'Cada pago mensual del cliente genera comisión.' : 'Solo la primera venta genera comisión.'}</small></div>
          <div><span>Retiro mínimo</span><strong>{formatGs(settings.minPayoutGs)}</strong><small>Sobre lo aprobado (neto de devoluciones y ajustes).</small></div>
        </div>
      ) : (
        <div className="aff-rules-form">
          <label className="field"><span>Comisión general (%)</span><input className="input aff-rate-input" type="number" min={1} max={90} value={form.rate} onChange={(e) => setForm({ ...form, rate: e.target.value })} /></label>
          <label className="field"><span>Días de garantía</span><input className="input aff-rate-input" type="number" min={0} max={90} value={form.holdDays} onChange={(e) => setForm({ ...form, holdDays: e.target.value })} /></label>
          <label className="field"><span>Retiro mínimo (Gs)</span><input className="input" style={{ width: 140 }} inputMode="numeric" value={form.minPayoutGs} onChange={(e) => setForm({ ...form, minPayoutGs: e.target.value })} /></label>
          <label className="aff-terms-check" style={{ alignSelf: 'end' }}><input type="checkbox" checked={form.renewals} onChange={(e) => setForm({ ...form, renewals: e.target.checked })} /> Las renovaciones también comisionan</label>
          <small className="aff-sub" style={{ gridColumn: '1 / -1' }}>Se aplica a los pagos que lleguen desde ahora; las comisiones ya generadas no cambian.</small>
          {error && <small style={{ color: 'var(--danger)', gridColumn: '1 / -1' }}>{error}</small>}
          <div style={{ display: 'flex', gap: 8, gridColumn: '1 / -1' }}>
            <button className="btn secondary small" disabled={busy} onClick={() => { setEditing(false); setError(null); }}>Cancelar</button>
            <button className="btn small" disabled={busy} onClick={save}>{busy ? 'Guardando…' : 'Guardar reglas'}</button>
          </div>
        </div>
      )}
    </Panel>
  );
}
