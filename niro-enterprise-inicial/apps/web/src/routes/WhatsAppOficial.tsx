import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiGet, apiPost, apiUpload, ApiError } from '../lib/api';
import { getSocket } from '../lib/socket';
import { useAuth } from '../context/AuthContext';
import { useAlerts } from '../context/AlertContext';
import { PageHeader, PageShell, Panel, StatCard, StatGrid, Pill, EmptyState, LoadingRows } from '../components/PageKit';
import { EmojiPicker } from '../components/EmojiPicker';
import { loadMetaSdk, launchMetaSignup } from '../lib/metaSignup';
import { Ui } from '../components/Ui';
import { Link } from 'react-router-dom';
import '../styles/whatsapp-oficial.css';
import { parseOfficialRecipients } from '../lib/waOfficialRecipients';

const gs = (v: number) => `Gs. ${Math.round(v).toLocaleString('es-PY')}`;

type Account = { id: string; wabaId: string; phoneNumberId: string; displayPhone: string | null; verifiedName: string | null; qualityRating: string | null; messagingLimit: string | null; status: string; connectedAt: string; isCoexistence?: boolean | null; platformType?: string | null; lastVerifiedAt?: string | null; needsRegistration?: boolean } | null;
type MetaCfg = { appId: string; configId: string; graphVersion: string; embeddedReady: boolean; webhookConfigured: boolean; billingMode: string };
type Status = { connectionError?: string | null; configured: boolean; meta?: MetaCfg; account: Account; counts: { templates: number; campaigns: number; optIns: number } };

type Template = { id: string; name: string; language: string; category: string; status: string; bodyText: string; variablesCount: number; createdAt: string; rejectionReason?: string; components?: { type: string; format?: string; text?: string; buttons?: { type: string; text: string; url?: string }[] }[] };
type Campaign = { id: string; name: string; status: string; category: string | null; unitPrice: number; totalCount: number; sentCount: number; failedCount: number; costCharged: number; createdAt: string; template?: { name: string; category: string } };

type Tab = 'resumen' | 'plantillas' | 'campanas' | 'historial' | 'contactos';

const CAT_LABEL: Record<string, string> = { marketing: 'Marketing', utility: 'Utilidad', authentication: 'Autenticación', service: 'Servicio' };
const TPL_TONE: Record<string, 'success' | 'danger' | 'neutral'> = { APPROVED: 'success', REJECTED: 'danger', DISABLED: 'danger', PAUSED: 'danger' };
const TPL_LABEL: Record<string, string> = { APPROVED: 'Aprobada', PENDING: 'En revisión', REJECTED: 'Rechazada', PAUSED: 'Pausada', DISABLED: 'Deshabilitada' };
const CAMP_LABEL: Record<string, string> = { DRAFT: 'Borrador', SENDING: 'Enviando', PAUSED: 'Pausada', COMPLETED: 'Completada', CANCELLED: 'Cancelada', FAILED: 'Con error' };

export function WhatsAppOficial() {
  const { user } = useAuth();
  const canManage = Boolean(user && ['OWNER', 'ADMIN'].includes(user.role));
  const [tab, setTab] = useState<Tab>('resumen');
  const [status, setStatus] = useState<Status | null>(null);
  const [templates, setTemplates] = useState<Template[]>([]);
  const [campaigns, setCampaigns] = useState<Campaign[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  // "Usar en campaña" desde Plantillas: abre el estudio de campañas con esa plantilla ya elegida.
  const [startTemplateId, setStartTemplateId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const [s, t, c] = await Promise.all([
        apiGet<Status>('/api/org/wa-official'),
        apiGet<{ templates: Template[] }>('/api/org/wa-official/templates'),
        apiGet<{ campaigns: Campaign[] }>('/api/org/wa-official/campaigns'),
      ]);
      setStatus(s); setTemplates(t.templates); setCampaigns(c.campaigns); setLoadError(false);
    } catch { setLoadError(true); }
    finally { setLoading(false); setRefreshing(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Progreso en vivo: cuando el backend emite cambios de campaña/mensaje, recargamos (con un pequeño freno).
  useEffect(() => {
    const socket = getSocket();
    let t: ReturnType<typeof setTimeout> | null = null;
    const reload = () => { if (t) clearTimeout(t); t = setTimeout(() => load(), 500); };
    socket.on('wa-official:campaign', reload);
    socket.on('wa-official:message', reload);
    socket.on('wa-official:account', reload);
    socket.on('wa-official:template', reload);
    socket.on('wa-official:templates-synced', reload);
    return () => { if (t) clearTimeout(t); socket.off('wa-official:campaign', reload); socket.off('wa-official:message', reload); socket.off('wa-official:account', reload); socket.off('wa-official:template', reload); socket.off('wa-official:templates-synced', reload); };
  }, [load]);

  const account = status?.account || null;
  const connected = account?.status === 'connected';
  // Vinculado pero todavía no activado en la Cloud API: Meta rechaza todos los envíos hasta registrarlo con el PIN.
  const needsActivation = connected && account?.needsRegistration === true;
  const approvedCount = templates.filter(t => t.status === 'APPROVED').length;
  const sent = campaigns.reduce((n, c) => n + c.sentCount, 0);
  const failed = campaigns.reduce((n, c) => n + c.failedCount, 0);
  const spent = campaigns.reduce((n, c) => n + Number(c.costCharged), 0);

  return (
    <PageShell><div className="wa-official">
      <PageHeader
        icon={<Ui name="whatsapp" size={22} />}
        title="WhatsApp Oficial"
        subtitle="Tu centro de operaciones de WhatsApp Business Platform."
        actions={<><Link className="btn secondary" to="/billetera">Billetera <Ui name="arrow-right" size={14} /></Link><button className="btn secondary" disabled={refreshing} onClick={() => load()}><Ui name="refresh" size={15} /> {refreshing ? 'Actualizando…' : 'Actualizar'}</button></>}
        tone="emerald"
      />

      {status?.connectionError && <div className="wa-notice" role="alert">{status.connectionError}</div>}
      {loadError && <div className="wa-notice" role="alert"><Ui name="alert" size={18} /><span>No se pudieron actualizar los datos.{status ? ' Se muestra la última información disponible.' : ' Revisá tu conexión y volvé a intentar.'}</span><button className="btn secondary" disabled={refreshing} onClick={() => load()}>Reintentar</button></div>}
      {loading ? <LoadingRows rows={4} /> : !status ? null : (
        <>
          <section className="wa-hero">
            <div><span className="wa-eyebrow">META · CLOUD API</span><h2>Conectá. Conversá. Crecé.</h2><p>Gestioná tu número, prepará tus mensajes y seguí cada campaña desde un solo lugar.</p><div className="wa-hero-actions"><button className="btn" onClick={() => setTab(connected ? 'campanas' : 'resumen')}>{connected ? 'Ir a campañas' : 'Configurar conexión'} <Ui name="arrow-right" size={16} /></button><button className="btn secondary" onClick={() => setTab('plantillas')}>Ver plantillas</button></div></div>
            <div className="wa-account"><Ui name="whatsapp" size={30} /><Pill tone={connected && !needsActivation ? 'success' : 'warning'} dot>{needsActivation ? 'Falta activar el número' : connected ? 'Número conectado' : 'Conexión pendiente'}</Pill><strong>{account?.displayPhone || 'Tu próximo canal de atención'}</strong><span>{account?.verifiedName || 'WhatsApp Business'}</span></div>
          </section>
          {needsActivation && <ActivateNumber canManage={canManage} onDone={load} />}
          <StatGrid>
            <StatCard label="Enviados" value={sent.toLocaleString('es-PY')} tone="success" icon={<Ui name="send" size={17} />} hint="Últimas 100 campañas" />
            <StatCard label="Plantillas aprobadas" value={approvedCount} hint={`${status?.counts.templates ?? 0} plantillas en total`} icon={<Ui name="file" size={17} />} />
            <StatCard label="Contactos con opt-in" value={status?.counts.optIns ?? 0} hint="Consentimiento registrado" icon={<Ui name="users" size={17} />} />
            <StatCard label="Inversión en campañas" value={gs(spent)} hint="Últimas 100 campañas" icon={<Ui name="chart" size={17} />} />
          </StatGrid>

          <nav className="wa-tabs" aria-label="Secciones de WhatsApp Oficial">
            {(['resumen', 'plantillas', 'campanas', 'historial', 'contactos'] as Tab[]).map((t) => (
              <button key={t} type="button" aria-current={tab === t ? 'page' : undefined} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
                {t === 'resumen' ? 'Resumen' : t === 'plantillas' ? `Plantillas (${templates.length})` : t === 'campanas' ? 'Campañas' : t === 'historial' ? 'Historial' : 'Contactos'}
              </button>
            ))}
          </nav>

          {tab === 'resumen' && <div className="wa-overview"><Panel title="Prepará tu próxima campaña"><div className="wa-checklist">{[{ title: needsActivation ? 'Activá tu número' : 'Conectá tu número', text: needsActivation ? 'Un clic para habilitar los envíos.' : 'Vinculá tu cuenta de WhatsApp Business.', done: connected && !needsActivation, target: 'resumen' }, { title: 'Aprobá una plantilla', text: 'Prepará el mensaje que recibirán tus contactos.', done: approvedCount > 0, target: 'plantillas' }, { title: 'Revisá tu audiencia', text: 'Trabajá con contactos que dieron su consentimiento.', done: (status?.counts.optIns || 0) > 0, target: 'contactos' }].map((item, i) => <button key={item.title} onClick={() => setTab(item.target as Tab)}><span className={item.done ? 'done' : ''}>{item.done ? '✓' : i + 1}</span><div><strong>{item.title}</strong><small>{item.text}</small></div><Ui name="arrow-right" size={16} /></button>)}</div></Panel><Panel title="Salud del canal"><ReviewRow label="Calidad del número" value={account?.qualityRating ? qualityLabel(account.qualityRating) : 'Sin datos'} /><ReviewRow label="Campañas en curso" value={String(campaigns.filter(c => c.status === 'SENDING').length)} /><ReviewRow label="Campañas pausadas" value={String(campaigns.filter(c => c.status === 'PAUSED').length)} /><ReviewRow label="Envíos con error (últimas 100 campañas)" value={String(failed)} tone={failed ? 'danger' : undefined} /></Panel></div>}
          {tab === 'contactos' && <OptInContacts />}
          {tab === 'resumen' && <Resumen status={status} canManage={canManage} onChange={load} />}
          {tab === 'plantillas' && <Plantillas templates={templates} connected={connected} canManage={canManage} onChange={load} onUse={(id) => { setStartTemplateId(id); setTab('campanas'); }} businessName={account?.verifiedName || undefined} />}
          {tab === 'campanas' && <Campanas campaigns={campaigns} templates={templates} connected={connected} canManage={canManage} onChange={load} account={account} startWith={startTemplateId} onStarted={() => setStartTemplateId(null)} />}
          {tab === 'historial' && <Historial connected={connected} />}
        </>
      )}
    </div></PageShell>
  );
}

// Activación del número en la Cloud API de Meta. Conectar con Meta vincula la cuenta pero no habilita los envíos;
// Niro activa el número con un botón (sin pedir nada). Solo si el número ya tenía verificación en dos pasos con
// otro PIN, Meta lo exige y se pide ese PIN.
function ActivateNumber({ canManage, onDone }: { canManage: boolean; onDone: () => void }) {
  const { notify } = useAlerts();
  const [pin, setPin] = useState('');
  const [askPin, setAskPin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const activate = async () => {
    if (busy || (askPin && !/^\d{6}$/.test(pin))) return;
    setBusy(true); setError('');
    try {
      await apiPost('/api/org/wa-official/register', askPin ? { pin } : {});
      notify('Número activado. Ya podés enviar campañas.', { tone: 'success' });
      setPin(''); setAskPin(false); onDone();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'PIN_REQUIRED') setAskPin(true);
      setError(e instanceof Error ? e.message : 'No se pudo activar el número.');
    } finally { setBusy(false); }
  };
  return (
    <div className="wa-notice wa-activate" role="alert">
      <Ui name="alert" size={18} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, flex: 1, minWidth: 0 }}>
        <strong>Último paso: activar el número para enviar.</strong>
        <span>La cuenta ya está conectada con Meta, pero Meta no habilita los envíos hasta que el número se active. Es un clic.</span>
        {canManage ? (
          <form style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }} onSubmit={(e) => { e.preventDefault(); activate(); }}>
            {askPin && <input className="input" style={{ maxWidth: 160, letterSpacing: 4 }} inputMode="numeric" autoComplete="one-time-code" maxLength={6} aria-label="PIN de 6 dígitos" placeholder="PIN (6 dígitos)" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 6))} />}
            <button type="submit" className="btn" disabled={busy || (askPin && !/^\d{6}$/.test(pin))}>{busy ? 'Activando…' : 'Activar número'}</button>
          </form>
        ) : <span>Pedile al propietario o a un administrador que active el número.</span>}
        {error && <span role="status" style={{ color: 'var(--danger, #f87171)' }}>{error}</span>}
      </div>
    </div>
  );
}

// Mismas reglas que valida Niro antes de mandar la plantilla a Meta (ver waOfficialPayload.bodyVariableIssue).
function bodyVariableIssue(text: string): string | null {
  const body = String(text || '');
  const start = /^\s*(\{\{\s*\d+\s*\}\})/.exec(body);
  if (start) return `El mensaje no puede empezar con una variable (${start[1].replace(/\s/g, '')}). Escribí algo antes, por ejemplo: «Hola ${start[1].replace(/\s/g, '')}».`;
  const end = /(\{\{\s*\d+\s*\}\})\s*$/.exec(body);
  if (end) return `El mensaje no puede terminar con una variable (${end[1].replace(/\s/g, '')}). Agregá algo después, aunque sea un punto: «… ${end[1].replace(/\s/g, '')}.»`;
  return null;
}

function qualityLabel(q: string) { return q === 'GREEN' ? 'Buena 🟢' : q === 'YELLOW' ? 'Media 🟡' : q === 'RED' ? 'Baja 🔴' : q; }

function Resumen({ status, canManage, onChange }: { status: Status | null; canManage: boolean; onChange: () => void }) {
  const { notify } = useAlerts();
  const [form, setForm] = useState({ code: '', wabaId: '', phoneNumberId: '', accessToken: '' });
  const [busy, setBusy] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [showReconnect, setShowReconnect] = useState(false);
  const account = status?.account || null;
  const [sdkReady, setSdkReady] = useState(false);
  const [sdkError, setSdkError] = useState('');
  const [sdkAttempt, setSdkAttempt] = useState(0);
  const activeSignup = useRef<{ cancel: () => void } | null>(null);
  useEffect(() => {
    let active = true;
    setSdkReady(false); setSdkError('');
    if (canManage && status?.meta?.embeddedReady) {
      loadMetaSdk(status.meta.appId, status.meta.graphVersion).then(() => { if (active) setSdkReady(true); }).catch(e => { if (active) setSdkError(e.message); });
    }
    return () => { active = false; activeSignup.current?.cancel(); };
  }, [canManage, status?.meta?.appId, status?.meta?.graphVersion, status?.meta?.embeddedReady, sdkAttempt]);

  const launchSignup = () => {
    if (!sdkReady || busy || !status?.meta?.configId) return;
    setBusy(true);
    // Called directly from the click; no await before opening the popup.
    const signup = launchMetaSignup(status.meta.configId, { coexistence: true });
    activeSignup.current = signup;
    signup.result.then(info => apiPost('/api/org/wa-official/connect', { ...info }).then(() => info))
      .then(info => { notify(info.coexistence ? 'Número conectado. Conservá tu WhatsApp Business en el celular.' : 'Número conectado. Ya podés crear campañas.', { tone: 'success' }); onChange(); })
      .catch(e => notify(e instanceof Error ? e.message : 'No se pudo conectar.', { tone: 'error' }))
      .finally(() => { setBusy(false); activeSignup.current = null; });
  };

  const connect = async () => {
    setBusy(true);
    try {
      await apiPost('/api/org/wa-official/connect', form);
      notify('Número conectado.', { tone: 'success' });
      setForm({ code: '', wabaId: '', phoneNumberId: '', accessToken: '' });
      onChange();
    } catch (e) { notify(e instanceof ApiError ? e.message : 'No se pudo conectar.', { tone: 'error' }); }
    finally { setBusy(false); }
  };

  if (account) {
    return (
      <Panel title="Conexión con Meta">
        <div className="wa-notice"><Pill tone={account.status === 'connected' ? 'success' : 'warning'}>{account.status === 'connected' ? 'Número vinculado' : account.status === 'disconnected' ? 'Requiere reconexión' : 'Configuración pendiente'}</Pill><span>{account.isCoexistence === true ? 'Coexistencia confirmada: WhatsApp Business + Niro.' : account.isCoexistence === false ? 'Meta no confirmó coexistencia para este número.' : 'Actualizá el estado para verificar si tu número usa coexistencia.'}</span></div>
        {canManage && <div className="wa-actions" style={{ marginTop: 12 }}><button className="btn" disabled={busy || !sdkReady} onClick={launchSignup}>Reconectar conservando WhatsApp Business</button>{sdkError && <span role="alert">{sdkError}</span>}</div>}
        <div className="table-wrap">
          <table className="data">
            <tbody>
              <tr><th style={{ textAlign: 'left' }}>Número</th><td>{account.displayPhone || '—'}</td></tr>
              <tr><th style={{ textAlign: 'left' }}>Nombre verificado</th><td>{account.verifiedName || '—'}</td></tr>
              <tr><th style={{ textAlign: 'left' }}>Calidad</th><td>{account.qualityRating ? qualityLabel(account.qualityRating) : '—'}</td></tr>
              <tr><th style={{ textAlign: 'left' }}>Última verificación</th><td>{account.lastVerifiedAt ? new Date(account.lastVerifiedAt).toLocaleString('es-PY') : 'Pendiente'}</td></tr>
              <tr><th style={{ textAlign: 'left' }}>Conectado</th><td className="time">{new Date(account.connectedAt).toLocaleString('es-PY', { dateStyle: 'short', timeStyle: 'short' })}</td></tr>
            </tbody>
          </table>
        </div>
        {canManage && (
          <div style={{ marginTop: 12, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn secondary" onClick={async () => { setBusy(true); try { await apiPost('/api/org/wa-official/refresh', {}); } catch (e) { notify(e instanceof Error ? e.message : 'No se pudo verificar.', { tone: 'error' }); } finally { setBusy(false); onChange(); } }} disabled={busy}><Ui name="refresh" size={15} /> Actualizar estado</button>
            <button type="button" className="btn secondary" onClick={() => setShowReconnect((v) => !v)}><Ui name="whatsapp" size={15} /> Actualizar token / reconectar</button>
          </div>
        )}
        {canManage && showReconnect && (
          <div style={{ marginTop: 12, background: 'var(--bg-surface-2)', borderRadius: 12, padding: '14px 18px', display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 560 }}>
            <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Si el token venció (los de prueba duran 24 h), generá uno nuevo en Meta y pegalo acá para reconectar. Se mantiene el mismo número.</div>
            <input className="input" type="password" autoComplete="off" aria-label="Nuevo token de acceso" placeholder="Nuevo token de acceso" value={form.accessToken} onChange={(e) => setForm((f) => ({ ...f, accessToken: e.target.value }))} />
            <div>
              <button type="button" className="btn" disabled={busy || !form.accessToken} onClick={async () => {
                setBusy(true);
                try {
                  await apiPost('/api/org/wa-official/connect', { wabaId: account.wabaId, phoneNumberId: account.phoneNumberId, accessToken: form.accessToken });
                  notify('Token actualizado. Probá enviar de nuevo.', { tone: 'success' });
                  setForm((f) => ({ ...f, accessToken: '' })); setShowReconnect(false); onChange();
                } catch (e) { notify(e instanceof ApiError ? e.message : 'No se pudo actualizar el token.', { tone: 'error' }); }
                finally { setBusy(false); }
              }}><Ui name="whatsapp" size={15} /> Guardar token</button>
            </div>
          </div>
        )}
      </Panel>
    );
  }

  return (
    <Panel title="Conectar tu número">
      {!canManage ? (
        <EmptyState icon={<Ui name="lock" size={22} />} title="Sin permiso" text="Solo el propietario o un administrador puede conectar el número." />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, maxWidth: 560 }}>
          {/* Flujo real para clientes: un botón que abre la ventana de Meta (Embedded Signup) */}
          <div style={{ background: 'var(--bg-surface-2)', borderRadius: 12, padding: '16px 18px' }}>
            <div style={{ fontWeight: 600, marginBottom: 4 }}>Conservá tu WhatsApp Business</div>
            <div style={{ color: 'var(--text-muted)', fontSize: 13, marginBottom: 12 }}>Conectá el número que ya usás en WhatsApp Business y seguí atendiendo desde tu celular. Tené la app actualizada y completá la confirmación que te indique Meta. No elimines tu cuenta.</div>
            <button type="button" className="btn" disabled={busy || !sdkReady || !status?.meta?.embeddedReady} onClick={launchSignup}><Ui name="whatsapp" size={15} /> {busy ? 'Esperando confirmación de Meta…' : 'Conectar mi WhatsApp Business'}</button>
            {busy && <button className="btn secondary" onClick={() => activeSignup.current?.cancel()}>Cancelar conexión</button>}
            {sdkError && <div role="alert" className="wa-notice">{sdkError}<button className="btn secondary" onClick={() => setSdkAttempt(n => n + 1)}>Reintentar</button></div>}
            <div style={{ color: 'var(--text-dim, var(--text-muted))', fontSize: 11.5, marginTop: 8 }}>
              {status?.meta?.embeddedReady ? 'La disponibilidad depende de la elegibilidad del número y de los permisos aprobados de la app en Meta. Si dice que el número está vinculado a otro proveedor, no borres tu WhatsApp: contactá soporte con el código del error.' : 'Falta completar la configuración de Meta en Niro. Contactá al administrador antes de conectar.'}
            </div>
          </div>

          {/* Modo prueba / avanzado: conexión manual con token (solo para el administrador, mientras tanto) */}
          <button type="button" className="btn secondary" style={{ alignSelf: 'flex-start' }} onClick={() => setShowManual((v) => !v)}>
            {showManual ? '▾' : '▸'} Conexión avanzada (administradores)
          </button>
          {showManual && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, background: 'var(--bg-surface-2)', borderRadius: 12, padding: '14px 18px' }}>
              <div style={{ color: 'var(--text-muted)', fontSize: 12.5 }}>Solo para probar con tu propio número mientras no está el Embedded Signup. Pegá <b>WABA ID</b> + <b>Phone Number ID</b> + <b>token</b> (System User).</div>
              <input className="input" aria-label="WABA ID" placeholder="WABA ID" value={form.wabaId} onChange={(e) => setForm((f) => ({ ...f, wabaId: e.target.value }))} />
              <input className="input" aria-label="Phone Number ID" placeholder="Phone Number ID" value={form.phoneNumberId} onChange={(e) => setForm((f) => ({ ...f, phoneNumberId: e.target.value }))} />
              <input className="input" type="password" autoComplete="off" aria-label="Token de acceso" placeholder="Token de acceso (System User)" value={form.accessToken} onChange={(e) => setForm((f) => ({ ...f, accessToken: e.target.value }))} />
              <div><button type="button" className="btn" disabled={busy || !form.wabaId || !form.phoneNumberId || !form.accessToken} onClick={connect}><Ui name="whatsapp" size={15} /> Conectar número</button></div>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}


type HeaderType = 'NONE' | 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT';
type Btn = { type: 'URL' | 'PHONE_NUMBER' | 'QUICK_REPLY'; text: string; url?: string; phone?: string };
type TForm = { language: string; name: string; category: string; headerType: HeaderType; headerText: string; headerHandle: string; headerPreviewUrl: string; bodyText: string; footer: string; buttons: Btn[] };
const EMPTY_TFORM: TForm = { language: 'es', name: '', category: 'MARKETING', headerType: 'NONE', headerText: '', headerHandle: '', headerPreviewUrl: '', bodyText: '', footer: '', buttons: [] };

// Sugerencias para empezar: cumplen las reglas de Meta (variables rodeadas de texto, sin variable al final).
const TEMPLATE_SUGGESTIONS: { key: string; title: string; icon: 'smile' | 'image' | 'clock' | 'check-circle' | 'calendar' | 'star'; form: Partial<TForm> }[] = [
  { key: 'bienvenida', title: 'Bienvenida', icon: 'smile', form: { name: 'bienvenida', category: 'MARKETING', bodyText: '¡Hola {{1}}! 👋 Gracias por escribirnos. Somos {{2}} y estamos para ayudarte.\n\nRespondé este mensaje y te atendemos enseguida.', buttons: [] } },
  { key: 'promo', title: 'Promo con imagen', icon: 'image', form: { name: 'promo_semana', category: 'MARKETING', headerType: 'IMAGE', bodyText: '¡Hola {{1}}! 🎉 Esta semana tenemos {{2}} de descuento en toda la tienda.\n\nAprovechá antes de que se termine.', footer: 'Respondé BAJA para no recibir promociones', buttons: [{ type: 'URL', text: 'Ver ofertas', url: 'https://' }] } },
  { key: 'pago', title: 'Recordatorio de pago', icon: 'clock', form: { name: 'recordatorio_pago', category: 'UTILITY', bodyText: 'Hola {{1}}, te recordamos que tu factura N.º {{2}} por {{3}} vence el {{4}}.\n\nSi ya pagaste, ignorá este mensaje.', buttons: [{ type: 'QUICK_REPLY', text: 'Ya pagué' }, { type: 'QUICK_REPLY', text: 'Necesito ayuda' }] } },
  { key: 'pedido', title: 'Confirmación de pedido', icon: 'check-circle', form: { name: 'pedido_confirmado', category: 'UTILITY', bodyText: '¡Hola {{1}}! ✅ Recibimos tu pedido N.º {{2}} por un total de {{3}}.\n\nTe avisamos cuando salga para entrega. ¡Gracias por tu compra!', buttons: [] } },
  { key: 'turno', title: 'Recordatorio de turno', icon: 'calendar', form: { name: 'recordatorio_turno', category: 'UTILITY', bodyText: 'Hola {{1}}, te recordamos tu turno el {{2}} a las {{3}}.\n\n¿Confirmás tu asistencia?', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmo' }, { type: 'QUICK_REPLY', text: 'Reprogramar' }] } },
  { key: 'encuesta', title: 'Encuesta con opciones', icon: 'star', form: { name: 'encuesta_atencion', category: 'MARKETING', bodyText: '¡Hola {{1}}! Queremos conocer tu opinión.\n\n¿Cómo fue tu experiencia con nosotros?', buttons: [{ type: 'QUICK_REPLY', text: 'Excelente' }, { type: 'QUICK_REPLY', text: 'Buena' }, { type: 'QUICK_REPLY', text: 'Necesito ayuda' }] } },
];

// Nombre válido para Meta: minúsculas, números y guiones bajos.
const toTemplateName = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_{2,}/g, '_').replace(/^_+/, '').slice(0, 512);

// Convierte el formulario del editor en una "plantilla" para reusar la vista previa del celular.
function formAsTemplate(f: TForm): Template {
  const components: NonNullable<Template['components']> = [];
  if (f.headerType !== 'NONE') components.push({ type: 'HEADER', format: f.headerType, text: f.headerType === 'TEXT' ? f.headerText : undefined });
  if (f.footer) components.push({ type: 'FOOTER', text: f.footer });
  if (f.buttons.length) components.push({ type: 'BUTTONS', buttons: f.buttons.map(b => ({ type: b.type, text: b.text || 'Botón', url: b.url })) });
  return { id: 'draft', name: f.name, language: f.language, category: f.category, status: 'DRAFT', bodyText: f.bodyText || ' ', variablesCount: 0, createdAt: '', components };
}

function templateToForm(t: Template): TForm {
  const header = t.components?.find(c => c.type === 'HEADER');
  const footer = t.components?.find(c => c.type === 'FOOTER');
  const buttons = (t.components?.find(c => c.type === 'BUTTONS')?.buttons || []).map(b => ({ type: b.type as Btn['type'], text: b.text, url: b.url, phone: (b as { phone_number?: string }).phone_number }));
  const headerType = (header?.format || 'NONE') as HeaderType;
  return { ...EMPTY_TFORM, name: toTemplateName(`${t.name}_2`), language: t.language || 'es', category: ['MARKETING', 'UTILITY'].includes(String(t.category).toUpperCase()) ? String(t.category).toUpperCase() : 'MARKETING', headerType, headerText: header?.text || '', bodyText: t.bodyText, footer: footer?.text || '', buttons };
}

function Plantillas({ templates, connected, canManage, onChange, onUse, businessName = 'Tu empresa' }: { templates: Template[]; connected: boolean; canManage: boolean; onChange: () => void; onUse: (templateId: string) => void; businessName?: string }) {
  const { notify } = useAlerts();
  const [editing, setEditing] = useState<TForm | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('ALL');
  const topRef = useRef<HTMLDivElement | null>(null);
  const filtered = templates.filter(t => (filter === 'ALL' || t.status === filter) && `${t.name} ${t.bodyText}`.toLowerCase().includes(query.toLowerCase()));
  const count = (st: string) => templates.filter(t => t.status === st).length;
  const open = (form: TForm) => { setEditing(form); requestAnimationFrame(() => topRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })); };
  const sync = async () => {
    setSyncing(true);
    try { await apiPost('/api/org/wa-official/templates/sync', {}); onChange(); notify('Plantillas actualizadas desde Meta.', { tone: 'success' }); }
    catch (e) { notify(e instanceof ApiError ? e.message : 'No se pudo actualizar. Intentá de nuevo.', { tone: 'error' }); }
    finally { setSyncing(false); }
  };

  if (editing) return <div ref={topRef}><TemplateStudio initial={editing} businessName={businessName} onClose={() => setEditing(null)} onCreated={() => { setEditing(null); onChange(); }} /></div>;

  const canCreate = canManage && connected;
  return (
    <div ref={topRef} className="wa-camp-page">
      <section className="wa-camp-hero">
        <div className="wa-camp-hero-copy">
          <span className="wa-eyebrow">PLANTILLAS · APROBADAS POR META</span>
          <h3>Mensajes listos para usar una y otra vez.</h3>
          <p>Meta aprueba cada plantilla una sola vez (de minutos a 24 h) y después la usás en todas tus campañas. Empezá desde una sugerencia o creá la tuya con imagen, botones y variables.</p>
          <div className="wa-hero-actions">
            <button type="button" className="btn wa-cta" disabled={!canCreate} onClick={() => open(EMPTY_TFORM)}><Ui name="plus" size={15} /> Nueva plantilla</button>
            {canCreate && <button type="button" className="btn secondary" disabled={syncing} onClick={sync}><Ui name="refresh" size={14} /> {syncing ? 'Sincronizando…' : 'Sincronizar con Meta'}</button>}
            {!connected && <span className="wa-muted">Conectá tu número primero.</span>}
          </div>
          <div className="wa-camp-kpis">
            <div><strong>{count('APPROVED')}</strong><span>Aprobadas</span></div>
            <div><strong>{count('PENDING')}</strong><span>En revisión</span></div>
            <div><strong>{count('REJECTED') + count('PAUSED') + count('DISABLED')}</strong><span>Rechazadas o pausadas</span></div>
          </div>
        </div>
        <TemplateIllustration />
      </section>

      {canCreate && (
        <Panel title="Empezá desde una sugerencia">
          <div className="wa-suggest-grid">
            {TEMPLATE_SUGGESTIONS.map(sg => (
              <button type="button" key={sg.key} className="wa-suggest" onClick={() => open({ ...EMPTY_TFORM, ...sg.form })}>
                <span className="wa-camp-icon"><Ui name={sg.icon} size={16} /></span>
                <strong>{sg.title}</strong>
                <span>{(sg.form.bodyText || '').split('\n')[0]}</span>
                <small>{sg.form.category === 'UTILITY' ? 'Utilidad' : 'Marketing'}{sg.form.headerType === 'IMAGE' ? ' · con imagen' : ''}{sg.form.buttons?.length ? ` · ${sg.form.buttons.length} botón(es)` : ''}</small>
              </button>
            ))}
          </div>
        </Panel>
      )}

      <Panel title={`Tus plantillas (${templates.length})`}>
        <div className="wa-toolbar"><input className="input" type="search" aria-label="Buscar plantillas" placeholder="Buscar por nombre o mensaje…" value={query} onChange={e => setQuery(e.target.value)} /><select className="input" aria-label="Estado de plantilla" value={filter} onChange={e => setFilter(e.target.value)}><option value="ALL">Todos los estados</option>{Object.entries(TPL_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
        {!connected ? <EmptyState icon={<Ui name="whatsapp" size={22} />} title="Conectá tu número primero" text="Las plantillas se crean sobre tu número conectado." />
          : templates.length === 0 ? <EmptyState icon={<Ui name="file" size={22} />} title="Sin plantillas todavía" text="Elegí una sugerencia de arriba o creá una desde cero." />
            : !filtered.length ? <EmptyState title="Sin coincidencias" text="Probá con otro nombre o estado." />
              : (
                <div className="wa-tpl-gallery">
                  {filtered.map((t) => {
                    const h = t.components?.find(c => c.type === 'HEADER');
                    const btns = t.components?.find(c => c.type === 'BUTTONS')?.buttons || [];
                    return (
                      <article key={t.id} className={`wa-tpl-item ${t.status === 'REJECTED' ? 'rejected' : ''}`}>
                        <div className="wa-tpl-mini">
                          {h?.format && h.format !== 'TEXT' && <div className="wa-tpl-mini-media"><Ui name={h.format === 'IMAGE' ? 'image' : h.format === 'VIDEO' ? 'play' : 'note'} size={18} /></div>}
                          {h?.format === 'TEXT' && h.text && <b>{h.text}</b>}
                          <div className="wa-tpl-mini-body"><p>{t.bodyText}</p></div>
                          {btns.length > 0 && <div className="wa-tpl-mini-btns">{btns.map((b, i) => <span key={i}>{b.text}</span>)}</div>}
                        </div>
                        <div className="wa-tpl-info">
                          <div className="wa-tpl-info-top"><strong title={t.name}>{t.name}</strong><Pill tone={TPL_TONE[t.status] || 'neutral'}>{TPL_LABEL[t.status] || t.status}</Pill></div>
                          <small>{CAT_LABEL[t.category] || t.category} · {t.language}{t.variablesCount ? ` · ${t.variablesCount} variable(s)` : ''}</small>
                          {['REJECTED', 'PAUSED', 'DISABLED'].includes(t.status) && t.rejectionReason && t.rejectionReason.toUpperCase() !== 'NONE' && <div className="wa-tpl-reason"><Ui name="alert" size={13} /> {t.rejectionReason}</div>}
                          <div className="wa-tpl-actions">
                            {t.status === 'APPROVED' && canManage && <button type="button" className="btn sm wa-cta" onClick={() => onUse(t.id)}><Ui name="send" size={13} /> Usar en campaña</button>}
                            {canCreate && <button type="button" className="btn secondary sm" onClick={() => open(templateToForm(t))}><Ui name="copy" size={13} /> Duplicar</button>}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
      </Panel>
    </div>
  );
}

function TemplateIllustration() {
  return (
    <svg className="wa-camp-art" viewBox="0 0 320 220" role="img" aria-label="Plantillas de mensajes aprobadas">
      <defs><linearGradient id="waTplG" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#25d366" /><stop offset="1" stopColor="#128c7e" /></linearGradient></defs>
      <circle cx="170" cy="110" r="94" fill="url(#waTplG)" opacity=".10" />
      <g transform="rotate(-8 120 110)"><rect x="62" y="48" width="120" height="132" rx="14" fill="#1f2c34" stroke="#2a3942" strokeWidth="2" /><rect x="74" y="62" width="96" height="40" rx="8" fill="#2a3942" /><rect x="74" y="110" width="80" height="6" rx="3" fill="#8696a0" opacity=".5" /><rect x="74" y="122" width="64" height="6" rx="3" fill="#8696a0" opacity=".35" /><rect x="74" y="150" width="96" height="16" rx="8" fill="#202c33" /></g>
      <rect x="138" y="36" width="128" height="148" rx="14" fill="#111b21" stroke="#25d366" strokeWidth="2" />
      <rect x="150" y="50" width="104" height="46" rx="8" fill="url(#waTplG)" opacity=".85" />
      <circle cx="170" cy="68" r="7" fill="#fff" opacity=".85" /><path d="M160 90 L178 74 L192 86 L204 78 L244 90 Z" fill="#fff" opacity=".7" />
      <rect x="150" y="106" width="92" height="6" rx="3" fill="#e9edef" opacity=".8" /><rect x="150" y="118" width="72" height="6" rx="3" fill="#e9edef" opacity=".55" /><rect x="150" y="130" width="84" height="6" rx="3" fill="#e9edef" opacity=".4" />
      <rect x="150" y="148" width="104" height="24" rx="8" fill="#202c33" /><rect x="180" y="157" width="44" height="6" rx="3" fill="#53bdeb" />
      <circle cx="262" cy="40" r="16" fill="#25d366" /><path d="M254 40 l6 6 l11 -12" stroke="#fff" strokeWidth="3" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// Editor de plantilla en el mismo lugar: contenido a la izquierda, celular con la vista previa a la derecha.
function TemplateStudio({ initial, businessName, onClose, onCreated }: { initial: TForm; businessName: string; onClose: () => void; onCreated: () => void }) {
  const { notify } = useAlerts();
  const [form, setForm] = useState<TForm>(initial);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [showEmojis, setShowEmojis] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const set = (patch: Partial<TForm>) => setForm((f) => ({ ...f, ...patch }));
  useEffect(() => () => { if (form.headerPreviewUrl.startsWith('blob:')) URL.revokeObjectURL(form.headerPreviewUrl); }, [form.headerPreviewUrl]);

  const insertInBody = (text: string, wrap = false) => {
    const ta = bodyRef.current;
    const a = ta ? ta.selectionStart : form.bodyText.length;
    const b = ta ? ta.selectionEnd : a;
    const selected = form.bodyText.slice(a, b);
    const piece = wrap ? `${text}${selected || 'texto'}${text}` : text;
    set({ bodyText: form.bodyText.slice(0, a) + piece + form.bodyText.slice(b) });
    setTimeout(() => { if (ta) { ta.focus(); ta.selectionStart = ta.selectionEnd = a + piece.length; } }, 0);
  };
  const addVariable = () => { const n = Math.max(0, ...Array.from(form.bodyText.matchAll(/\{\{\s*(\d+)\s*\}\}/g), m => Number(m[1]))) + 1; insertInBody(`{{${n}}}`); };
  const uploadHeader = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const fd = new FormData(); fd.append('file', file);
      const res = await apiUpload<{ handle: string }>('/api/org/wa-official/templates/media', fd);
      set({ headerHandle: res.handle, headerPreviewUrl: URL.createObjectURL(file) });
    } catch (e) { notify(e instanceof ApiError ? e.message : 'No se pudo subir el archivo.', { tone: 'error' }); }
    finally { setUploading(false); }
  };
  const addButton = (type: Btn['type']) => { if (form.buttons.length >= 3) return; set({ buttons: [...form.buttons, { type, text: '' }] }); };
  const updBtn = (i: number, patch: Partial<Btn>) => set({ buttons: form.buttons.map((b, idx) => (idx === i ? { ...b, ...patch } : b)) });
  const delBtn = (i: number) => set({ buttons: form.buttons.filter((_, idx) => idx !== i) });

  const isMedia = ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(form.headerType);
  const mixedButtons = form.buttons.some(b => b.type === 'QUICK_REPLY') && form.buttons.some(b => b.type !== 'QUICK_REPLY');
  const varIssue = bodyVariableIssue(form.bodyText);
  const checks: { ok: boolean; label: string }[] = [
    { ok: /^[a-z0-9_]{2,512}$/.test(form.name), label: 'Nombre en minúsculas, números y guiones bajos' },
    { ok: form.bodyText.trim().length >= 3, label: 'Mensaje escrito' },
    { ok: !varIssue, label: 'Variables rodeadas de texto (no al principio ni al final)' },
    ...(isMedia ? [{ ok: Boolean(form.headerHandle), label: 'Archivo de ejemplo del encabezado subido' }] : []),
    ...(form.headerType === 'TEXT' ? [{ ok: Boolean(form.headerText.trim()), label: 'Texto del encabezado' }] : []),
    ...(form.buttons.length ? [{ ok: form.buttons.every(b => b.text.trim() && (b.type !== 'URL' || /^https:\/\/[^\s]+\.[^\s]+/.test(b.url || '')) && (b.type !== 'PHONE_NUMBER' || /^\+?[1-9]\d{6,14}$/.test(b.phone || ''))) && !mixedButtons, label: mixedButtons ? 'No mezcles respuestas rápidas con enlaces/llamadas' : 'Botones completos (texto, enlace https o teléfono)' }] : []),
  ];
  const ready = checks.every(c => c.ok);
  const preview = formAsTemplate(form);

  const create = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      const header = form.headerType === 'NONE' ? undefined
        : form.headerType === 'TEXT' ? { format: 'TEXT', text: form.headerText }
          : { format: form.headerType, mediaHandle: form.headerHandle };
      await apiPost('/api/org/wa-official/templates', { language: form.language, name: form.name, category: form.category, bodyText: form.bodyText, footer: form.footer || undefined, header, buttons: form.buttons });
      notify('Plantilla enviada a aprobación de Meta. Te avisamos cuando cambie de estado.', { tone: 'success' });
      onCreated();
    } catch (e) { notify(e instanceof ApiError ? e.message : 'No se pudo crear la plantilla.', { tone: 'error' }); }
    finally { setBusy(false); }
  };

  const accept = form.headerType === 'IMAGE' ? 'image/jpeg,image/png' : form.headerType === 'VIDEO' ? 'video/mp4,video/3gpp' : 'application/pdf';
  const HEADER_OPTS: { k: HeaderType; label: string; icon: 'x' | 'note' | 'image' | 'video' | 'clipboard' }[] = [{ k: 'NONE', label: 'Ninguno', icon: 'x' }, { k: 'TEXT', label: 'Texto', icon: 'note' }, { k: 'IMAGE', label: 'Imagen', icon: 'image' }, { k: 'VIDEO', label: 'Video', icon: 'video' }, { k: 'DOCUMENT', label: 'Documento', icon: 'clipboard' }];

  return (
    <section className="wa-studio" aria-label="Nueva plantilla">
      <header className="wa-studio-head">
        <button type="button" className="btn secondary sm" onClick={onClose} disabled={busy}><Ui name="arrow-left" size={14} /> Plantillas</button>
        <div className="wa-studio-title"><span className="wa-eyebrow">NUEVA PLANTILLA</span><input aria-label="Nombre de la plantilla" placeholder="nombre_de_la_plantilla" value={form.name} maxLength={512} onChange={(e) => set({ name: toTemplateName(e.target.value) })} /></div>
      </header>

      <div className="wa-studio-body">
        <div className="wa-studio-main">
          <div className="wa-studio-card">
            <div className="wa-studio-card-head"><h4>Tipo de mensaje</h4><span className="wa-muted">Meta cobra distinto cada categoría</span></div>
            <div className="wa-cat-pick">
              {([['MARKETING', 'megaphone', 'Marketing', 'Promociones, novedades, ofertas e invitaciones.'], ['UTILITY', 'check-circle', 'Utilidad', 'Confirmaciones, avisos de pago, turnos y seguimiento de pedidos.']] as const).map(([k, icon, label, text]) => (
                <button type="button" key={k} className={form.category === k ? 'selected' : ''} aria-pressed={form.category === k} onClick={() => set({ category: k })}><Ui name={icon} size={18} /><b>{label}</b><span>{text}</span></button>
              ))}
            </div>
            <label className="wa-field"><span>Idioma</span><select className="input" value={form.language} onChange={e => set({ language: e.target.value })}><option value="es">Español</option><option value="es_AR">Español (Argentina)</option><option value="pt_BR">Portugués (Brasil)</option><option value="en_US">Inglés (EE. UU.)</option></select></label>
          </div>

          <div className="wa-studio-card">
            <div className="wa-studio-card-head"><h4>Encabezado</h4><span className="wa-muted">Opcional: lo primero que se ve</span></div>
            <div className="wa-seg" role="group" aria-label="Tipo de encabezado">
              {HEADER_OPTS.map(o => <button key={o.k} type="button" className={form.headerType === o.k ? 'active' : ''} disabled={uploading} onClick={() => set({ headerType: o.k, headerHandle: '', headerPreviewUrl: '' })}><Ui name={o.icon} size={14} /> {o.label}</button>)}
            </div>
            {form.headerType === 'TEXT' && <input className="input" aria-label="Texto del encabezado" placeholder="Título corto (hasta 60 caracteres)" maxLength={60} value={form.headerText} onChange={(e) => set({ headerText: e.target.value })} />}
            {isMedia && (
              <div className="wa-drop">
                <Ui name={form.headerType === 'IMAGE' ? 'image' : form.headerType === 'VIDEO' ? 'video' : 'clipboard'} size={22} />
                <div><strong>Archivo de ejemplo para Meta</strong><small>{form.headerType === 'IMAGE' ? 'JPG o PNG, hasta 5 MB.' : form.headerType === 'VIDEO' ? 'MP4, hasta 16 MB.' : 'PDF, hasta 16 MB.'} En cada campaña podés mandar otro archivo.{form.headerHandle ? ' ✓ Subido.' : ''}</small></div>
                <label className="btn secondary sm">{uploading ? 'Subiendo…' : form.headerHandle ? 'Cambiar' : 'Subir archivo'}<input type="file" hidden accept={accept} disabled={uploading} onChange={(e) => uploadHeader(e.target.files?.[0])} /></label>
              </div>
            )}
          </div>

          <div className="wa-studio-card">
            <div className="wa-studio-card-head"><h4>Mensaje</h4><span className="wa-muted">{form.bodyText.length}/1024</span></div>
            <div className="wa-editor-tools">
              <button type="button" onClick={addVariable} title="Agregar variable"><Ui name="plus" size={13} /> Variable</button>
              <button type="button" onClick={() => insertInBody('*', true)} title="Negrita"><b>N</b></button>
              <button type="button" onClick={() => insertInBody('_', true)} title="Cursiva"><i>C</i></button>
              <button type="button" onClick={() => insertInBody('~', true)} title="Tachado"><s>T</s></button>
              <button type="button" data-emoji-toggle aria-expanded={showEmojis} onClick={() => setShowEmojis(v => !v)} title="Emojis"><Ui name="smile" size={14} /></button>
            </div>
            {showEmojis && <EmojiPicker inline keepOpen onPick={(e: string) => insertInBody(e)} onClose={() => setShowEmojis(false)} />}
            <textarea aria-label="Cuerpo del mensaje" maxLength={1024} ref={bodyRef} className="input wa-body-input" rows={7} placeholder={'¡Hola {{1}}! En {{2}} tenemos precios desde {{3}}.\n\nTe esperamos.'} value={form.bodyText} onChange={(e) => set({ bodyText: e.target.value })} />
            {varIssue && <div className="wa-notice" role="status"><Ui name="alert" size={16} /><span>{varIssue}</span></div>}
            <small className="wa-muted">Las variables {'{{1}}'}, {'{{2}}'}… se completan con los datos de cada contacto al enviar la campaña.</small>
            <label className="wa-field"><span>Pie de página (opcional)</span><input className="input" placeholder="Ej.: Respondé BAJA para no recibir promociones" maxLength={60} value={form.footer} onChange={(e) => set({ footer: e.target.value })} /></label>
          </div>

          <div className="wa-studio-card">
            <div className="wa-studio-card-head"><h4>Botones</h4><span className="wa-muted">{form.buttons.length}/3</span></div>
            <div className="wa-seg">
              <button type="button" disabled={form.buttons.length >= 3} onClick={() => addButton('QUICK_REPLY')}><Ui name="reply" size={14} /> Respuesta rápida</button>
              <button type="button" disabled={form.buttons.length >= 3} onClick={() => addButton('URL')}><Ui name="external" size={14} /> Enlace</button>
              <button type="button" disabled={form.buttons.length >= 3} onClick={() => addButton('PHONE_NUMBER')}><Ui name="phone" size={14} /> Llamar</button>
            </div>
            {form.buttons.map((b, i) => (
              <div key={i} className="wa-btn-row">
                <span className="wa-camp-icon"><Ui name={b.type === 'URL' ? 'external' : b.type === 'PHONE_NUMBER' ? 'phone' : 'reply'} size={14} /></span>
                <input className="input" aria-label="Texto del botón" placeholder="Texto del botón" maxLength={25} value={b.text} onChange={(e) => updBtn(i, { text: e.target.value })} />
                {b.type === 'URL' && <input className="input" aria-label="Enlace" placeholder="https://tusitio.com/{{1}}" value={b.url || ''} onChange={(e) => updBtn(i, { url: e.target.value })} />}
                {b.type === 'PHONE_NUMBER' && <input className="input" aria-label="Teléfono" placeholder="595981123456" value={b.phone || ''} onChange={(e) => updBtn(i, { phone: e.target.value })} />}
                <button type="button" className="btn secondary sm" onClick={() => delBtn(i)} title="Quitar botón" aria-label="Quitar botón"><Ui name="x" size={14} /></button>
              </div>
            ))}
            {form.buttons.length === 0 && <small className="wa-muted">Las respuestas rápidas sirven como encuesta: lo que elige cada cliente queda en el detalle de la campaña.</small>}
          </div>

          <div className="wa-studio-card">
            <div className="wa-studio-card-head"><h4>Listo para Meta</h4><span className="wa-muted">{checks.filter(c => c.ok).length}/{checks.length}</span></div>
            <ul className="wa-checks">{checks.map(c => <li key={c.label} className={c.ok ? 'ok' : ''}><Ui name={c.ok ? 'check-circle' : 'x-circle'} size={15} /> {c.label}</li>)}</ul>
          </div>

          <div className="wa-studio-actions">
            <button type="button" className="btn secondary" disabled={busy || uploading} onClick={onClose}>Cancelar</button>
            <button type="button" className="btn wa-cta" disabled={!ready || busy || uploading} onClick={create}><Ui name="send" size={15} /> {busy ? 'Enviando…' : 'Enviar a aprobación'}</button>
          </div>
        </div>

        <aside className="wa-studio-side">
          <PhonePreview template={preview} values={[]} headerText="" media={{ previewUrl: form.headerPreviewUrl || undefined, filename: form.headerType === 'DOCUMENT' && form.headerHandle ? 'documento.pdf' : undefined }} businessName={businessName} />
          <p className="wa-muted wa-side-note">Así lo verán tus clientes. Meta la revisa en minutos y hasta 24 h.</p>
        </aside>
      </div>
    </section>
  );
}

function ReviewRow({ label, value, strong, tone }: { label: string; value: string; strong?: boolean; tone?: 'danger' }) {
  return (
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: '1px solid var(--border-color)' }}>
      <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>{label}</span>
      <span style={{ fontWeight: strong ? 700 : 500, color: tone === 'danger' ? 'var(--danger)' : 'var(--text-main, inherit)', fontVariantNumeric: 'tabular-nums' }}>{value}</span>
    </div>
  );
}

type StudioAccount = { displayPhone: string | null; verifiedName: string | null } | null;
type MediaState = { id?: string; link?: string; filename?: string; previewUrl?: string; mime?: string };

function Campanas({ campaigns, templates, connected, canManage, onChange, account, startWith = null, onStarted }: { campaigns: Campaign[]; templates: Template[]; connected: boolean; canManage: boolean; onChange: () => void; account: StudioAccount; startWith?: string | null; onStarted?: () => void }) {
  const { notify } = useAlerts();
  const approved = useMemo(() => templates.filter((t) => t.status === 'APPROVED'), [templates]);
  const [studio, setStudio] = useState(false);
  const [studioTemplate, setStudioTemplate] = useState<string | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('ALL');
  const [actionId, setActionId] = useState<string | null>(null);
  const topRef = useRef<HTMLDivElement | null>(null);
  const active = campaigns.filter(c => ['DRAFT', 'SENDING', 'PAUSED'].includes(c.status));
  const filtered = active.filter(c => (filter === 'ALL' || c.status === filter) && c.name.toLowerCase().includes(query.toLowerCase()));
  const totals = useMemo(() => ({
    sending: campaigns.filter(c => c.status === 'SENDING').length,
    sent: campaigns.reduce((n, c) => n + c.sentCount, 0),
    failed: campaigns.reduce((n, c) => n + c.failedCount, 0),
  }), [campaigns]);

  // El estudio reemplaza la lista en el mismo lugar (antes aparecía debajo y había que bajar a buscarlo).
  const openStudio = (templateId: string | null = null) => { setStudioTemplate(templateId); setStudio(true); requestAnimationFrame(() => topRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })); };
  useEffect(() => {
    if (!startWith) return;
    openStudio(approved.some(t => t.id === startWith) ? startWith : null);
    onStarted?.();
  }, [startWith]); // eslint-disable-line react-hooks/exhaustive-deps
  const campaignAction = async (campaign: Campaign, action: 'send' | 'pause') => {
    setActionId(campaign.id);
    try { await apiPost(`/api/org/wa-official/campaigns/${campaign.id}/${action}`, {}); onChange(); }
    catch (error) { notify(error instanceof Error ? error.message : 'No se pudo actualizar la campaña.', { tone: 'error' }); }
    finally { setActionId(null); }
  };

  if (studio) {
    return <div ref={topRef}><CampaignStudio approved={approved} account={account} canManage={canManage} initialTemplateId={studioTemplate} onClose={() => setStudio(false)} onCreated={() => { setStudio(false); onChange(); }} /></div>;
  }

  const canCreate = canManage && connected && approved.length > 0;
  return (
    <div ref={topRef} className="wa-camp-page">
      {detailId && <CampaignMessages key={detailId} id={detailId} onClose={() => setDetailId(null)} />}
      <section className="wa-camp-hero">
        <div className="wa-camp-hero-copy">
          <span className="wa-eyebrow">CAMPAÑAS · API OFICIAL</span>
          <h3>Llegá a tus clientes con mensajes que se abren.</h3>
          <p>Elegí una plantilla aprobada, cargá tu audiencia y mirá exactamente cómo llega antes de enviar. Se cobra por mensaje entregado desde tu billetera.</p>
          <div className="wa-hero-actions">
            <button type="button" className="btn wa-cta" disabled={!canCreate} onClick={() => openStudio()}><Ui name="plus" size={15} /> Nueva campaña</button>
            {!connected ? <span className="wa-muted">Conectá tu número primero.</span> : approved.length === 0 ? <span className="wa-muted">Necesitás una plantilla aprobada (pestaña Plantillas).</span> : null}
          </div>
          <div className="wa-camp-kpis">
            <div><strong>{totals.sending}</strong><span>En curso</span></div>
            <div><strong>{totals.sent.toLocaleString('es-PY')}</strong><span>Enviados</span></div>
            <div><strong>{approved.length}</strong><span>Plantillas listas</span></div>
          </div>
        </div>
        <CampaignIllustration />
      </section>

      <Panel title="Campañas activas">
        <div className="wa-toolbar"><input className="input" type="search" aria-label="Buscar campañas" placeholder="Buscar campaña…" value={query} onChange={e => setQuery(e.target.value)} /><select className="input" aria-label="Estado de campaña" value={filter} onChange={e => setFilter(e.target.value)}><option value="ALL">Todos los estados</option>{Object.entries(CAMP_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
        {active.length === 0 ? (
          <div className="wa-camp-empty">
            <Ui name="megaphone" size={22} />
            <div><strong>No hay campañas en curso</strong><span>Las campañas enviándose, pausadas o en borrador aparecen acá. Las terminadas están en Historial.</span></div>
            {canCreate && <button type="button" className="btn secondary" onClick={() => openStudio()}><Ui name="plus" size={14} /> Crear la primera</button>}
          </div>
        ) : (
          <div className="wa-camp-grid">
            {!filtered.length && <EmptyState title="Sin coincidencias" text="Probá con otro nombre o estado." />}
            {filtered.map((c) => {
              const total = c.totalCount || 1;
              const pct = Math.round((c.sentCount / total) * 100);
              const failPct = Math.round((c.failedCount / total) * 100);
              return (
                <article key={c.id} className="wa-camp-card">
                  <header>
                    <span className="wa-camp-icon"><Ui name="send" size={16} /></span>
                    <div className="wa-camp-title"><button type="button" onClick={() => setDetailId(c.id)}>{c.name}</button><small>{c.template?.name || ''}{c.category ? ` · ${CAT_LABEL[c.category] || c.category}` : ''}</small></div>
                    <Pill tone={c.status === 'FAILED' ? 'danger' : c.status === 'SENDING' ? 'success' : 'neutral'} dot={c.status === 'SENDING'}>{CAMP_LABEL[c.status] || c.status}</Pill>
                  </header>
                  <div className="wa-camp-progress" aria-label={`${pct}% enviado`}><span className="ok" style={{ width: `${pct}%` }} /><span className="ko" style={{ width: `${failPct}%` }} /></div>
                  <footer>
                    <span><b>{c.sentCount}</b>/{c.totalCount} enviados{c.failedCount ? <> · <b className="wa-danger">{c.failedCount}</b> con error</> : null}</span>
                    <span>{gs(c.costCharged)}</span>
                    {canManage && <button className="btn secondary sm" disabled={actionId === c.id} onClick={() => campaignAction(c, c.status === 'SENDING' ? 'pause' : 'send')}>{actionId === c.id ? 'Procesando…' : c.status === 'SENDING' ? 'Pausar' : c.status === 'PAUSED' ? 'Reanudar' : 'Iniciar'}</button>}
                  </footer>
                </article>
              );
            })}
          </div>
        )}
      </Panel>
    </div>
  );
}

// Ilustración del encabezado de campañas (SVG propio, se adapta a modo claro/oscuro).
function CampaignIllustration() {
  return (
    <svg className="wa-camp-art" viewBox="0 0 320 220" role="img" aria-label="Campaña de WhatsApp llegando a varios clientes">
      <defs>
        <linearGradient id="waArtG" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#25d366" /><stop offset="1" stopColor="#128c7e" /></linearGradient>
        <linearGradient id="waArtS" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#1f2c34" /><stop offset="1" stopColor="#111b21" /></linearGradient>
      </defs>
      <circle cx="160" cy="110" r="96" fill="url(#waArtG)" opacity=".10" />
      <circle cx="160" cy="110" r="66" fill="url(#waArtG)" opacity=".12" />
      <rect x="118" y="24" width="84" height="172" rx="16" fill="url(#waArtS)" stroke="#2a3942" strokeWidth="2" />
      <rect x="126" y="40" width="68" height="14" rx="4" fill="#202c33" />
      <circle cx="134" cy="47" r="4" fill="#25d366" />
      <rect x="142" y="44" width="34" height="6" rx="3" fill="#8696a0" opacity=".6" />
      <rect x="134" y="64" width="54" height="30" rx="7" fill="#005c4b" />
      <rect x="140" y="71" width="38" height="4" rx="2" fill="#e9edef" opacity=".8" />
      <rect x="140" y="80" width="28" height="4" rx="2" fill="#e9edef" opacity=".55" />
      <rect x="134" y="100" width="54" height="22" rx="7" fill="#005c4b" />
      <rect x="140" y="107" width="40" height="4" rx="2" fill="#e9edef" opacity=".7" />
      <rect x="134" y="128" width="54" height="12" rx="6" fill="#202c33" />
      <rect x="150" y="132" width="22" height="4" rx="2" fill="#53bdeb" />
      <g fill="#25d366">
        <circle cx="52" cy="62" r="18" opacity=".95" /><circle cx="268" cy="58" r="16" opacity=".85" /><circle cx="56" cy="166" r="15" opacity=".8" /><circle cx="266" cy="160" r="18" opacity=".95" />
      </g>
      <g fill="#fff" opacity=".9"><circle cx="52" cy="57" r="5" /><rect x="44" y="64" width="16" height="8" rx="4" /><circle cx="268" cy="53" r="4.5" /><rect x="261" y="60" width="14" height="7" rx="3.5" /><circle cx="56" cy="162" r="4" /><rect x="49" y="168" width="14" height="6" rx="3" /><circle cx="266" cy="155" r="5" /><rect x="258" y="162" width="16" height="8" rx="4" /></g>
      <g stroke="#25d366" strokeWidth="2" strokeDasharray="4 5" fill="none" opacity=".6"><path d="M118 80 C96 76 84 70 70 64" /><path d="M202 78 C224 72 238 66 252 60" /><path d="M118 140 C96 150 84 158 71 163" /><path d="M202 140 C226 150 238 156 248 158" /></g>
    </svg>
  );
}

const MEDIA_LABEL: Record<string, string> = { IMAGE: 'Imagen', VIDEO: 'Video', DOCUMENT: 'Documento', TEXT: 'Texto' };

// Estudio de campaña: pasos (Mensaje → Audiencia → Revisar) con la vista previa en un celular, todo en el mismo lugar.
function CampaignStudio({ approved, account, canManage, initialTemplateId = null, onClose, onCreated }: { approved: Template[]; account: StudioAccount; canManage: boolean; initialTemplateId?: string | null; onClose: () => void; onCreated: () => void }) {
  const { notify } = useAlerts();
  const requestKey = useRef(crypto.randomUUID());
  const submitting = useRef(false);
  const [step, setStep] = useState(1);
  const [form, setForm] = useState({ name: '', templateId: initialTemplateId || (approved.length === 1 ? approved[0].id : ''), recipients: '', optIn: false });
  const [media, setMedia] = useState<MediaState>({});
  const [headerText, setHeaderText] = useState('');
  const [buttonValues, setButtonValues] = useState<Record<string, string>>({});
  const [uploadingMedia, setUploadingMedia] = useState(false);
  const [estimate, setEstimate] = useState<{ unitPrice: number; total: number } | null>(null);
  const [balance, setBalance] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [source, setSource] = useState<'paste' | 'optin' | 'file'>('paste');
  const [optIns, setOptIns] = useState<{ phone: string; status: string }[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [optQuery, setOptQuery] = useState('');

  useEffect(() => { apiGet<{ balance: number }>('/api/org/wallet').then((w) => setBalance(w.balance)).catch(() => setBalance(null)); }, []);
  useEffect(() => () => { if (media.previewUrl) URL.revokeObjectURL(media.previewUrl); }, [media.previewUrl]);
  useEffect(() => {
    if (source !== 'optin' || optIns) return;
    apiGet<{ optIns: { phone: string; status: string }[] }>('/api/org/wa-official/opt-in').then(d => setOptIns(d.optIns.filter(o => o.status === 'OPTED_IN'))).catch(() => setOptIns([]));
  }, [source, optIns]);

  const template = approved.find((t) => t.id === form.templateId) || null;
  const varsCount = template?.variablesCount || 0;
  const header = template?.components?.find(c => c.type === 'HEADER');
  const buttons = template?.components?.find(c => c.type === 'BUTTONS')?.buttons || [];
  const needsMedia = Boolean(header?.format && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(header.format));
  const needsHeaderText = header?.format === 'TEXT' && Boolean(header.text?.includes('{{'));
  const mediaReady = Boolean(media.id) || /^https:\/\//.test(media.link || '');
  const optionsMissing = (needsMedia && !mediaReady) || (needsHeaderText && !headerText.trim()) || buttons.some((b, i) => b.type === 'URL' && b.url?.includes('{{') && !buttonValues[i]?.trim());
  const { recipients, invalid: invalidRecipients, duplicates } = useMemo(() => parseOfficialRecipients(form.recipients, varsCount), [form.recipients, varsCount]);
  const validRecipients = useMemo(() => recipients.filter(r => !invalidRecipients.includes(r)), [recipients, invalidRecipients]);
  const phones = useMemo(() => recipients.map((r) => r.phone), [recipients]);
  const sample = validRecipients[0]?.vars || [];

  useEffect(() => {
    if (!form.templateId || phones.length === 0) { setEstimate(null); return; }
    let alive = true;
    setEstimate(null);
    apiPost<{ unitPrice: number; total: number }>('/api/org/wa-official/campaigns/estimate', { templateId: form.templateId, count: phones.length }).then(value => { if (alive) setEstimate(value); }).catch(() => { if (alive) setEstimate(null); });
    return () => { alive = false; };
  }, [form.templateId, phones.length]);

  const pickTemplate = (id: string) => { setForm(f => ({ ...f, templateId: id })); setMedia({}); setHeaderText(''); setButtonValues({}); };
  const uploadMedia = async (file?: File) => {
    if (!file) return;
    setUploadingMedia(true);
    try {
      const fd = new FormData(); fd.append('file', file);
      const { media: up } = await apiUpload<{ media: { id: string; type: string; filename: string } }>('/api/org/wa-official/campaigns/media', fd);
      if (up.type !== header?.format) throw new Error('El archivo no coincide con el encabezado de la plantilla.');
      setMedia({ id: up.id, filename: up.filename, mime: file.type, previewUrl: URL.createObjectURL(file) });
    } catch (error) { notify(error instanceof Error ? error.message : 'No se pudo subir el archivo.', { tone: 'error' }); }
    finally { setUploadingMedia(false); }
  };
  const importFile = async (file?: File) => {
    if (!file) return;
    const text = await file.text();
    // Una fila por contacto: se quita una primera fila de títulos (si la primera celda no es un número).
    const rows = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (rows.length && !/\d{6,}/.test(rows[0].split(/[,;\t]/)[0] || '')) rows.shift();
    setForm(f => ({ ...f, recipients: rows.map(r => r.replace(/;|\t/g, ',')).join('\n') }));
    setSource('paste');
    notify(`Se cargaron ${rows.length} fila(s) del archivo.`, { tone: 'success' });
  };
  const addPicked = () => {
    const lines = [...picked].map(p => (varsCount > 0 ? `${p}, ${Array.from({ length: varsCount }, () => '').join(', ')}` : p));
    setForm(f => ({ ...f, recipients: [f.recipients.trim(), ...lines].filter(Boolean).join('\n') }));
    setPicked(new Set()); setSource('paste');
  };

  const create = async () => {
    if (submitting.current || !canManage || busy || uploadingMedia || optionsMissing || !estimate || invalidRecipients.length || !recipients.length) return;
    if (!form.optIn) { notify('Confirmá que los contactos aceptaron recibir mensajes (opt-in).', { tone: 'error' }); return; }
    submitting.current = true;
    setBusy(true);
    try {
      await apiPost('/api/org/wa-official/opt-in', { phones, source: 'campaña' });
      const options = { media: { id: media.id, link: media.id ? undefined : media.link, filename: media.filename }, headerText, buttonValues };
      await apiPost('/api/org/wa-official/campaigns', { requestKey: requestKey.current, name: form.name || 'Campaña', templateId: form.templateId, recipients, options, startNow: true });
      notify('Campaña iniciada 🚀 Se descuenta de tu billetera por mensaje.', { tone: 'success' });
      onCreated();
    } catch (e) { notify(e instanceof ApiError ? e.message : 'No se pudo crear la campaña.', { tone: 'error' }); }
    finally { setBusy(false); submitting.current = false; }
  };

  const steps = [{ n: 1, label: 'Mensaje', hint: 'Plantilla y contenido' }, { n: 2, label: 'Audiencia', hint: 'A quién le llega' }, { n: 3, label: 'Revisar y enviar', hint: 'Costo y confirmación' }];
  const canNext = step === 1 ? Boolean(form.templateId) && !optionsMissing && !uploadingMedia : phones.length > 0 && form.optIn && invalidRecipients.length === 0;
  const short = balance !== null && estimate ? Math.max(0, estimate.total - balance) : 0;
  const coverage = balance !== null && estimate && estimate.total > 0 ? Math.min(100, Math.round((balance / estimate.total) * 100)) : 100;
  const optFiltered = (optIns || []).filter(o => o.phone.includes(optQuery.replace(/\D/g, '')));

  return (
    <section className="wa-studio" aria-label="Nueva campaña">
      <header className="wa-studio-head">
        <button type="button" className="btn secondary sm" onClick={onClose} disabled={busy}><Ui name="arrow-left" size={14} /> Campañas</button>
        <div className="wa-studio-title"><span className="wa-eyebrow">NUEVA CAMPAÑA</span><input aria-label="Nombre de la campaña" placeholder="Nombre de la campaña (ej. Promo de verano)" value={form.name} maxLength={120} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} /></div>
      </header>

      <ol className="wa-stepper">
        {steps.map((s) => (
          <li key={s.n} className={step === s.n ? 'current' : step > s.n ? 'done' : ''}>
            <button type="button" disabled={s.n > step} onClick={() => setStep(s.n)}><span className="dot">{step > s.n ? <Ui name="check" size={14} /> : s.n}</span><span className="txt"><b>{s.label}</b><small>{s.hint}</small></span></button>
          </li>
        ))}
      </ol>

      <div className="wa-studio-body">
        <div className="wa-studio-main">
          {step === 1 && (
            <>
              <div className="wa-studio-card">
                <div className="wa-studio-card-head"><h4>Elegí la plantilla</h4><span className="wa-muted">{approved.length} aprobada(s) por Meta</span></div>
                <div className="wa-tpl-grid">
                  {approved.map((t) => {
                    const h = t.components?.find(c => c.type === 'HEADER');
                    const btns = t.components?.find(c => c.type === 'BUTTONS')?.buttons || [];
                    return (
                      <button type="button" key={t.id} className={`wa-tpl-card ${form.templateId === t.id ? 'selected' : ''}`} aria-pressed={form.templateId === t.id} onClick={() => pickTemplate(t.id)} disabled={uploadingMedia}>
                        <span className="wa-tpl-top"><Pill tone="neutral">{CAT_LABEL[t.category] || t.category}</Pill>{form.templateId === t.id && <span className="wa-tpl-check"><Ui name="check" size={13} /></span>}</span>
                        <strong>{t.name}</strong>
                        <span className="wa-tpl-body">{t.bodyText}</span>
                        <span className="wa-tpl-meta">{h?.format && h.format !== 'TEXT' ? <span><Ui name={h.format === 'IMAGE' ? 'image' : h.format === 'VIDEO' ? 'video' : 'note'} size={12} /> {MEDIA_LABEL[h.format]}</span> : null}{t.variablesCount ? <span>{t.variablesCount} variable(s)</span> : null}{btns.length ? <span>{btns.length} botón(es)</span> : null}<span>{t.language}</span></span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {template && (needsMedia || needsHeaderText || buttons.some(b => b.type === 'URL' && b.url?.includes('{{'))) && (
                <div className="wa-studio-card">
                  <div className="wa-studio-card-head"><h4>Completá el contenido</h4><span className="wa-muted">Lo que cambia en cada envío</span></div>
                  {needsMedia && (
                    <div className="wa-drop">
                      <Ui name={header?.format === 'IMAGE' ? 'image' : header?.format === 'VIDEO' ? 'video' : 'note'} size={22} />
                      <div><strong>{header?.format === 'IMAGE' ? 'Imagen del encabezado' : header?.format === 'VIDEO' ? 'Video del encabezado' : 'Documento del encabezado'}</strong><small>{header?.format === 'IMAGE' ? 'JPG o PNG, hasta 5 MB' : header?.format === 'VIDEO' ? 'MP4 o 3GP, hasta 16 MB' : 'PDF, hasta 16 MB'}{media.id ? ` · listo: ${media.filename}` : ''}</small></div>
                      <label className="btn secondary sm">{uploadingMedia ? 'Subiendo a Meta…' : media.id ? 'Cambiar archivo' : 'Subir archivo'}<input type="file" hidden disabled={uploadingMedia} accept={header?.format === 'IMAGE' ? 'image/jpeg,image/png' : header?.format === 'VIDEO' ? 'video/mp4,video/3gpp' : 'application/pdf'} onChange={e => uploadMedia(e.target.files?.[0])} /></label>
                    </div>
                  )}
                  {needsMedia && !media.id && <input className="input" type="url" aria-label="URL pública del archivo" placeholder="…o pegá la URL pública HTTPS del archivo" value={media.link || ''} disabled={uploadingMedia} onChange={e => setMedia({ link: e.target.value })} />}
                  {needsHeaderText && <label className="wa-field"><span>Variable del encabezado</span><input className="input" maxLength={60} value={headerText} onChange={e => setHeaderText(e.target.value)} placeholder={header?.text || ''} /></label>}
                  {buttons.map((b, i) => b.type === 'URL' && b.url?.includes('{{') ? <label key={i} className="wa-field"><span>Enlace del botón “{b.text}”</span><input className="input" value={buttonValues[i] || ''} onChange={e => setButtonValues(v => ({ ...v, [i]: e.target.value }))} /><small className="wa-muted">{b.url.replace('{{1}}', buttonValues[i] || '…')}</small></label> : null)}
                </div>
              )}
            </>
          )}

          {step === 2 && (
            <div className="wa-studio-card">
              <div className="wa-studio-card-head"><h4>¿A quién le llega?</h4><span className="wa-muted">Solo contactos que aceptaron recibir tus mensajes</span></div>
              <div className="wa-seg" role="tablist" aria-label="Origen de los contactos">
                {([['paste', 'clipboard', 'Pegar lista'], ['optin', 'users', 'Mis contactos con consentimiento'], ['file', 'download', 'Importar CSV']] as const).map(([k, icon, label]) => (
                  <button key={k} type="button" role="tab" aria-selected={source === k} className={source === k ? 'active' : ''} onClick={() => setSource(k)}><Ui name={icon} size={14} /> {label}</button>
                ))}
              </div>
              {source === 'paste' && (
                <>
                  {varsCount > 0 && <div className="wa-hint">Esta plantilla tiene <b>{varsCount}</b> variable(s). Una línea por contacto: <code>número, valor1{varsCount > 1 ? ', valor2…' : ''}</code>. Reemplazan {'{{1}}'}{varsCount > 1 ? ', {{2}}…' : ''} del mensaje.</div>}
                  <textarea aria-label="Destinatarios y variables" className="input wa-recipients" rows={8} placeholder={varsCount > 0 ? '595981123456, Juan, 20%\n595971654321, María, 15%' : 'Pegá los números como vengan: uno por línea, con comas o espacios.\n595981123456\n595971654321'} value={form.recipients} onChange={(e) => setForm((f) => ({ ...f, recipients: e.target.value }))} />
                </>
              )}
              {source === 'optin' && (
                <div className="wa-optin-pick">
                  {!optIns ? <LoadingRows rows={3} /> : optIns.length === 0 ? <EmptyState icon={<Ui name="users" size={20} />} title="Todavía no hay consentimientos" text="Se registran solos al enviar campañas o cuando un cliente te escribe." /> : (
                    <>
                      <div className="wa-toolbar"><input className="input" type="search" placeholder="Buscar número…" value={optQuery} onChange={e => setOptQuery(e.target.value)} /><button type="button" className="btn secondary sm" onClick={() => setPicked(new Set(optFiltered.map(o => o.phone)))}>Seleccionar {optFiltered.length}</button>{picked.size > 0 && <button type="button" className="btn sm" onClick={addPicked}><Ui name="plus" size={13} /> Agregar {picked.size}</button>}</div>
                      <div className="wa-optin-list">{optFiltered.slice(0, 300).map(o => <label key={o.phone}><input type="checkbox" checked={picked.has(o.phone)} onChange={() => setPicked(p => { const n = new Set(p); if (n.has(o.phone)) n.delete(o.phone); else n.add(o.phone); return n; })} /> +{o.phone}</label>)}</div>
                      {varsCount > 0 && <small className="wa-muted">Después completá las {varsCount} variable(s) de cada contacto en “Pegar lista”.</small>}
                    </>
                  )}
                </div>
              )}
              {source === 'file' && (
                <div className="wa-drop">
                  <Ui name="download" size={22} />
                  <div><strong>Archivo CSV o TXT</strong><small>Una fila por contacto: número{varsCount > 0 ? `, y las ${varsCount} variable(s)` : ''}. Exportado de Excel o Google Sheets.</small></div>
                  <label className="btn secondary sm">Elegir archivo<input type="file" hidden accept=".csv,.txt,text/csv,text/plain" onChange={e => importFile(e.target.files?.[0])} /></label>
                </div>
              )}
              <div className="wa-chips">
                <span className="ok"><b>{validRecipients.length}</b> válidos</span>
                {duplicates > 0 && <span className="warn"><b>{duplicates}</b> duplicados quitados</span>}
                {invalidRecipients.length > 0 && <span className="bad"><b>{invalidRecipients.length}</b> con error</span>}
              </div>
              {invalidRecipients.length > 0 && <div className="wa-notice" role="alert">Revisá {invalidRecipients.length} línea(s): el número con código de país (ej. 595981123456){varsCount ? ` y exactamente ${varsCount} variable(s) sin vacíos` : ''}. Ej.: <code>{invalidRecipients[0].phone || '(vacío)'}</code></div>}
              <label className={`wa-consent ${form.optIn ? 'on' : ''}`}>
                <input type="checkbox" checked={form.optIn} onChange={(e) => setForm((f) => ({ ...f, optIn: e.target.checked }))} />
                <Ui name="shield" size={18} />
                <span><b>Estos contactos aceptaron recibir mis mensajes.</b> Enviar sin consentimiento hace que Meta baje la calidad del número y lo bloquee.</span>
              </label>
            </div>
          )}

          {step === 3 && (
            <div className="wa-studio-card">
              <div className="wa-studio-card-head"><h4>Revisá antes de enviar</h4><span className="wa-muted">Se cobra por mensaje desde tu billetera</span></div>
              <div className="wa-review-tiles">
                <div><Ui name="users" size={16} /><strong>{phones.length.toLocaleString('es-PY')}</strong><span>Contactos</span></div>
                <div><Ui name="tag" size={16} /><strong>{estimate ? gs(estimate.unitPrice) : '—'}</strong><span>Por mensaje · {CAT_LABEL[template?.category || ''] || template?.category}</span></div>
                <div className="accent"><Ui name="chart" size={16} /><strong>{estimate ? gs(estimate.total) : '—'}</strong><span>Costo total estimado</span></div>
              </div>
              {balance !== null && (
                <div className={`wa-balance ${short ? 'short' : ''}`}>
                  <div className="wa-balance-row"><span>Tu saldo</span><b>{gs(balance)}</b></div>
                  <div className="wa-balance-bar"><span style={{ width: `${coverage}%` }} /></div>
                  <small>{short ? `Te faltan ${gs(short)}: se envía hasta donde alcance y la campaña se pausa. Recargá en Billetera.` : 'El saldo alcanza para toda la campaña.'}</small>
                </div>
              )}
              {!estimate && <div className="wa-notice" role="status">Calculando el costo… Si no aparece, volvé al paso anterior y reintentá.</div>}
              <ul className="wa-review-list">
                <li><span>Campaña</span><b>{form.name || 'Campaña'}</b></li>
                <li><span>Plantilla</span><b>{template?.name}</b></li>
                {needsMedia && <li><span>Archivo</span><b>{media.filename || media.link || '—'}</b></li>}
                {buttons.length > 0 && <li><span>Botones</span><b>{buttons.map(b => b.text).join(' · ')}</b></li>}
                <li><span>Consentimiento</span><b>{form.optIn ? 'Confirmado' : 'Falta confirmar'}</b></li>
              </ul>
            </div>
          )}

          <div className="wa-studio-actions">
            <button type="button" className="btn secondary" disabled={busy} onClick={() => (step === 1 ? onClose() : setStep((s) => s - 1))}>{step === 1 ? 'Cancelar' : <><Ui name="arrow-left" size={14} /> Atrás</>}</button>
            {step < 3
              ? <button type="button" className="btn wa-cta" disabled={!canNext} onClick={() => setStep((s) => s + 1)}>Siguiente <Ui name="arrow-right" size={14} /></button>
              : <button type="button" className="btn wa-cta" disabled={busy || uploadingMedia || optionsMissing || !canManage || !estimate || !form.optIn || invalidRecipients.length > 0 || !form.templateId || phones.length === 0} onClick={create}><Ui name="send" size={15} /> {busy ? 'Enviando…' : `Enviar a ${phones.length.toLocaleString('es-PY')} contacto(s)`}</button>}
          </div>
        </div>

        <aside className="wa-studio-side">
          <PhonePreview template={template} values={sample} headerText={headerText} media={media} businessName={account?.verifiedName || 'Tu empresa'} />
          <p className="wa-muted wa-side-note">{template ? (sample.length ? 'Vista previa con los datos del primer contacto.' : 'Así lo ve tu cliente. Las variables se completan con los datos de cada contacto.') : 'Elegí una plantilla para ver cómo llega.'}</p>
        </aside>
      </div>
    </section>
  );
}

// Vista previa realista: un celular con el chat de WhatsApp de la empresa y el mensaje de la plantilla.
function PhonePreview({ template, values, headerText, media, businessName }: { template: Template | null; values: string[]; headerText: string; media: MediaState; businessName: string }) {
  const header = template?.components?.find(c => c.type === 'HEADER');
  const footer = template?.components?.find(c => c.type === 'FOOTER');
  const buttons = template?.components?.find(c => c.type === 'BUTTONS')?.buttons || [];
  const fill = (text: string, vals: string[]) => text.split(/(\{\{\s*\d+\s*\}\})/g).map((p, i) => {
    const m = /\{\{\s*(\d+)\s*\}\}/.exec(p);
    if (!m) return <span key={i}>{p}</span>;
    const v = vals[Number(m[1]) - 1];
    return v ? <b key={i}>{v}</b> : <span key={i} className="wa-var">{p}</span>;
  });
  const time = new Date().toLocaleTimeString('es-PY', { hour: '2-digit', minute: '2-digit' });
  const mediaSrc = media.previewUrl || (/^https:\/\//.test(media.link || '') ? media.link : undefined);
  return (
    <div className="wa-phone" aria-label="Vista previa en WhatsApp">
      <div className="wa-phone-notch" />
      <div className="wa-phone-bar">
        <Ui name="arrow-left" size={14} />
        <span className="wa-phone-avatar">{businessName.slice(0, 1).toUpperCase()}</span>
        <div><strong>{businessName} <span className="wa-verified" title="Cuenta de empresa">✓</span></strong><small>Cuenta de empresa</small></div>
      </div>
      <div className="wa-phone-chat">
        <span className="wa-phone-day">HOY</span>
        {template ? (
          <div className="wa-phone-msg">
            {header?.format === 'IMAGE' && (mediaSrc ? <img src={mediaSrc} alt="Imagen del encabezado" /> : <div className="wa-phone-media"><Ui name="image" size={26} /><span>Imagen</span></div>)}
            {header?.format === 'VIDEO' && (media.previewUrl ? <video src={media.previewUrl} muted /> : <div className="wa-phone-media"><Ui name="play" size={26} /><span>Video</span></div>)}
            {header?.format === 'DOCUMENT' && <div className="wa-phone-doc"><span>PDF</span><b>{media.filename || 'documento.pdf'}</b></div>}
            {header?.format === 'TEXT' && header.text && <div className="wa-phone-htext">{fill(header.text, headerText ? [headerText] : [])}</div>}
            <div className="wa-phone-text">{fill(template.bodyText, values)}</div>
            {footer?.text && <div className="wa-phone-foot">{footer.text}</div>}
            <div className="wa-phone-time">{time}</div>
            {buttons.length > 0 && <div className="wa-phone-btns">{buttons.map((b, i) => <span key={i}><Ui name={b.type === 'URL' ? 'external' : b.type === 'PHONE_NUMBER' ? 'phone' : 'reply'} size={13} /> {b.text}</span>)}</div>}
          </div>
        ) : <div className="wa-phone-empty"><Ui name="sparkles" size={22} /><span>Tu mensaje aparece acá</span></div>}
      </div>
      <div className="wa-phone-input"><span>Mensaje</span><i><Ui name="mic" size={14} /></i></div>
    </div>
  );
}

function OptInContacts() {
  const [rows, setRows] = useState<{ id: string; phone: string; status: string; source: string; consentAt: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [query, setQuery] = useState('');
  const load = useCallback(async () => {
    setLoading(true); setError(false);
    try { const data = await apiGet<{ optIns: typeof rows }>('/api/org/wa-official/opt-in'); setRows(data.optIns); }
    catch { setError(true); } finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const filtered = rows.filter(r => `${r.phone} ${r.source}`.toLowerCase().includes(query.toLowerCase()));
  return <Panel title="Contactos y consentimiento" actions={<button className="btn secondary" disabled={loading} onClick={load}>Actualizar</button>}>
    <p className="wa-muted">Últimos 500 registros de consentimiento. El consentimiento de nuevos destinatarios se confirma al preparar una campaña.</p>
    <div className="wa-toolbar"><input type="search" className="input" aria-label="Buscar contactos" placeholder="Buscar número u origen…" value={query} onChange={e => setQuery(e.target.value)} /></div>
    {loading ? <LoadingRows rows={3} /> : error ? <div role="alert" className="wa-notice">No se pudieron cargar los contactos. Usá Actualizar para reintentar.</div> : !filtered.length ? <EmptyState icon={<Ui name="users" size={24} />} title={query ? 'Sin coincidencias' : 'Sin consentimientos registrados'} /> : <div className="table-wrap"><table className="data"><thead><tr><th>Número</th><th>Consentimiento</th><th>Origen</th><th>Fecha</th></tr></thead><tbody>{filtered.map(r => <tr key={r.id}><td>{r.phone}</td><td><Pill tone={r.status === 'OPTED_IN' ? 'success' : 'warning'}>{r.status === 'OPTED_IN' ? 'Aceptado' : 'Retirado'}</Pill></td><td>{r.source || '—'}</td><td>{new Date(r.consentAt).toLocaleString('es-PY')}</td></tr>)}</tbody></table></div>}
  </Panel>;
}

type CampaignDetail = { campaign: Campaign; messages: { id: string; phone: string; status: string; errorMessage?: string; costCharged: number; replies?: { id: string; text: string; receivedAt: string }[] }[] };
function CampaignMessages({ id, onClose }: { id: string; onClose: () => void }) {
  const [data, setData] = useState<CampaignDetail | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    setLoading(true); setError(false);
    try { setData(await apiGet<CampaignDetail>(`/api/org/wa-official/campaigns/${encodeURIComponent(id)}`)); }
    catch { setError(true); } finally { setLoading(false); }
  }, [id]);
  useEffect(() => { void load(); }, [load]);
  const labels: Record<string, string> = { QUEUED: 'En cola', SENT: 'Enviado', DELIVERED: 'Entregado', READ: 'Leído', FAILED: 'Fallido', PROCESSING: 'Procesando', UNKNOWN: 'Por verificar' };
  return <Panel title={data?.campaign.name || 'Detalle de campaña'} actions={<div className="wa-actions"><button className="btn secondary" disabled={loading} onClick={load}>Actualizar detalle</button><button className="btn secondary" onClick={onClose}>Cerrar</button></div>}>
    <div className="wa-actions">{Object.entries((data?.messages || []).flatMap(m => m.replies?.slice(0, 1) || []).reduce<Record<string, number>>((totals, reply) => ({ ...totals, [reply.text]: (totals[reply.text] || 0) + 1 }), {})).map(([answer, count]) => <Pill key={answer} tone="success">{answer}: {count}</Pill>)}</div><p className="wa-muted">Respuestas más recientes por destinatario dentro de los primeros 1.000 mensajes. Los estados de entrega y lectura corresponden a los eventos recibidos de Meta.</p>
    {loading ? <LoadingRows rows={3} /> : error ? <div role="alert" className="wa-notice">No se pudo cargar el detalle. Volvé a actualizar.</div> : <div className="table-wrap"><table className="data"><thead><tr><th>Destinatario</th><th>Estado</th><th>Costo</th><th>Detalle del error</th><th>Respuestas</th></tr></thead><tbody>{data?.messages.map(m => <tr key={m.id}><td>{m.phone}</td><td><Pill tone={m.status === 'FAILED' ? 'danger' : ['READ', 'DELIVERED'].includes(m.status) ? 'success' : 'neutral'}>{labels[m.status] || m.status}</Pill></td><td>{gs(m.costCharged)}</td><td>{m.errorMessage || '—'}</td><td>{m.replies?.length ? m.replies.map(r => <div key={r.id}><strong>{r.text}</strong><small className="wa-muted"> · {new Date(r.receivedAt).toLocaleString('es-PY')}</small></div>) : '—'}</td></tr>)}{!data?.messages.length && <tr><td colSpan={5}>Sin mensajes registrados.</td></tr>}</tbody></table></div>}
  </Panel>;
}

function Historial({ connected }: { connected: boolean }) {
  const { notify } = useAlerts();
  const [rows, setRows] = useState<Campaign[]>([]);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState('ALL');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [loading, setLoading] = useState(true);
  const [detailId, setDetailId] = useState<string | null>(null);
  const take = 15;

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), take: String(take) });
      if (q.trim()) params.set('q', q.trim());
      if (status !== 'ALL') params.set('status', status);
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      const data = await apiGet<{ campaigns: Campaign[]; total: number; pages: number }>(`/api/org/wa-official/campaigns?${params.toString()}`);
      setRows(data.campaigns); setTotal(data.total); setPages(data.pages);
    } catch { notify('No se pudo cargar el historial.', { tone: 'error' }); }
    finally { setLoading(false); }
  }, [page, q, status, from, to, notify]);

  useEffect(() => { void load(); }, [load]);

  if (!connected) return <Panel title="Historial de campañas"><EmptyState icon={<Ui name="whatsapp" size={22} />} title="Conectá tu número primero" /></Panel>;

  const setFilter = (fn: () => void) => { fn(); setPage(1); };

  return (
    <>
      {detailId && <CampaignMessages key={detailId} id={detailId} onClose={() => setDetailId(null)} />}
      <Panel title="Historial de campañas" actions={<button type="button" className="btn secondary" onClick={() => void load()} disabled={loading}><Ui name="refresh" size={14} /> Actualizar</button>}>
        <div className="wa-toolbar" style={{ flexWrap: 'wrap', gap: 8 }}>
          <input className="input" type="search" aria-label="Buscar campaña" placeholder="Buscar por nombre…" value={q} onChange={e => setFilter(() => setQ(e.target.value))} style={{ minWidth: 150 }} />
          <select className="input" aria-label="Estado" value={status} onChange={e => setFilter(() => setStatus(e.target.value))}><option value="ALL">Todos los estados</option>{Object.entries(CAMP_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <label style={{ fontSize: 12, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>Desde <input className="input" type="date" value={from} onChange={e => setFilter(() => setFrom(e.target.value))} /></label>
          <label style={{ fontSize: 12, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 4 }}>Hasta <input className="input" type="date" value={to} onChange={e => setFilter(() => setTo(e.target.value))} /></label>
          {(q || status !== 'ALL' || from || to) && <button type="button" className="btn secondary" onClick={() => setFilter(() => { setQ(''); setStatus('ALL'); setFrom(''); setTo(''); })}>Limpiar</button>}
        </div>
        {loading ? <LoadingRows rows={5} /> : rows.length === 0 ? <EmptyState icon={<Ui name="clock" size={22} />} title="Sin campañas" text="No hay campañas con esos filtros." /> : (
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Campaña</th><th>Plantilla</th><th>Estado</th><th>Enviados</th><th style={{ textAlign: 'right' }}>Gastado</th><th>Fecha</th><th></th></tr></thead>
              <tbody>
                {rows.map(c => (
                  <tr key={c.id}>
                    <td><b>{c.name}</b></td>
                    <td>{c.template?.name || '—'}</td>
                    <td><Pill tone={c.status === 'COMPLETED' ? 'success' : c.status === 'FAILED' ? 'danger' : 'neutral'}>{CAMP_LABEL[c.status] || c.status}</Pill></td>
                    <td style={{ fontVariantNumeric: 'tabular-nums' }}>{c.sentCount}/{c.totalCount}{c.failedCount ? ` · ${c.failedCount} err` : ''}</td>
                    <td style={{ textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{gs(c.costCharged)}</td>
                    <td className="time">{new Date(c.createdAt).toLocaleString('es-PY', { dateStyle: 'short', timeStyle: 'short' })}</td>
                    <td><button type="button" className="btn secondary sm" onClick={() => setDetailId(c.id)}>Ver <Ui name="arrow-right" size={13} /></button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pages > 1 && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginTop: 12, flexWrap: 'wrap', gap: 8 }}>
            <span style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>{total} campaña(s) · página {page} de {pages}</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <button type="button" className="btn secondary sm" disabled={page <= 1 || loading} onClick={() => setPage(p => Math.max(1, p - 1))}>← Anterior</button>
              <button type="button" className="btn secondary sm" disabled={page >= pages || loading} onClick={() => setPage(p => Math.min(pages, p + 1))}>Siguiente →</button>
            </div>
          </div>
        )}
      </Panel>
    </>
  );
}
