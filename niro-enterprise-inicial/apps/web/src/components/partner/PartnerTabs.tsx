import { FormEvent, useCallback, useEffect, useState } from 'react';
import { apiGet, apiPost, api, ApiError } from '../../lib/api';
import { formatGs } from '../BillingGate';
import { Modal } from '../Modal';
import { EmptyState, LoadingRows, Panel, Pill, type Tone } from '../PageKit';
import { Ui } from '../Ui';
import {
  ACCOUNT_TYPES, COMMISSION_STATE, KIND_LABEL, PAYOUT_STATE, fmtDate, fmtDay,
  type Dashboard, type Earning, type Page, type Payout, type PayoutProfile, type Referral, type ReferralCounts
} from './types';

const query = (params: Record<string, string | number | undefined>) => {
  const search = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => { if (value !== undefined && value !== '') search.set(key, String(value)); });
  const text = search.toString();
  return text ? `?${text}` : '';
};

export function Pager({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="partner-pager">
      <span>{total === 0 ? 'Sin registros' : `${(page - 1) * pageSize + 1}–${Math.min(total, page * pageSize)} de ${total}`}</span>
      <div>
        <button className="btn secondary small" disabled={page <= 1} onClick={() => onPage(page - 1)}>Anterior</button>
        <span>Página {page} de {pages}</span>
        <button className="btn secondary small" disabled={page >= pages} onClick={() => onPage(page + 1)}>Siguiente</button>
      </div>
    </div>
  );
}

/** Filtros por fecha y estado de los historiales (comisiones y retiros). */
function HistoryFilters({ value, onChange, statuses, exportHref }: {
  value: { from: string; to: string; status: string }; onChange: (next: { from: string; to: string; status: string }) => void;
  statuses: Record<string, { label: string; tone: Tone }>; exportHref: string;
}) {
  const active = Boolean(value.from || value.to || value.status);
  return (
    <div className="partner-filters in-panel">
      <label className="partner-filters-date">Desde <input className="input" type="date" value={value.from} max={value.to || undefined} onChange={(e) => onChange({ ...value, from: e.target.value })} /></label>
      <label className="partner-filters-date">Hasta <input className="input" type="date" value={value.to} min={value.from || undefined} onChange={(e) => onChange({ ...value, to: e.target.value })} /></label>
      <label className="partner-filters-date">Estado
        <select className="input" value={value.status} onChange={(e) => onChange({ ...value, status: e.target.value })}>
          <option value="">Todos</option>
          {Object.entries(statuses).map(([key, item]) => <option key={key} value={key}>{item.label}</option>)}
        </select>
      </label>
      {active && <button className="btn secondary small" onClick={() => onChange({ from: '', to: '', status: '' })}>Limpiar filtros</button>}
      <a className="btn secondary small partner-filters-export" href={exportHref}><Ui name="download" size={14} /> Exportar CSV</a>
    </div>
  );
}

const REFERRAL_STATE: Record<string, { label: string; tone: Tone }> = {
  active: { label: 'Activa', tone: 'success' }, exempt: { label: 'Activa (sin cargo)', tone: 'success' },
  trial: { label: 'En prueba gratuita', tone: 'primary' }, expired: { label: 'Vencida', tone: 'danger' }
};

/** Lista de referidos con filtros: activo, inactivo, próximo a vencer (7/15/30 días), fecha de registro y nombre. */
export function ReferralsTab({ counts }: { counts: ReferralCounts | null }) {
  const [rows, setRows] = useState<Referral[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<'' | 'active' | 'inactive' | 'expiring'>('');
  const [expiringDays, setExpiringDays] = useState(30);
  const [q, setQ] = useState('');
  const [dates, setDates] = useState({ from: '', to: '' });

  useEffect(() => {
    // La búsqueda espera a que se deje de escribir.
    const timer = setTimeout(() => {
      apiGet<{ referrals: Referral[] }>(`/api/org/affiliate/referrals${query({ status, expiringDays: status === 'expiring' ? expiringDays : undefined, q: q.trim(), from: dates.from, to: dates.to })}`)
        .then((res) => { setRows(res.referrals); setError(null); })
        .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudo cargar la lista de referidos'));
    }, q ? 300 : 0);
    return () => clearTimeout(timer);
  }, [status, expiringDays, q, dates.from, dates.to]);

  const chips: { key: typeof status; label: string; count?: number }[] = [
    { key: '', label: 'Todos', count: counts?.total }, { key: 'active', label: 'Activos', count: counts?.active },
    { key: 'inactive', label: 'Inactivos', count: counts?.inactive }, { key: 'expiring', label: 'Próximos a vencer', count: counts?.expiring30 }
  ];
  const filtered = Boolean(status || q || dates.from || dates.to);

  return (
    <Panel flush title="Mis referidos">
      <div className="partner-filters in-panel">
        <label className="partner-search"><Ui name="search" size={15} /><input className="input" type="search" placeholder="Buscar por nombre…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar referido por nombre" /></label>
        {chips.map((chip) => <button key={chip.key || 'all'} className={`btn small ${status === chip.key ? '' : 'secondary'}`} aria-pressed={status === chip.key} onClick={() => setStatus(chip.key)}>{chip.label}{chip.count !== undefined ? ` (${chip.count})` : ''}</button>)}
        {status === 'expiring' && (
          <span className="partner-filters-days" role="group" aria-label="Vencen en">
            Vencen en {[7, 15, 30].map((days) => <button key={days} className={`btn small ${expiringDays === days ? '' : 'secondary'}`} aria-pressed={expiringDays === days} onClick={() => setExpiringDays(days)}>{days} días</button>)}
          </span>
        )}
        <label className="partner-filters-date">Registro desde <input className="input" type="date" value={dates.from} max={dates.to || undefined} onChange={(e) => setDates({ ...dates, from: e.target.value })} /></label>
        <label className="partner-filters-date">hasta <input className="input" type="date" value={dates.to} min={dates.from || undefined} onChange={(e) => setDates({ ...dates, to: e.target.value })} /></label>
        {filtered && <button className="btn secondary small" onClick={() => { setStatus(''); setQ(''); setDates({ from: '', to: '' }); }}>Limpiar filtros</button>}
      </div>
      {error && <div className="campaign-alert error" style={{ margin: 16 }}>{error}</div>}
      {!rows ? <LoadingRows /> : rows.length === 0 ? (
        filtered
          ? <EmptyState icon={<Ui name="search" size={26} />} title="Ningún referido coincide con los filtros" />
          : <EmptyState icon={<Ui name="users" size={26} />} title="Todavía no tenés referidos" text="Compartí tu enlace o tu QR: cuando alguien se registre con él, aparece acá." />
      ) : (
        <div className="page-table-wrap"><table>
          <thead><tr><th>Referido</th><th>Registro</th><th>Membresía</th><th>Vencimiento</th><th className="num">Comisiones ganadas</th><th className="num">Perdidas</th></tr></thead>
          <tbody>{rows.map((r) => { const st = REFERRAL_STATE[r.state]; return (
            <tr key={r.id}>
              <td><b>{r.name}</b>{r.phone && <div className="aff-sub">{r.phone}</div>}</td>
              <td>{fmtDay(r.joinedAt)}</td>
              <td><Pill tone={st.tone} dot>{st.label}</Pill><div className="aff-sub">{r.planName || 'Sin plan'}</div></td>
              <td>{r.paidUntil ? <>{fmtDay(r.paidUntil)}<div className={`aff-sub${r.daysLeft !== null && r.daysLeft <= 7 ? ' danger' : ''}`}>{r.daysLeft === 0 ? 'Vence hoy' : `Quedan ${r.daysLeft} día${r.daysLeft === 1 ? '' : 's'}`}</div></> : <span className="aff-sub">{r.state === 'exempt' ? 'Sin vencimiento' : 'Sin plan pago'}</span>}</td>
              <td className="num"><b>{formatGs(r.commission)}</b><div className="aff-sub">{r.payments} pago{r.payments === 1 ? '' : 's'}</div></td>
              <td className="num">{r.lost > 0 ? <span className="aff-negative">{formatGs(r.lost)}</span> : '—'}</td>
            </tr>); })}</tbody></table></div>
      )}
    </Panel>
  );
}

const REASON_LABEL: Record<string, string> = { plan_vencido: 'Tu membresía estaba inactiva cuando se confirmó el pago', devolucion: 'El pago del referido se devolvió', anulada: 'Anulada por la administración' };

/** Historial de comisiones: referido, pago de origen, fecha, base, %, importe y estado. */
export function EarningsTab({ version }: { version: number }) {
  const [filters, setFilters] = useState({ from: '', to: '', status: '' });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Page<Earning> | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    apiGet<Page<Earning>>(`/api/org/affiliate/earnings${query({ ...filters, page, pageSize: 20 })}`)
      .then((res) => { setData(res); setError(null); })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudo cargar el historial'));
  }, [filters, page, version]);
  return (
    <Panel flush title="Historial de comisiones">
      <HistoryFilters value={filters} onChange={(next) => { setFilters(next); setPage(1); }} statuses={COMMISSION_STATE} exportHref={`/api/org/affiliate/earnings.csv${query(filters)}`} />
      {error && <div className="campaign-alert error" style={{ margin: 16 }}>{error}</div>}
      {!data ? <LoadingRows /> : data.items.length === 0 ? <EmptyState icon={<Ui name="chart" size={26} />} title="Sin comisiones para mostrar" text="Cada pago confirmado de un referido queda registrado acá, se gane o se pierda." /> : (
        <>
          <div className="page-table-wrap"><table>
            <thead><tr><th>Fecha</th><th>Referido</th><th>Pago de origen</th><th className="num">Base de cálculo</th><th className="num">%</th><th className="num">Importe</th><th>Estado</th></tr></thead>
            <tbody>{data.items.map((e) => { const st = COMMISSION_STATE[e.status] || { label: e.status, tone: 'neutral' as Tone }; return (
              <tr key={e.id}>
                <td>{fmtDate(e.createdAt)}</td>
                <td><b>{e.client || '—'}</b>{e.kind !== 'sale' && <div className="aff-sub">{KIND_LABEL[e.kind]}</div>}</td>
                <td>{e.payment ? <>{e.payment.planName || 'Plan'}<div className="aff-sub">Pago {e.payment.ref}{e.payment.paidAt ? ` · confirmado ${fmtDay(e.payment.paidAt)}` : ''}</div></> : <span className="aff-sub">{e.note || KIND_LABEL[e.kind] || '—'}</span>}</td>
                <td className="num">{e.kind === 'adjustment' ? '—' : formatGs(e.baseAmount)}</td>
                <td className="num">{e.kind === 'adjustment' ? '—' : `${e.rate} %`}</td>
                <td className={`num ${e.amount < 0 || e.status === 'lost' ? 'aff-negative' : ''}`}><b>{formatGs(e.amount)}</b></td>
                <td><Pill tone={st.tone} dot>{st.label}</Pill>
                  {e.reason && REASON_LABEL[e.reason] && <div className={`aff-sub${e.status === 'lost' ? ' danger' : ''}`}>{REASON_LABEL[e.reason]}</div>}
                  {e.status === 'pending' && e.availableAt && <div className="aff-sub">Disponible desde el {fmtDay(e.availableAt)}</div>}
                  {e.payment && e.note && <div className="aff-sub">{e.note}</div>}</td>
              </tr>); })}</tbody></table></div>
          <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </>
      )}
    </Panel>
  );
}

/** Destino de un retiro: los datos bancarios confirmados al pedirlo. */
export function PayoutDestination({ payout }: { payout: Pick<Payout, 'bank' | 'details'> }) {
  if (!payout.bank) return <span className="aff-wrap">{payout.details}</span>;
  return (
    <div className="aff-wrap">
      <b>{payout.bank.bank}</b> · {payout.bank.accountTypeLabel}
      <div className="aff-sub">{payout.bank.accountNumber}</div>
      <div className="aff-sub">{payout.bank.holderName} · Doc. {payout.bank.holderDocument}</div>
      {payout.bank.extra && <div className="aff-sub">{payout.bank.extra}</div>}
    </div>
  );
}

/** Historial de retiros: fecha, importe, destino, estado, observaciones y comprobante cuando está pagado. */
export function PayoutsTab({ version }: { version: number }) {
  const [filters, setFilters] = useState({ from: '', to: '', status: '' });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<Page<Payout> | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    apiGet<Page<Payout>>(`/api/org/affiliate/payouts${query({ ...filters, page, pageSize: 20 })}`)
      .then((res) => { setData(res); setError(null); })
      .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudo cargar el historial'));
  }, [filters, page, version]);
  return (
    <Panel flush title="Historial de retiros">
      <HistoryFilters value={filters} onChange={(next) => { setFilters(next); setPage(1); }} statuses={PAYOUT_STATE} exportHref={`/api/org/affiliate/payouts.csv${query(filters)}`} />
      {error && <div className="campaign-alert error" style={{ margin: 16 }}>{error}</div>}
      {!data ? <LoadingRows /> : data.items.length === 0 ? <EmptyState icon={<Ui name="download" size={26} />} title="Sin retiros para mostrar" text="Pedí tus ganancias desde «Cobrar mis ganancias». Cada solicitud queda acá con su estado y su comprobante." /> : (
        <>
          <div className="page-table-wrap"><table>
            <thead><tr><th>Fecha del pedido</th><th className="num">Importe</th><th>Destino</th><th>Estado</th><th>Observaciones</th><th>Comprobante</th></tr></thead>
            <tbody>{data.items.map((p) => { const st = PAYOUT_STATE[p.status]; return (
              <tr key={p.id}>
                <td>{fmtDate(p.requestedAt)}</td>
                <td className="num"><b>{formatGs(p.amount)}</b></td>
                <td><PayoutDestination payout={p} /></td>
                <td><Pill tone={st.tone} dot>{st.label}</Pill>
                  {p.status === 'approved' && <div className="aff-sub">Aprobado el {fmtDay(p.approvedAt)}: falta la transferencia</div>}
                  {p.status === 'paid' && <div className="aff-sub">Transferido el {fmtDay(p.paidAt)}</div>}
                  {p.status === 'pending' && <div className="aff-sub">Importe reservado</div>}
                  {p.status === 'rejected' && <div className="aff-sub">Volvió a tu saldo disponible</div>}</td>
                <td className="aff-wrap">{p.note || '—'}</td>
                <td>{p.receipt ? <><a href={p.receipt.url} target="_blank" rel="noreferrer">Ver comprobante <Ui name="external" size={13} /></a>{p.reference && <div className="aff-sub">Ref. {p.reference}</div>}</> : '—'}</td>
              </tr>); })}</tbody></table></div>
          <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </>
      )}
    </Panel>
  );
}

const EMPTY_PROFILE = { bank: '', accountType: 'savings', accountNumber: '', holderName: '', holderDocument: '', extra: '' };

/** «Cobrar mis ganancias»: la cuenta donde cobrar y el pedido de retiro, con confirmación del importe y el destino. */
export function CashoutTab({ data, onChanged, onRequested }: { data: Dashboard; onChanged: () => void; onRequested: () => void }) {
  const [profile, setProfile] = useState<PayoutProfile | null>(data.payoutProfile);
  const [editing, setEditing] = useState(!data.payoutProfile);
  const [form, setForm] = useState(data.payoutProfile ? { ...EMPTY_PROFILE, ...data.payoutProfile } : EMPTY_PROFILE);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const available = Math.max(0, data.balance.available);
  const reserved = data.balance.requested;
  const reason = !profile ? 'Primero cargá la cuenta donde querés cobrar.'
    : reserved > 0 ? 'Ya tenés un retiro en curso. Cuando se pague o se resuelva vas a poder pedir otro.'
      : available <= 0 ? 'Todavía no tenés saldo disponible.'
        : available < data.minPayoutGs ? `Te faltan ${formatGs(data.minPayoutGs - available)} para llegar al mínimo de retiro (${formatGs(data.minPayoutGs)}).` : null;
  const set = (key: keyof typeof EMPTY_PROFILE) => (e: { target: { value: string } }) => setForm((cur) => ({ ...cur, [key]: e.target.value }));

  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      const res = await api<{ profile: PayoutProfile }>('/api/org/affiliate/payout-profile', { method: 'PUT', body: JSON.stringify(form) });
      setProfile(res.profile); setEditing(false); onChanged();
    } catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo guardar la cuenta'); }
    finally { setBusy(false); }
  }

  return (
    <>
      <Panel title="Cobrar mis ganancias">
        <div className="partner-cashout">
          <div className="aff-payout-amount"><span>Saldo disponible para retirar</span><strong>{formatGs(available)}</strong>
            <small>{reserved > 0 ? `${formatGs(reserved)} reservados en una solicitud en curso · ` : ''}Mínimo {formatGs(data.minPayoutGs)}</small></div>
          <div>
            <button className="btn" disabled={Boolean(reason) || editing} onClick={() => setConfirming(true)}><Ui name="download" size={16} /> Solicitar retiro</button>
            {(reason || editing) && <p className="aff-sub">{reason || 'Guardá la cuenta antes de pedir el retiro.'}</p>}
          </div>
        </div>
        <ol className="partner-flow" aria-label="Estados de un retiro">
          <li><b>Pendiente</b><span>Pedís el retiro: el importe queda reservado.</span></li>
          <li><b>Aprobado</b><span>La administración lo aprueba. Todavía no está pagado.</span></li>
          <li><b>Pagado</b><span>Se registra la transferencia, con fecha, referencia y comprobante.</span></li>
        </ol>
        <p className="aff-sub">Si un retiro se rechaza, te indicamos el motivo y el importe vuelve a tu saldo disponible.</p>
      </Panel>

      <Panel title="Cuenta donde cobrás" actions={profile && !editing ? <button className="btn secondary small" onClick={() => { setForm({ ...EMPTY_PROFILE, ...profile }); setEditing(true); }}><Ui name="edit" size={14} /> Editar</button> : undefined}>
        {profile && !editing ? (
          <dl className="partner-data">
            <div><dt>Banco o billetera</dt><dd>{profile.bank}</dd></div>
            <div><dt>Tipo de cuenta</dt><dd>{profile.accountTypeLabel}</dd></div>
            <div><dt>Número de cuenta o alias</dt><dd>{profile.accountNumber}</dd></div>
            <div><dt>Titular</dt><dd>{profile.holderName}</dd></div>
            <div><dt>Documento del titular</dt><dd>{profile.holderDocument}</dd></div>
            {profile.extra && <div className="wide"><dt>Datos adicionales</dt><dd>{profile.extra}</dd></div>}
          </dl>
        ) : (
          <form onSubmit={save} className="partner-grid">
            <label className="field"><span>Banco o billetera</span><input className="input" required maxLength={80} value={form.bank} onChange={set('bank')} placeholder="Ej.: Banco Familiar" /></label>
            <label className="field"><span>Tipo de cuenta</span>
              <select className="input" value={form.accountType} onChange={set('accountType')}>{ACCOUNT_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}</select></label>
            <label className="field"><span>Número de cuenta o alias</span><input className="input" required maxLength={60} value={form.accountNumber} onChange={set('accountNumber')} /></label>
            <label className="field"><span>Nombre y apellido del titular</span><input className="input" required maxLength={120} value={form.holderName} onChange={set('holderName')} /></label>
            <label className="field"><span>Documento del titular</span><input className="input" required maxLength={30} value={form.holderDocument} onChange={set('holderDocument')} /></label>
            <label className="field"><span>Datos adicionales para la transferencia (opcional)</span><input className="input" maxLength={300} value={form.extra} onChange={set('extra')} placeholder="Sucursal, moneda, teléfono de la billetera…" /></label>
            {error && <div className="campaign-alert error wide" role="alert">{error}</div>}
            <div className="aff-actions wide">
              <button className="btn" disabled={busy}>{busy ? 'Guardando…' : 'Guardar cuenta'}</button>
              {profile && <button type="button" className="btn secondary" onClick={() => { setEditing(false); setError(null); }}>Cancelar</button>}
              <small>Cambiar la cuenta no modifica las solicitudes ya hechas: cada retiro conserva los datos que confirmaste al pedirlo.</small>
            </div>
          </form>
        )}
      </Panel>

      {confirming && profile && <ConfirmPayout available={available} profile={profile} onClose={() => setConfirming(false)} onDone={() => { setConfirming(false); onRequested(); }} onStale={onChanged} />}
    </>
  );
}

function ConfirmPayout({ available, profile, onClose, onDone, onStale }: { available: number; profile: PayoutProfile; onClose: () => void; onDone: () => void; onStale: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [checked, setChecked] = useState(false);
  const submit = useCallback(async () => {
    setBusy(true); setError(null);
    try { await apiPost('/api/org/affiliate/payouts', { expectedAmount: available, confirm: true }); onDone(); }
    catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo pedir el retiro');
      if (err instanceof ApiError && err.code === 'AMOUNT_CHANGED') onStale();
      setBusy(false);
    }
  }, [available, onDone, onStale]);
  return (
    <Modal title="Confirmar solicitud de retiro" onClose={onClose}>
      <div style={{ display: 'grid', gap: 12 }}>
        <dl className="partner-data">
          <div><dt>Saldo disponible</dt><dd>{formatGs(available)}</dd></div>
          <div><dt>Importe solicitado</dt><dd><b>{formatGs(available)}</b></dd></div>
          <div className="wide"><dt>Cuenta de destino</dt><dd>{profile.bank} · {profile.accountTypeLabel} · {profile.accountNumber}<br />{profile.holderName} · Doc. {profile.holderDocument}{profile.extra && <><br />{profile.extra}</>}</dd></div>
        </dl>
        <p className="aff-sub" style={{ margin: 0 }}>Se retira todo el saldo disponible. El importe queda reservado hasta que se pague o se rechace, y la solicitud conserva estos datos bancarios aunque después los cambies.</p>
        <label className="aff-terms-check"><input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} /> Revisé el importe y la cuenta de destino, y son correctos.</label>
        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={busy || !checked} onClick={submit}>{busy ? 'Enviando…' : 'Confirmar retiro'}</button>
        </div>
      </div>
    </Modal>
  );
}

/** Material para compartir: QR del enlace y mensajes listos. Solo describe funciones que Niro ya tiene. */
export function SharePanel({ link, rate, onCopy }: { link: string; rate: number; onCopy: (text: string) => Promise<void> }) {
  const [copied, setCopied] = useState<number | null>(null);
  const messages = [
    `¡Hola! Te recomiendo Niro, la plataforma para atender y vender por WhatsApp con tu mismo número: chats de tu equipo, bot de respuestas, campañas y estados programados. Probalo 24 h gratis: ${link}`,
    `Si publicás en Facebook e Instagram, con Niro programás todo desde un calendario y el mismo contenido sale también en tu Estado y tus grupos de WhatsApp. Mirá: ${link}`,
    `¿Tu negocio responde por WhatsApp? Con Niro todo tu equipo atiende desde un solo número, con historial, etiquetas y respuestas automáticas. Empezá acá: ${link}`
  ];
  async function copy(i: number) { await onCopy(messages[i]); setCopied(i); setTimeout(() => setCopied(null), 1800); }
  return (
    <Panel title="Material para compartir">
      <div className="aff-share">
        <div className="aff-qr">
          <img src="/api/org/affiliate/qr.png" alt={`Código QR de tu enlace de socio: ${link}`} width={200} height={200} />
          <a className="btn secondary small" href="/api/org/affiliate/qr.png" download="niro-socio-qr.png"><Ui name="download" size={14} /> Descargar QR</a>
          <small>Imprimilo en tu local, tarjeta o flyer: al escanearlo entran con tu enlace.</small>
        </div>
        <div className="aff-messages">
          <p className="aff-sub" style={{ marginTop: 0 }}>Mensajes listos para enviar. Recordá: ganás el {rate} % solo por ventas efectivas (pagos confirmados) de quienes entren con tu enlace, y no se pueden prometer ingresos garantizados ni funciones que Niro no tiene.</p>
          {messages.map((text, i) => (
            <div key={i} className="aff-message">
              <p>{text}</p>
              <div className="aff-message-actions">
                <button className="btn secondary small" onClick={() => copy(i)}><Ui name={copied === i ? 'check' : 'copy'} size={14} /> {copied === i ? 'Copiado' : 'Copiar'}</button>
                <a className="btn secondary small" href={`https://wa.me/?text=${encodeURIComponent(text)}`} target="_blank" rel="noreferrer"><Ui name="chat" size={14} /> WhatsApp</a>
              </div>
            </div>
          ))}
        </div>
      </div>
    </Panel>
  );
}
