import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiGet, ApiError } from '../../lib/api';
import { formatGs } from '../BillingGate';
import { SERIES, TimeSeriesChart } from '../Charts';
import { LoadingRows, PageHeader, PageShell, Panel, Pill, StatCard } from '../PageKit';
import { Ui } from '../Ui';
import { PartnerBadge } from './PartnerBadge';
import { TermsText } from './PartnerOnboarding';
import { CashoutTab, EarningsTab, PayoutsTab, ReferralsTab, SharePanel } from './PartnerTabs';
import { fmtDay, fmtPlainDay, localToday, MEMBERSHIP_INACTIVE_NOTICE, MEMBERSHIP_LABEL, type Dashboard, type Policy, type Terms } from './types';

type Tab = 'referrals' | 'earnings' | 'payouts' | 'cashout' | 'material' | 'terms';
const TABS: { key: Tab; label: string }[] = [
  { key: 'referrals', label: 'Mis referidos' }, { key: 'earnings', label: 'Comisiones' }, { key: 'payouts', label: 'Retiros' },
  { key: 'cashout', label: 'Cobrar mis ganancias' }, { key: 'material', label: 'Material para compartir' }, { key: 'terms', label: 'Términos' }
];
const PRESETS: { key: string; label: string; days: number }[] = [
  { key: '7', label: '7 días', days: 7 }, { key: '30', label: '30 días', days: 30 }, { key: '90', label: '90 días', days: 90 }, { key: '365', label: '12 meses', days: 365 }
];
const MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
const compact = new Intl.NumberFormat('es-PY', { notation: 'compact', maximumFractionDigits: 1 });
/** Etiqueta del eje según cómo se agrupa el período: día (05/10), semana (sem. 05/10) o mes (oct 26). */
function bucketLabel(date: string, granularity: Dashboard['period']['granularity']) {
  const [y, m, d] = date.split('-');
  if (granularity === 'month') return `${MONTHS[Number(m) - 1]} ${y.slice(2)}`;
  return `${granularity === 'week' ? 'sem. ' : ''}${d}/${m}`;
}
const GRANULARITY_LABEL = { day: 'por día', week: 'por semana', month: 'por mes' } as const;

/** Panel del socio aprobado: indicadores del período, saldo, enlace y pestañas. Sigue abierto con la membresía vencida. */
export function PartnerDashboard() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [range, setRange] = useState({ from: localToday(-29), to: localToday() });
  const [preset, setPreset] = useState<string>('30');
  const [tab, setTab] = useState<Tab>('referrals');
  const [copied, setCopied] = useState(false);
  const [showTable, setShowTable] = useState(false);
  const [legal, setLegal] = useState<{ terms: Terms; policy: Policy } | null>(null);
  // Cambia cuando el socio pide un retiro o edita su cuenta: las pestañas vuelven a cargar.
  const [version, setVersion] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    try { setData(await apiGet<Dashboard>(`/api/org/affiliate/dashboard?from=${range.from}&to=${range.to}`)); setError(null); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo cargar el panel de socios'); }
    finally { setLoading(false); }
  }, [range.from, range.to]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (tab !== 'terms' || legal) return;
    apiGet<{ terms: Terms; policy: Policy }>('/api/org/affiliate/terms').then(setLegal).catch(() => {});
  }, [tab, legal]);

  function choosePreset(key: string, days: number) { setPreset(key); setRange({ from: localToday(-(days - 1)), to: localToday() }); }
  function setCustom(key: 'from' | 'to', value: string) {
    if (!value) return;
    setPreset('custom');
    setRange((cur) => { const next = { ...cur, [key]: value }; return next.from > next.to ? { from: next.to, to: next.from } : next; });
  }
  async function copyText(text: string) {
    try { await navigator.clipboard.writeText(text); } catch {
      const input = document.createElement('textarea'); input.value = text; document.body.appendChild(input); input.select(); document.execCommand('copy'); input.remove();
    }
  }
  const refreshAll = () => { setVersion((v) => v + 1); load(); };

  // Si el servidor no conoce su dominio público, el enlace llega como /r/CODIGO: se completa con el dominio actual.
  const link = data?.link ? (data.link.startsWith('/') ? `${window.location.origin}${data.link}` : data.link) : '';
  const b = data?.balance;
  const p = data?.period;
  const m = data?.membership;
  const periodText = p ? `del ${fmtPlainDay(p.from)} al ${fmtPlainDay(p.to)}` : '';
  const labels = data ? data.series.map((point) => bucketLabel(point.date, data.period.granularity)) : [];

  return (
    <PageShell>
      <PageHeader tone="emerald" icon={<Ui name="crown" size={22} />}
        title={data ? `¡Bienvenido, socio, ${data.partner.name}!` : '¡Bienvenido, socio!'}
        subtitle={data ? `Ganás el ${data.rate} % de cada pago confirmado de tus referidos` : 'Tus referidos, ganancias y retiros'} />

      {data && m && (
        <div className="partner-identity">
          <PartnerBadge label size={14} />
          <span className="partner-identity-item">
            Membresía: <Pill tone={m.active ? 'success' : 'danger'} dot>{MEMBERSHIP_LABEL[m.state]}</Pill>
          </span>
          <span className="partner-identity-item">
            {m.state === 'exempt' ? 'Sin fecha de vencimiento' : m.endsAt ? <>Vence el <b>{fmtDay(m.endsAt)}</b>{m.daysLeft !== null && ` (${m.daysLeft === 0 ? 'hoy' : `en ${m.daysLeft} día${m.daysLeft === 1 ? '' : 's'}`})`}</> : 'Sin plan pago vigente'}
          </span>
          <span className="partner-identity-item">Código: <b>{data.code}</b></span>
        </div>
      )}
      {error && <div className="campaign-alert error">{error}</div>}

      {m && !m.active && (
        <div className="partner-inactive" role="alert">
          <Ui name="alert" size={20} />
          <div><b>{MEMBERSHIP_INACTIVE_NOTICE}</b> Tus ganancias anteriores, tus referidos y tus movimientos siguen acá para consultar.</div>
          <Link to="/billing" className="btn small">Reactivar mi membresía</Link>
        </div>
      )}

      <div className="partner-filters" role="group" aria-label="Período de los indicadores">
        <span className="partner-filters-label"><Ui name="calendar" size={15} /> Período</span>
        {PRESETS.map((item) => <button key={item.key} className={`btn small ${preset === item.key ? '' : 'secondary'}`} aria-pressed={preset === item.key} onClick={() => choosePreset(item.key, item.days)}>{item.label}</button>)}
        <label className="partner-filters-date">Desde <input className="input" type="date" value={range.from} max={range.to} onChange={(e) => setCustom('from', e.target.value)} /></label>
        <label className="partner-filters-date">Hasta <input className="input" type="date" value={range.to} max={localToday()} onChange={(e) => setCustom('to', e.target.value)} /></label>
      </div>

      <div className={loading && data ? 'partner-refreshing' : undefined}>
        <h2 className="partner-group-title">En el período elegido <small>{periodText}</small></h2>
        <div className="partner-stats">
          <StatCard label="Ganancias del período" value={p ? formatGs(p.earned) : '—'} tone="success"
            hint={p ? `${p.sales} pago${p.sales === 1 ? '' : 's'} comisionado${p.sales === 1 ? '' : 's'} · neto de devoluciones y ajustes` : ''} />
          <StatCard label="Comisiones perdidas por membresía inactiva" value={p ? formatGs(p.lost) : '—'} tone="danger"
            hint={p && b ? `${p.lostCount} pago${p.lostCount === 1 ? '' : 's'} en el período · ${formatGs(b.lost)} en total` : ''} />
          <StatCard label="Pagado al socio en el período" value={p ? formatGs(p.paidOut) : '—'} tone="violet" hint="Retiros con transferencia registrada en esas fechas" />
          <StatCard label="Nuevos referidos en el período" value={p ? p.newReferrals : '—'} tone="primary" hint="Se registraron con tu enlace o código en esas fechas" />
        </div>

        <h2 className="partner-group-title">Al día de hoy <small>no cambia con el período</small></h2>
        <div className="partner-stats">
          <StatCard label="Saldo disponible para retirar" value={b ? formatGs(Math.max(0, b.available)) : '—'} tone="success"
            hint={data && b ? `Mínimo de retiro ${formatGs(data.minPayoutGs)}${b.available < 0 ? ` · descuento pendiente ${formatGs(-b.available)}` : ''}${b.pending > 0 ? ` · ${formatGs(b.pending)} en garantía` : ''}` : ''} />
          <StatCard label="Reservado en solicitudes de retiro" value={b ? formatGs(b.requested) : '—'} tone="primary" hint="Pedido y todavía no pagado" />
          <StatCard label="Total pagado al socio" value={b ? formatGs(b.paid) : '—'} tone="violet" hint="Todo lo que ya te transferimos" />
          <StatCard label="Referidos" value={data ? data.counts.total : '—'} tone="primary"
            hint={data ? `${data.counts.active} activos · ${data.counts.inactive} inactivos · ${data.counts.expiring30} vencen en 30 días` : ''} />
        </div>

        <div className="partner-charts">
          <Panel title={`Ganancias ${p ? GRANULARITY_LABEL[p.granularity] : ''}`}>
            {!data ? <LoadingRows rows={3} /> : (
              <TimeSeriesChart bars formatValue={formatGs} formatAxis={(v) => compact.format(v)} series={[
                { name: 'Comisiones ganadas', color: SERIES[0], points: data.series.map((point, i) => ({ label: labels[i], value: Math.max(0, point.earned) })) },
                { name: 'Perdidas por membresía inactiva', color: SERIES[1], points: data.series.map((point, i) => ({ label: labels[i], value: point.lost })) }
              ]} />
            )}
          </Panel>
          <Panel title={`Nuevos referidos ${p ? GRANULARITY_LABEL[p.granularity] : ''}`}>
            {!data ? <LoadingRows rows={3} /> : (
              <TimeSeriesChart bars series={[{ name: 'Nuevos referidos', color: SERIES[2], points: data.series.map((point, i) => ({ label: labels[i], value: point.referrals })) }]} />
            )}
          </Panel>
        </div>
        {data && (
          <div className="partner-table-toggle">
            <button className="btn secondary small" aria-expanded={showTable} onClick={() => setShowTable((v) => !v)}><Ui name="clipboard" size={14} /> {showTable ? 'Ocultar los datos de las gráficas' : 'Ver los datos de las gráficas en tabla'}</button>
            {showTable && (
              <div className="page-table-wrap"><table>
                <thead><tr><th>{p?.granularity === 'day' ? 'Día' : p?.granularity === 'week' ? 'Semana del' : 'Mes'}</th><th className="num">Comisiones ganadas</th><th className="num">Perdidas</th><th className="num">Nuevos referidos</th></tr></thead>
                <tbody>{data.series.map((point, i) => <tr key={point.date}><td>{labels[i]}</td><td className="num">{formatGs(point.earned)}</td><td className="num">{formatGs(point.lost)}</td><td className="num">{point.referrals}</td></tr>)}</tbody>
              </table></div>
            )}
          </div>
        )}
      </div>

      <Panel title="Tu enlace personal">
        {!data ? <LoadingRows rows={2} /> : (
          <div className="partner-link">
            <img className="partner-link-qr" src="/api/org/affiliate/qr.png" alt={`Código QR de tu enlace: ${link}`} width={132} height={132} />
            <div className="aff-link">
              <div className="aff-link-box">
                <input className="input" readOnly value={link} onFocus={(e) => e.currentTarget.select()} aria-label="Tu enlace personal de socio" />
                <button className="btn" onClick={async () => { await copyText(link); setCopied(true); setTimeout(() => setCopied(false), 2000); }}><Ui name={copied ? 'check' : 'copy'} size={16} /> {copied ? 'Enlace copiado' : 'Copiar enlace'}</button>
                <a className="btn secondary" href="/api/org/affiliate/qr.png" download="niro-socio-qr.png"><Ui name="download" size={16} /> Descargar QR</a>
              </div>
              <small>Quien entre con este enlace (o escanee el QR) y se registre queda como referido tuyo. Tu código: <b>{data.code}</b></small>
            </div>
          </div>
        )}
      </Panel>

      <div className="aff-tabs" role="tablist">
        {TABS.map((t) => <button key={t.key} role="tab" aria-selected={tab === t.key} className={`btn small ${tab === t.key ? '' : 'secondary'}`} onClick={() => setTab(t.key)}>{t.label}</button>)}
      </div>

      {tab === 'referrals' && <ReferralsTab counts={data?.counts || null} />}
      {tab === 'earnings' && <EarningsTab version={version} />}
      {tab === 'payouts' && <PayoutsTab version={version} />}
      {tab === 'cashout' && data && <CashoutTab data={data} onChanged={refreshAll} onRequested={() => { refreshAll(); setTab('payouts'); }} />}
      {tab === 'material' && data && <SharePanel link={link} rate={data.rate} onCopy={copyText} />}
      {tab === 'terms' && (
        <Panel title="Términos y condiciones del programa">
          {!legal ? <LoadingRows rows={3} /> : (
            <>
              <TermsText terms={legal.terms} />
              <h4 className="partner-subtitle">Condiciones comerciales vigentes</h4>
              <ul className="aff-terms">{legal.policy.rules.map((rule) => <li key={rule}><Ui name="check" size={15} /> {rule}</li>)}</ul>
            </>
          )}
        </Panel>
      )}
    </PageShell>
  );
}
