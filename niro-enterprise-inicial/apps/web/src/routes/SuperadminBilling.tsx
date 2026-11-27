import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { apiGet, apiPost, apiPatch, apiDelete, ApiError } from '../lib/api';
import { formatPhone, isInternalEmail } from '../lib/format';
import { Modal } from '../components/Modal';
import { DeleteClientModal } from '../components/DeleteClientModal';
import { EmptyState, LoadingRows, PageHeader, PageShell, Panel, Pill, StatCard, StatGrid, type Tone } from '../components/PageKit';
import { formatGs } from '../components/BillingGate';
import { Ui } from '../components/Ui';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import type { CurrentUser } from '../types';
import '../styles/affiliates.css';

interface Customer {
  id: string; name: string; active: boolean; createdAt: string; phone: string | null;
  owner: { name: string; email: string } | null; users: number; contacts: number;
  state: 'trial' | 'active' | 'expired' | 'exempt'; hasPending: boolean; plan: { id: string; name: string; maxAgents: number } | null;
  trialEndsAt: string; paidUntil: string | null; lastPayment: { amount: number; paidAt: string } | null;
  services: { whatsapp: boolean; facebook: boolean };
  affiliate?: { enabled: boolean; requested: boolean; code: string | null };
  referredBy?: string | null;
  referredById?: string | null;
}

// Servicios que el superadmin habilita por cliente. Todos entran con el QR de WhatsApp.
type ServiceMode = 'whatsapp' | 'facebook' | 'both';
const SERVICE_OPTIONS: { mode: ServiceMode; label: string; hint: string }[] = [
  { mode: 'whatsapp', label: 'Solo WhatsApp', hint: 'Chats, bot, campañas, estados, llamadas, SMS y API.' },
  { mode: 'facebook', label: 'Solo Facebook / Instagram', hint: 'Entra con su QR y ve únicamente el módulo de Facebook e Instagram.' },
  { mode: 'both', label: 'WhatsApp + Facebook', hint: 'Todos los módulos.' }
];
const modeOf = (s: Customer['services']): ServiceMode => (s.whatsapp && s.facebook ? 'both' : s.facebook ? 'facebook' : 'whatsapp');

function ServicePills({ services }: { services: Customer['services'] }) {
  return <span className="sa-services-cell">
    {services.whatsapp && <Pill tone="success">WhatsApp</Pill>}
    {services.facebook && <Pill tone="primary">Facebook</Pill>}
  </span>;
}
interface Overview { summary: { total: number; active: number; trial: number; expired: number; exempt: number; pending: number; revenueTotal: number; revenueMonth: number; payments: number; priceGs: number }; customers: Customer[] }
interface Notice { id: string; audience: string; organizationName: string | null; title: string; body: string; level: string; createdAt: string; reads: number }
interface Detail { users: { id: string; name: string; email: string; role: string; active: boolean }[]; payments: { id: string; amount: number; status: string; paymentMethod: string | null; paidAt: string | null; createdAt: string }[] }

const STATE_LABEL: Record<string, { label: string; tone: Tone }> = {
  active: { label: 'Pagado', tone: 'success' }, trial: { label: 'En prueba', tone: 'primary' },
  expired: { label: 'Vencido', tone: 'danger' }, exempt: { label: 'Sin cargo', tone: 'violet' }
};
const AUDIENCE_LABEL: Record<string, string> = { all: 'Todos los clientes', trial: 'En prueba', active: 'Con plan pagado', expired: 'Vencidos', org: 'Un cliente' };
const fmtDate = (v: string | null) => (v ? new Date(v).toLocaleString('es-PY', { dateStyle: 'medium', timeStyle: 'short' }) : '—');
const fmtDay = (v: string | null) => (v ? new Date(v).toLocaleDateString('es-PY', { day: 'numeric', month: 'short', year: 'numeric' }) : '—');
const PAYMENT_LABEL: Record<string, string> = { paid: 'Pagado', approved: 'Pagado', pending: 'Pendiente', rejected: 'Rechazado', failed: 'Fallido', cancelled: 'Cancelado', expired: 'Vencido', refunded: 'Devuelto' };
const PAYMENT_TONE: Record<string, Tone> = { paid: 'success', approved: 'success', pending: 'warning', rejected: 'danger', failed: 'danger', cancelled: 'neutral', expired: 'neutral', refunded: 'neutral' };
const ROLE_LABEL: Record<string, string> = { OWNER: 'Propietario', ADMIN: 'Administrador', SUPERVISOR: 'Supervisor', AGENT: 'Agente' };

// Quien entra con el QR de WhatsApp queda con datos técnicos que no le dicen nada a nadie: un correo interno
// (admin.<número>.<código>@niro.local) y, si no cargó el nombre de su empresa, el nombre automático «Niro <número>».
// Acá se muestran como lo que son: un cliente con su número.
const INTERNAL_EMAIL = /^admin\.(\d{6,})\.[^@]*@niro\.local$/i;
function clientIdentity(c: Pick<Customer, 'name' | 'phone' | 'owner'>) {
  const auto = /^niro\s+(\d{8,})$/i.exec(c.name.trim());
  const internal = INTERNAL_EMAIL.exec(c.owner?.email || '');
  const number = c.phone || (auto ? auto[1] : internal ? internal[1] : null);
  const phone = number ? formatPhone(number) : null;
  const email = c.owner?.email && !isInternalEmail(c.owner.email) ? c.owner.email : null;
  return {
    /** Lo que identifica al cliente: el nombre de su empresa o, si nunca lo cargó, su número. */
    title: auto ? phone || c.name : c.name,
    unnamed: Boolean(auto),
    phone, email, connected: Boolean(c.phone),
    initials: auto ? '' : c.name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join('')
  };
}
// Usuario de un cliente, sin el correo interno ni el número pegado al nombre.
function userIdentity(u: { name: string; email: string }) {
  const internal = INTERNAL_EMAIL.exec(u.email || '');
  return { name: u.name.replace(/\s+\d{6,}\s*$/, '').trim() || u.name, contact: internal ? `${formatPhone(internal[1])} · entra con WhatsApp` : isInternalEmail(u.email) ? 'Entra con WhatsApp' : u.email };
}
// Vencimiento en palabras: «en 14 días», «vence hoy», «hace 3 días».
function dueHint(value: string | null) {
  if (!value) return '';
  const days = Math.round((new Date(value).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86400000);
  if (days === 0) return 'vence hoy';
  if (days === 1) return 'vence mañana';
  if (days === -1) return 'venció ayer';
  return days > 0 ? `en ${days} días` : `hace ${-days} días`;
}

function ClientCell({ customer }: { customer: Customer }) {
  const who = clientIdentity(customer);
  return (
    <div className="sa-client">
      <span className={`page-person-avatar ${who.unnamed ? 'sa-client-avatar-plain' : ''}`}>{who.initials || <Ui name="smartphone" size={16} />}</span>
      <div className="sa-client-text">
        <div className="sa-client-name">
          <span title={who.title}>{who.title}</span>
          {customer.affiliate?.enabled && <Pill tone="violet">Socio</Pill>}
          {customer.affiliate?.requested && !customer.affiliate.enabled && <Pill tone="warning">Pidió ser socio</Pill>}
        </div>
        <div className="sa-client-detail">
          {who.unnamed ? 'Sin nombre de empresa' : who.phone || who.email || 'Sin teléfono'}
          {!who.unnamed && who.phone && who.email ? ` · ${who.email}` : ''}
          {who.phone && !who.connected ? ' · WhatsApp sin conectar' : ''}
        </div>
        {customer.referredBy && <div className="sa-client-detail">Referido por {customer.referredBy}</div>}
      </div>
    </div>
  );
}

export function SuperadminBilling() {
  const navigate = useNavigate();
  const { setUser } = useAuth();
  const [data, setData] = useState<Overview | null>(null);
  const [notices, setNotices] = useState<Notice[]>([]);
  const [filter, setFilter] = useState<'all' | 'active' | 'trial' | 'expired' | 'pending'>('all');
  const [query, setQuery] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [entering, setEntering] = useState<string | null>(null);
  const [detail, setDetail] = useState<{ customer: Customer; data: Detail } | null>(null);
  const [savingServices, setSavingServices] = useState(false);
  // Selección de servicios ANTES de guardar (se confirma con el botón "Guardar cambios").
  const [pendingServiceMode, setPendingServiceMode] = useState<ServiceMode | null>(null);
  const [servicesMsg, setServicesMsg] = useState<string | null>(null);
  const [savingAffiliate, setSavingAffiliate] = useState(false);
  const [plans, setPlans] = useState<{ id: string; name: string; maxAgents: number }[]>([]);
  const [grantPlan, setGrantPlan] = useState('');
  const [showNotice, setShowNotice] = useState<Customer | 'broadcast' | null>(null);
  const [deleting, setDeleting] = useState<Customer | null>(null);

  const load = useCallback(async () => {
    try {
      const [overview, list] = await Promise.all([apiGet<Overview>('/api/superadmin/billing/overview'), apiGet<{ notices: Notice[] }>('/api/superadmin/notices')]);
      setData(overview); setNotices(list.notices);
    } catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo cargar la facturación'); }
  }, []);
  useEffect(() => { load(); apiGet<{ plans: { id: string; name: string; maxAgents: number }[] }>('/api/superadmin/plans').then((r) => setPlans(r.plans)).catch(() => {}); }, [load]);

  const rows = useMemo(() => (data?.customers || []).filter((c) => {
    if (filter === 'pending' ? !(c.hasPending && c.state !== 'active') : filter !== 'all' && c.state !== filter) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const who = clientIdentity(c);
    const digits = q.replace(/\D/g, '').replace(/^0+/, '');
    return `${c.name} ${who.title} ${who.email || ''} ${c.owner?.name || ''}`.toLowerCase().includes(q) || (digits.length >= 3 && `${c.phone || ''} ${(who.phone || '').replace(/\D/g, '')}`.includes(digits));
  }), [data, filter, query]);

  async function action(path: string, body: unknown, customer?: Customer) {
    try {
      await apiPost(path, body);
      await load();
      if (customer && detail) openDetail(customer);
    } catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo aplicar la acción'); }
  }
  async function saveServices(customer: Customer, mode: ServiceMode) {
    if (mode === modeOf(customer.services)) { setServicesMsg(null); return; }
    setSavingServices(true);
    setError(null);
    setServicesMsg(null);
    try {
      // El back responde la organización actualizada con sus servicios: lo usamos como fuente de
      // verdad (nada de estado optimista que pueda quedar desfasado del que quedó en la base).
      const res = await apiPatch<{ organization: { services?: Customer['services'] } }>(
        `/api/superadmin/organizations/${customer.id}`,
        { whatsappEnabled: mode !== 'facebook', facebookEnabled: mode !== 'whatsapp' }
      );
      const services = res.organization?.services || { whatsapp: mode !== 'facebook', facebook: mode !== 'whatsapp' };
      setDetail((cur) => (cur && cur.customer.id === customer.id ? { ...cur, customer: { ...cur.customer, services } } : cur));
      setPendingServiceMode(modeOf(services));
      const label = SERVICE_OPTIONS.find((o) => o.mode === modeOf(services))?.label || '';
      setServicesMsg(`✓ Guardado: ${label}`);
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudieron cambiar los servicios');
    } finally {
      setSavingServices(false);
    }
  }

  // Revendedor: el panel de socios solo aparece a quien se lo asignamos acá (o aprobamos desde «Socios»).
  async function saveAffiliate(customer: Customer, enabled: boolean) {
    setSavingAffiliate(true);
    setError(null);
    try {
      const res = await apiPatch<{ enabled: boolean; code: string | null }>(`/api/superadmin/affiliates/${customer.id}`, { enabled });
      const affiliate = { enabled: res.enabled, requested: false, code: res.code };
      setDetail((cur) => (cur && cur.customer.id === customer.id ? { ...cur, customer: { ...cur.customer, affiliate } } : cur));
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo cambiar el programa de socios');
    } finally {
      setSavingAffiliate(false);
    }
  }

  // Corrige a qué socio se atribuye este cliente (solo pagos futuros). Queda en la auditoría.
  async function saveReferral(customer: Customer, affiliateOrgId: string) {
    setSavingAffiliate(true);
    setError(null);
    try {
      await apiPatch(`/api/superadmin/affiliates/referrals/${customer.id}`, { affiliateOrgId: affiliateOrgId || null });
      const partner = (data?.customers || []).find((c) => c.id === affiliateOrgId);
      setDetail((cur) => (cur && cur.customer.id === customer.id ? { ...cur, customer: { ...cur.customer, referredById: affiliateOrgId || null, referredBy: partner?.name || null } } : cur));
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo cambiar el socio del cliente');
    } finally {
      setSavingAffiliate(false);
    }
  }

  async function openDetail(customer: Customer) {
    const d = await apiGet<Detail>(`/api/superadmin/billing/organizations/${customer.id}/users`);
    setDetail({ customer, data: d });
    setPendingServiceMode(modeOf(customer.services));
    setServicesMsg(null);
  }

  // Soporte: abre el sistema como el cliente (sesión prestada de 2 h, auditada). Se vuelve con "Volver al panel".
  async function enterAs(client: Customer) {
    setEntering(client.id);
    setError(null);
    try {
      const data = await apiPost<{ user: CurrentUser }>(`/api/superadmin/organizations/${client.id}/impersonate`, {});
      setUser(data.user);
      navigate('/dashboard');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo entrar como este cliente');
      setEntering(null);
    }
  }

  const s = data?.summary;
  return (
    <PageShell>
      <PageHeader tone="amber" icon={<Ui name="crown" size={22} />} hero={{ eyebrow: 'Facturación', title: 'Clientes, planes y cobros en un solo lugar.', compact: true }} title="Clientes y cobros" subtitle={`Plan mensual ${s ? formatGs(s.priceGs) : ''} · 24 h de prueba por teléfono conectado`}
        actions={<button className="btn" onClick={() => setShowNotice('broadcast')}><Ui name="megaphone" size={16} /> Enviar aviso</button>} />
      {error && <div className="campaign-alert error" style={{ marginBottom: 12 }}>{error}</div>}
      <StatGrid>
        <StatCard label="Clientes" value={s?.total ?? '—'} hint="Teléfonos conectados" tone="primary" />
        <StatCard label="Pagados" value={s?.active ?? '—'} hint="Plan vigente" tone="success" />
        <StatCard label="En prueba" value={s?.trial ?? '—'} hint="Dentro de las 24 h" tone="violet" />
        <StatCard label="Vencidos" value={s?.expired ?? '—'} hint="No pagaron" tone="danger" />
        <StatCard label="Cobrado este mes" value={s ? formatGs(s.revenueMonth) : '—'} hint={s ? `${formatGs(s.revenueTotal)} en total` : ''} tone="success" />
      </StatGrid>

      <Panel flush title="Clientes" actions={
        <div className="sa-clients-tools">
          <input className="input" placeholder="Buscar por nombre o número…" aria-label="Buscar cliente" value={query} onChange={(e) => setQuery(e.target.value)} />
          <div className="sa-clients-filters" role="group" aria-label="Filtrar clientes">
            {(['all', 'active', 'trial', 'expired', 'pending'] as const).map((f) => (
              <button key={f} className={`btn small ${filter === f ? '' : 'secondary'}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>
                {{ all: 'Todos', active: 'Pagados', trial: 'En prueba', expired: 'No pagaron', pending: 'Pago pendiente' }[f]}
              </button>
            ))}
          </div>
        </div>}>
        {!data ? <LoadingRows /> : rows.length === 0 ? <EmptyState title="Sin clientes en este filtro" /> : (
          <div className="page-table-wrap sa-clients"><table>
            <thead><tr><th>Cliente</th><th>Servicios</th><th>Plan</th><th>Estado</th><th>Vence</th><th>Último pago</th><th className="num">Usuarios</th><th aria-label="Acciones"></th></tr></thead>
            <tbody>{rows.map((c) => {
              const st = STATE_LABEL[c.state];
              const due = c.state === 'active' ? c.paidUntil : c.state === 'trial' ? c.trialEndsAt : null;
              return (
                <tr key={c.id}>
                  <td className="sa-cell-client"><ClientCell customer={c} /></td>
                  <td data-label="Servicios"><ServicePills services={c.services} /></td>
                  <td data-label="Plan">{c.plan ? <div className="sa-two-lines"><b>{c.plan.name}</b><small>{c.plan.maxAgents} {c.plan.maxAgents === 1 ? 'agente' : 'agentes'}</small></div> : <span className="page-muted">Sin plan</span>}</td>
                  <td data-label="Estado"><span className="sa-pills"><Pill tone={st.tone} dot>{st.label}</Pill>{c.hasPending && c.state !== 'active' && <Pill tone="warning">Pago pendiente</Pill>}</span></td>
                  <td data-label="Vence">{due ? <div className="sa-two-lines" title={fmtDate(due)}><b>{fmtDay(due)}</b><small>{dueHint(due)}</small></div> : <span className="page-muted">—</span>}</td>
                  <td data-label="Último pago">{c.lastPayment ? <div className="sa-two-lines" title={fmtDate(c.lastPayment.paidAt)}><b>{formatGs(c.lastPayment.amount)}</b><small>{fmtDay(c.lastPayment.paidAt)}</small></div> : <span className="page-muted">Sin pagos</span>}</td>
                  <td className="num" data-label="Usuarios">{c.users}</td>
                  <td className="actions"><div className="sa-row-actions">
                    <button className="btn secondary small" onClick={() => openDetail(c)}>Gestionar</button>
                    <button className="btn small" disabled={entering === c.id || !c.active} title={c.active ? `Ver el sistema como ${clientIdentity(c).title}` : 'La organización está desactivada'} onClick={() => enterAs(c)}>{entering === c.id ? 'Entrando…' : <><Ui name="external" size={14} /> Entrar</>}</button>
                  </div></td>
                </tr>);
            })}</tbody></table></div>
        )}
      </Panel>

      <Panel flush title="Avisos enviados">
        {notices.length === 0 ? <EmptyState title="Todavía no enviaste avisos" text="Los avisos aparecen como banner dentro del sistema de tus clientes." /> : (
          <div className="page-table-wrap"><table>
            <thead><tr><th>Aviso</th><th>Para</th><th>Fecha</th><th className="num">Leído por</th><th></th></tr></thead>
            <tbody>{notices.map((n) => (
              <tr key={n.id}><td><b>{n.title}</b><div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{n.body.slice(0, 90)}</div></td>
                <td>{n.organizationName || AUDIENCE_LABEL[n.audience]}</td><td>{fmtDate(n.createdAt)}</td><td className="num">{n.reads}</td>
                <td className="actions"><button className="btn secondary small" onClick={async () => { await apiDelete(`/api/superadmin/notices/${n.id}`); load(); }}>Borrar</button></td></tr>))}</tbody></table></div>
        )}
      </Panel>

      {detail && (
        <Modal title={clientIdentity(detail.customer).title} onClose={() => setDetail(null)}>
          <div style={{ display: 'grid', gap: 14 }}>
            <p className="sa-detail-summary">{[clientIdentity(detail.customer).unnamed ? 'Sin nombre de empresa' : clientIdentity(detail.customer).phone, clientIdentity(detail.customer).email, STATE_LABEL[detail.customer.state].label, detail.customer.plan ? detail.customer.plan.name : null].filter(Boolean).join(' · ')}</p>
            <div className="sa-services">
              <h4 style={{ margin: '0 0 6px' }}>Servicios del cliente</h4>
              {(() => {
                const currentMode = modeOf(detail.customer.services);
                const chosen = pendingServiceMode ?? currentMode;
                const dirty = chosen !== currentMode;
                return (
                  <>
                    <div className="sa-services-options" role="radiogroup" aria-label="Servicios del cliente">
                      {SERVICE_OPTIONS.map((opt) => {
                        const selected = chosen === opt.mode;
                        return (
                          <label key={opt.mode} className={`sa-service-option ${selected ? 'selected' : ''}`}>
                            <input type="radio" name="org-services" checked={selected} disabled={savingServices}
                              onChange={() => { setPendingServiceMode(opt.mode); setServicesMsg(null); }} />
                            <span><b>{opt.label}</b><small>{opt.hint}</small></span>
                          </label>
                        );
                      })}
                    </div>
                    <div className="sa-services-save">
                      <button type="button" className="btn primary small" disabled={!dirty || savingServices}
                        onClick={() => saveServices(detail.customer, chosen)}>
                        {savingServices ? 'Guardando…' : 'Guardar cambios'}
                      </button>
                      {dirty && !savingServices && (
                        <button type="button" className="btn secondary small" onClick={() => { setPendingServiceMode(currentMode); setServicesMsg(null); }}>Deshacer</button>
                      )}
                      {servicesMsg && <span className="sa-services-ok">{servicesMsg}</span>}
                    </div>
                    <small style={{ color: 'var(--text-muted)' }}>Elegí los servicios y tocá «Guardar cambios». Se aplica al instante. Todos los usuarios del cliente siguen entrando con el QR de WhatsApp.</small>
                  </>
                );
              })()}
            </div>
            <div className="aff-admin-toggle">
              <span><b>Programa de socios (revendedor)</b><small>{detail.customer.affiliate?.enabled ? `Socio aprobado · código ${detail.customer.affiliate.code || ''}. Apagalo para suspenderlo (pierde el panel y deja de generar comisiones).` : detail.customer.affiliate?.requested ? 'Envió su solicitud: revisala y aprobala en «Socios» → Solicitudes de socios.' : 'No es socio. Se habilita aprobando su solicitud en «Socios»; este interruptor solo suspende o reactiva a un socio ya aprobado.'}</small></span>
              <label className="transcribe-switch" style={{ flexShrink: 0 }}>
                <input type="checkbox" checked={Boolean(detail.customer.affiliate?.enabled)} disabled={savingAffiliate} onChange={(e) => saveAffiliate(detail.customer, e.target.checked)} />
                <span className="transcribe-track" />
              </label>
            </div>
            <div className="aff-admin-toggle">
              <span><b>Socio que lo trajo</b><small>{detail.customer.referredBy ? `Atribuido a ${detail.customer.referredBy}.` : 'Sin socio.'} Cambiarlo solo afecta los pagos que lleguen desde ahora.</small></span>
              <select className="input" style={{ width: 'auto', maxWidth: 220, padding: '5px 8px' }} disabled={savingAffiliate} value={detail.customer.referredById || ''} onChange={(e) => saveReferral(detail.customer, e.target.value)} aria-label="Socio que trajo al cliente">
                <option value="">Sin socio</option>
                {(data?.customers || []).filter((c) => c.affiliate?.enabled && c.id !== detail.customer.id).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <select className="input" style={{ width: 'auto', padding: '5px 8px' }} value={grantPlan || detail.customer.plan?.id || ''} onChange={(e) => setGrantPlan(e.target.value)} aria-label="Plan a otorgar"><option value="">Sin cambiar plan</option>{plans.map((pl) => <option key={pl.id} value={pl.id}>{pl.name} ({pl.maxAgents} agentes)</option>)}</select>
              <button className="btn small" onClick={() => action(`/api/superadmin/billing/organizations/${detail.customer.id}/grant`, { days: 30, ...(grantPlan || detail.customer.plan?.id ? { planId: grantPlan || detail.customer.plan?.id } : {}) }, detail.customer)}>+30 días de plan</button>
              <button className="btn secondary small" onClick={() => action(`/api/superadmin/billing/organizations/${detail.customer.id}/trial`, { hours: 24 }, detail.customer)}>+24 h de prueba</button>
              <button className="btn secondary small" onClick={() => action(`/api/superadmin/billing/organizations/${detail.customer.id}/exempt`, { exempt: detail.customer.state !== 'exempt' }, detail.customer)}>{detail.customer.state === 'exempt' ? 'Quitar sin cargo' : 'Marcar sin cargo'}</button>
              <button className="btn secondary small" onClick={() => { setShowNotice(detail.customer); setDetail(null); }}><Ui name="megaphone" size={14} /> Avisar</button>
            </div>
            <div><h4 style={{ margin: '0 0 6px' }}>Usuarios ({detail.data.users.length})</h4>
              {detail.data.users.map((u) => { const who = userIdentity(u); return <div key={u.id} className="sa-user-row"><span><b>{who.name}</b><small>{who.contact}</small></span><Pill tone={u.active ? 'success' : 'neutral'}>{ROLE_LABEL[u.role] || u.role}{u.active ? '' : ' · inactivo'}</Pill></div>; })}</div>
            <div><h4 style={{ margin: '0 0 6px' }}>Pagos</h4>
              {detail.data.payments.length === 0 ? <span style={{ fontSize: 13, color: 'var(--text-muted)' }}>Sin pagos todavía</span> : detail.data.payments.map((p) => <div key={p.id} className="sa-user-row"><span><b>{formatGs(p.amount)}</b><small>{fmtDate(p.paidAt || p.createdAt)}{p.paymentMethod ? ` · ${p.paymentMethod}` : ''}</small></span><Pill tone={PAYMENT_TONE[p.status] || 'neutral'}>{PAYMENT_LABEL[p.status] || p.status}</Pill></div>)}</div>
            <div className="sa-danger">
              <span><b>Eliminar cuenta</b><small>Borra al cliente con todos sus datos: usuarios, contactos, chats, archivos, su WhatsApp vinculado y su panel de Facebook. No se puede deshacer.</small></span>
              <button className="btn danger small" onClick={() => { setDeleting(detail.customer); setDetail(null); }}><Ui name="trash" size={14} /> Eliminar cuenta</button>
            </div>
          </div>
        </Modal>
      )}
      {deleting && <DeleteClientModal clientId={deleting.id} title={clientIdentity(deleting).title} onClose={() => setDeleting(null)} onDeleted={load} />}
      {showNotice && <NoticeModal target={showNotice} onClose={() => setShowNotice(null)} onSent={() => { setShowNotice(null); load(); }} />}
    </PageShell>
  );
}

function NoticeModal({ target, onClose, onSent }: { target: Customer | 'broadcast'; onClose: () => void; onSent: () => void }) {
  const [audience, setAudience] = useState(target === 'broadcast' ? 'all' : 'org');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [level, setLevel] = useState('info');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try { await apiPost('/api/superadmin/notices', { title, body, level, audience, organizationId: target === 'broadcast' ? undefined : target.id }); onSent(); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo enviar'); setBusy(false); }
  }
  return (
    <Modal title={target === 'broadcast' ? 'Enviar aviso a clientes' : `Aviso para ${target.name}`} onClose={onClose}>
      <form onSubmit={submit} style={{ display: 'grid', gap: 12 }}>
        {target === 'broadcast' && <label className="field"><span>Destinatarios</span><select className="input" value={audience} onChange={(e) => setAudience(e.target.value)}>{['all', 'trial', 'active', 'expired'].map((a) => <option key={a} value={a}>{AUDIENCE_LABEL[a]}</option>)}</select></label>}
        <label className="field"><span>Título</span><input className="input" required maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Mantenimiento programado" /></label>
        <label className="field"><span>Mensaje</span><textarea className="input" required rows={4} maxLength={2000} value={body} onChange={(e) => setBody(e.target.value)} /></label>
        <label className="field"><span>Tipo</span><select className="input" value={level} onChange={(e) => setLevel(e.target.value)}><option value="info">Información</option><option value="warning">Advertencia</option><option value="success">Novedad</option></select></label>
        {error && <div className="campaign-alert error">{error}</div>}
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}><button type="button" className="btn secondary" onClick={onClose}>Cancelar</button><button className="btn" disabled={busy}>{busy ? 'Enviando…' : 'Enviar aviso'}</button></div>
      </form>
    </Modal>
  );
}
