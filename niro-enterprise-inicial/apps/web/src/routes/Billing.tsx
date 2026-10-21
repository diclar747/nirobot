import { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { apiGet, apiPost, ApiError } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { formatGs, formatLeft, type BillingStatus, type PlanInfo } from '../components/BillingGate';
import { Logo } from '../components/Logo';
import { EmptyState, LoadingRows, PageHeader, PageShell, Panel, Pill, StatCard, StatGrid, type Tone } from '../components/PageKit';
import '../styles/billing.css';
import '../styles/affiliates.css';
import { Ui } from '../components/Ui';

const BENEFITS = [
  'Conversaciones ilimitadas con tu WhatsApp conectado',
  'CRM, etiquetas, agentes y transferencias',
  'Campañas masivas, programadas y a grupos',
  'Bot de flujos + asistentes con IA',
  'Llamadas, pedidos y reportes completos'
];

const STATUS_LABEL: Record<string, string> = { paid: 'Pagado', pending: 'Pendiente', failed: 'Fallido', expired: 'Vencido' };
const STATUS_TONE: Record<string, Tone> = { paid: 'success', pending: 'warning', failed: 'danger', expired: 'neutral' };

/** Pagar, comprobar el pago y elegir plan: lo comparten el muro de "plan vencido" y la página Mi plan. */
function useBillingFlow(initial: BillingStatus | null, onRefresh?: () => void) {
  const [params] = useSearchParams();
  const [status, setStatus] = useState<BillingStatus | null>(initial);
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [plans, setPlans] = useState<PlanInfo[]>([]);
  const [planId, setPlanId] = useState<string>('');

  useEffect(() => { setStatus(initial); }, [initial]);
  useEffect(() => {
    apiGet<{ plans: PlanInfo[] }>('/api/org/billing/plans').then((res) => setPlans(res.plans)).catch(() => {});
  }, []);
  useEffect(() => {
    if (planId || plans.length === 0) return;
    const current = status?.seats?.planId;
    setPlanId((current && plans.find((p) => p.id === current)?.id) || plans.find((p) => p.popular)?.id || plans[0].id);
  }, [plans, status, planId]);
  useEffect(() => { if (!initial) apiGet<BillingStatus>('/api/org/billing/status').then(setStatus).catch(() => {}); }, [initial]);

  const verify = useCallback(async (silent = false) => {
    if (!silent) setChecking(true);
    try {
      const res = await apiPost<{ activated: number }>('/api/org/billing/verify');
      const fresh = await apiGet<BillingStatus>('/api/org/billing/status');
      setStatus(fresh);
      if (res.activated > 0) { setInfo('¡Pago recibido! Tu plan está activo.'); onRefresh?.(); }
      else if (!silent) setInfo('Todavía no vemos el pago. Si ya pagaste, esperá unos segundos y volvé a comprobar.');
    } catch (err) {
      if (!silent) setError(err instanceof ApiError ? err.message : 'No se pudo comprobar el pago');
    } finally { setChecking(false); }
  }, [onRefresh]);

  // Al volver de la pasarela (?paid=1) comprobamos solos, con reintentos, porque el webhook puede tardar unos segundos.
  useEffect(() => {
    if (params.get('paid') !== '1') return;
    let tries = 0;
    verify(true);
    const timer = setInterval(() => { tries += 1; if (tries > 8) clearInterval(timer); else verify(true); }, 5000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function pay() {
    setBusy(true); setError(null);
    try {
      const res = await apiPost<{ payment: { paymentUrl: string } }>('/api/org/billing/checkout', { planId });
      window.location.href = res.payment.paymentUrl;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo iniciar el pago');
      setBusy(false);
    }
  }

  const access = status?.access;
  const chosen = plans.find((p) => p.id === planId);
  const price = chosen?.priceGs ?? access?.priceGs ?? 49000;
  const isCurrentPlan = status?.seats?.planId === planId;
  const payLabel = `${access?.state === 'active' ? (isCurrentPlan ? 'Renovar' : 'Cambiar a') : 'Activar'} plan ${chosen?.name || ''} · ${formatGs(price)}`;
  return { status, busy, checking, error, info, plans, planId, setPlanId, access, chosen, price, payLabel, verify, pay };
}

/** Muro que se muestra cuando la prueba o el plan vencieron (ocupa toda la pantalla, sin menú). */
export function BillingPage({ status: initial, onRefresh, expired }: { status: BillingStatus | null; onRefresh?: () => void; expired?: boolean }) {
  const { user, logout } = useAuth();
  const flow = useBillingFlow(initial, onRefresh);
  const { status, access, plans, planId, price } = flow;
  const canPay = user ? ['OWNER', 'ADMIN'].includes(user.role) : false;
  return (
    <div className={`billing-page ${expired ? 'wall' : ''}`}>
      <div className="billing-card">
        <div className="billing-brand"><Logo size={40} /><span>NIRO</span></div>
        {expired ? (
          <>
            <span className="billing-tag expired">Plan demo vencido</span>
            <h1>Tu prueba gratuita terminó</h1>
            <p className="billing-lead">Activá tu plan para seguir disfrutando de todos los beneficios de Niro. Tus chats, contactos y configuraciones siguen guardados.</p>
          </>
        ) : access?.state === 'active' ? (
          <>
            <span className="billing-tag active">Plan activo</span>
            <h1>Tu plan está al día</h1>
            <p className="billing-lead">Vence en <b>{formatLeft(access.msLeft)}</b>{access.endsAt ? ` (${new Date(access.endsAt).toLocaleDateString('es-PY', { dateStyle: 'long' })})` : ''}. Podés renovar cuando quieras: se suma al tiempo restante.</p>
          </>
        ) : access?.state === 'exempt' ? (
          <>
            <span className="billing-tag active">Cuenta sin cargo</span>
            <h1>Tu cuenta tiene acceso completo</h1>
          </>
        ) : (
          <>
            <span className="billing-tag trial">Prueba gratuita</span>
            <h1>Te quedan {access ? formatLeft(access.msLeft) : '…'} de prueba</h1>
            <p className="billing-lead">Probá todo el sistema sin límites. Si activás el plan ahora, se suman 30 días desde el pago.</p>
          </>
        )}

        {plans.length > 0 ? (
          <div className="billing-plans" role="radiogroup" aria-label="Elegí tu plan">
            {plans.map((plan) => {
              const selected = plan.id === planId;
              const isCurrent = status?.seats?.planId === plan.id && access?.state === 'active';
              return (
                <button type="button" role="radio" aria-checked={selected} key={plan.id} className={`billing-plan ${selected ? 'selected' : ''}`} onClick={() => flow.setPlanId(plan.id)}>
                  {plan.popular && <em className="billing-plan-flag">Más elegido</em>}
                  {isCurrent && <em className="billing-plan-flag current">Tu plan</em>}
                  <b>{plan.name}</b>
                  <strong>{formatGs(plan.priceGs)}<small>/mes</small></strong>
                  <span className="billing-plan-agents"><Ui name="users" size={15} /> {plan.maxAgents === 0 ? 'Solo el propietario' : `${plan.maxAgents} agente${plan.maxAgents === 1 ? '' : 's'} + propietario`}</span>
                  {plan.description && <span className="billing-plan-desc">{plan.description}</span>}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="billing-price"><strong>{formatGs(price)}</strong><span>por mes · pago con tarjeta o QR</span></div>
        )}
        <ul className="billing-benefits">{BENEFITS.map((item) => <li key={item}><Ui name="check" size={15} /> {item}</li>)}</ul>
        {status?.seats && <p className="billing-seats">Tu equipo: <b>{status.seats.agentsUsed}</b> de <b>{status.seats.maxAgents}</b> agentes en uso{status.seats.planName ? ` (${status.seats.planName})` : ''}.</p>}

        {flow.error && <div className="billing-alert error">{flow.error}</div>}
        {flow.info && <div className="billing-alert ok">{flow.info}</div>}
        {status && !status.online && <div className="billing-alert error">El cobro en línea no está disponible por el momento. Contactá a soporte.</div>}

        {canPay ? (
          <div className="billing-actions">
            <button type="button" className="billing-pay" onClick={flow.pay} disabled={flow.busy || !planId || (status ? !status.online : false)}>{flow.busy ? 'Abriendo pasarela…' : flow.payLabel}</button>
            <button type="button" className="billing-secondary" onClick={() => flow.verify()} disabled={flow.checking}>{flow.checking ? 'Comprobando…' : 'Ya pagué, comprobar'}</button>
          </div>
        ) : (
          <div className="billing-alert error">Solo el administrador de la cuenta puede activar el plan. Pedile que lo haga.</div>
        )}
        <p className="billing-secure"><Ui name="lock" size={14} /> Pago procesado por Winsap · Bancard. No guardamos datos de tu tarjeta.</p>

        {status && status.payments.length > 0 && (
          <div className="billing-history">
            <h3>Historial de pagos</h3>
            {status.payments.map((p) => (
              <div key={p.id} className="billing-history-row">
                <span>{new Date(p.createdAt).toLocaleString('es-PY', { dateStyle: 'medium', timeStyle: 'short' })}</span>
                <span>{p.planName ? `${p.planName} · ` : ''}{formatGs(p.amount)}</span>
                <span className={`billing-pill ${p.status}`}>{STATUS_LABEL[p.status] || p.status}</span>
                {p.status === 'pending' && p.paymentUrl && <a href={p.paymentUrl}>Continuar pago</a>}
              </div>
            ))}
          </div>
        )}

        {expired && <button type="button" className="billing-logout" onClick={() => logout()}>Cerrar sesión</button>}
      </div>
    </div>
  );
}

interface AffiliateStatus { state: 'none' | 'submitted' | 'needs_changes' | 'rejected' | 'approved' | 'suspended'; enabled: boolean; submittedAt: string | null; policy: { rate: number } }

/** Tarjeta del programa de socios dentro de Mi plan: lleva al menú «Socios», donde está la solicitud o el panel. */
function AffiliateCard({ planActive }: { planActive: boolean }) {
  const [state, setState] = useState<AffiliateStatus | null>(null);
  const load = useCallback(() => { apiGet<AffiliateStatus>('/api/org/affiliate/status').then(setState).catch(() => {}); }, []);
  useEffect(() => { load(); }, [load, planActive]);
  // Viene de «Quiero ser socio» en la página pública: se muestra esta tarjeta.
  useEffect(() => {
    if (!state || window.location.hash !== '#socios') return;
    document.getElementById('socios')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [state]);
  if (!state) return null;

  const rate = state.policy.rate;
  const sent = state.submittedAt ? new Date(state.submittedAt).toLocaleDateString('es-PY', { dateStyle: 'long' }) : '';
  const card = {
    approved: { icon: 'crown' as const, title: 'Sos socio verificado de Niro', text: `Ganás el ${rate} % de cada pago confirmado de tus referidos${planActive ? '' : ', pero tu membresía está inactiva: los pagos que se confirmen ahora no te generan comisión'}. Mirá tu enlace, tus ganancias y pedí tus retiros.`, action: 'Abrir panel de socio' },
    submitted: { icon: 'clock' as const, title: 'Tu solicitud de socio está en revisión', text: `La enviaste el ${sent}. Te avisamos cuando la administración responda.`, action: 'Ver mi solicitud' },
    needs_changes: { icon: 'edit' as const, title: 'Tu solicitud de socio requiere correcciones', text: 'La administración dejó observaciones. Corregila y volvé a enviarla.', action: 'Corregir mi solicitud' },
    rejected: { icon: 'x' as const, title: 'Tu solicitud de socio fue rechazada', text: 'Mirá el motivo; cuando corresponda podés volver a solicitar.', action: 'Ver el motivo' },
    suspended: { icon: 'pause' as const, title: 'Tu participación como socio está suspendida', text: 'La administración suspendió el programa para tu cuenta.', action: 'Ver detalle' },
    none: { icon: 'crown' as const, title: 'Programa de socios', text: `Recomendá Niro y ganá el ${rate} % de cada pago confirmado de tus referidos. Completá la solicitud con tus datos y tu documento; la administración la revisa.`, action: 'Solicitar ser socio' }
  }[state.state];
  return (
    <div className="aff-card" id="socios">
      <div><h3><Ui name={card.icon} size={17} /> {card.title}</h3><p>{card.text}</p></div>
      <div className="aff-card-actions"><Link to="/socios" className={`btn${state.state === 'none' ? ' secondary' : ''}`}>{card.action}</Link></div>
    </div>
  );
}

/** Página Mi plan (dentro del sistema): estado de la cuenta, planes, pago, historial y programa de socios. */
export function Billing() {
  const flow = useBillingFlow(null);
  const { status, access, plans, planId, chosen } = flow;
  const planActive = access?.state === 'active';
  const seats = status?.seats;
  const paidPayments = (status?.payments || []).filter((p) => p.status === 'paid');
  const last = paidPayments[0];

  const heading = access?.state === 'active' ? { tag: 'Plan activo', tone: 'success' as Tone }
    : access?.state === 'exempt' ? { tag: 'Cuenta sin cargo', tone: 'violet' as Tone }
    : access?.state === 'expired' ? { tag: 'Plan vencido', tone: 'danger' as Tone }
    : { tag: 'Prueba gratuita', tone: 'primary' as Tone };

  return (
    <PageShell>
      <PageHeader tone="emerald" icon={<Ui name="crown" size={22} />} title="Mi plan"
        subtitle={access ? (access.state === 'active' ? 'Tu suscripción está al día' : access.state === 'trial' ? 'Estás en la prueba gratuita' : access.state === 'exempt' ? 'Tu cuenta tiene acceso completo' : 'Activá tu plan para seguir usando Niro') : 'Cargando…'}
        actions={access && <Pill tone={heading.tone} dot>{heading.tag}</Pill>} />

      <StatGrid>
        <StatCard label="Estado" value={access ? heading.tag : '—'} hint={access?.state === 'active' ? 'Pago acreditado' : access?.state === 'trial' ? 'Sin cargo por ahora' : ''} tone={heading.tone} icon={<Ui name="shield" size={18} />} />
        <StatCard label={access?.state === 'trial' ? 'Termina en' : 'Vence en'} value={access && access.endsAt ? formatLeft(access.msLeft) : '—'} hint={access?.endsAt ? new Date(access.endsAt).toLocaleDateString('es-PY', { dateStyle: 'long' }) : 'Renovar suma tiempo'} tone="primary" icon={<Ui name="clock" size={18} />} />
        <StatCard label="Tu equipo" value={seats ? `${seats.agentsUsed} / ${seats.maxAgents}` : '—'} hint={seats?.planName ? `Plan ${seats.planName} · agentes + propietario` : 'agentes en uso'} tone="violet" icon={<Ui name="users" size={18} />} />
        <StatCard label="Último pago" value={last ? formatGs(last.amount) : '—'} hint={last?.paidAt ? new Date(last.paidAt).toLocaleDateString('es-PY', { dateStyle: 'medium' }) : 'Todavía sin pagos'} tone="success" icon={<Ui name="package" size={18} />} />
      </StatGrid>

      {flow.error && <div className="billing-alert error" style={{ margin: 0 }}>{flow.error}</div>}
      {flow.info && <div className="billing-alert ok" style={{ margin: 0 }}>{flow.info}</div>}
      {status && !status.online && <div className="billing-alert error" style={{ margin: 0 }}>El cobro en línea no está disponible por el momento. Contactá a soporte.</div>}

      <Panel title={planActive ? 'Renovar o cambiar de plan' : 'Elegí tu plan'}>
        {plans.length === 0 ? <LoadingRows rows={2} /> : (
          <div className="billing-plans billing-plans-wide" role="radiogroup" aria-label="Elegí tu plan">
            {plans.map((plan) => {
              const selected = plan.id === planId;
              const isCurrent = seats?.planId === plan.id && planActive;
              return (
                <button type="button" role="radio" aria-checked={selected} key={plan.id} className={`billing-plan ${selected ? 'selected' : ''}`} onClick={() => flow.setPlanId(plan.id)}>
                  {plan.popular && <em className="billing-plan-flag">Más elegido</em>}
                  {isCurrent && <em className="billing-plan-flag current">Tu plan</em>}
                  <b>{plan.name}</b>
                  <strong>{formatGs(plan.priceGs)}<small>/mes</small></strong>
                  <span className="billing-plan-agents"><Ui name="users" size={15} /> {plan.maxAgents === 0 ? 'Solo el propietario' : `${plan.maxAgents} agente${plan.maxAgents === 1 ? '' : 's'} + propietario`}</span>
                  {plan.description && <span className="billing-plan-desc">{plan.description}</span>}
                  {selected && <span className="billing-plan-check"><Ui name="check" size={14} /> Elegido</span>}
                </button>
              );
            })}
          </div>
        )}
        <div className="billing-pay-row">
          <div className="billing-pay-summary">
            <span>Total a pagar hoy</span>
            <strong>{formatGs(flow.price)}</strong>
            <small>{chosen ? `Plan ${chosen.name} · 30 días${planActive ? ', se suman al tiempo que te queda' : ''}` : 'Elegí un plan'}</small>
          </div>
          <div className="billing-actions billing-actions-row">
            <button type="button" className="billing-pay" onClick={flow.pay} disabled={flow.busy || !planId || (status ? !status.online : false)}>{flow.busy ? 'Abriendo pasarela…' : flow.payLabel}</button>
            <button type="button" className="billing-secondary" onClick={() => flow.verify()} disabled={flow.checking}>{flow.checking ? 'Comprobando…' : 'Ya pagué, comprobar'}</button>
          </div>
        </div>
        <p className="billing-secure" style={{ textAlign: 'left' }}><Ui name="lock" size={14} /> Pago procesado por Winsap · Bancard (tarjeta o QR). No guardamos datos de tu tarjeta.</p>
      </Panel>

      <Panel title="Qué incluye tu plan">
        <ul className="billing-benefits billing-benefits-grid">{BENEFITS.map((item) => <li key={item}><Ui name="check" size={15} /> {item}</li>)}</ul>
      </Panel>

      <AffiliateCard planActive={planActive || access?.state === 'exempt'} />

      <Panel flush title="Historial de pagos">
        {!status ? <LoadingRows /> : status.payments.length === 0 ? <EmptyState icon={<Ui name="package" size={26} />} title="Todavía no hay pagos" text="Cuando actives tu plan, cada pago queda registrado acá." /> : (
          <div className="page-table-wrap"><table>
            <thead><tr><th>Fecha</th><th>Plan</th><th className="num">Monto</th><th>Método</th><th>Estado</th><th></th></tr></thead>
            <tbody>{status.payments.map((p) => (
              <tr key={p.id}>
                <td>{new Date(p.paidAt || p.createdAt).toLocaleString('es-PY', { dateStyle: 'medium', timeStyle: 'short' })}</td>
                <td>{p.planName || '—'}</td><td className="num">{formatGs(p.amount)}</td><td>{p.paymentMethod || '—'}</td>
                <td><Pill tone={STATUS_TONE[p.status] || 'neutral'} dot>{STATUS_LABEL[p.status] || p.status}</Pill></td>
                <td className="actions">{p.status === 'pending' && p.paymentUrl && <a className="btn secondary small" href={p.paymentUrl}>Continuar pago</a>}</td>
              </tr>))}</tbody></table></div>
        )}
      </Panel>
    </PageShell>
  );
}
