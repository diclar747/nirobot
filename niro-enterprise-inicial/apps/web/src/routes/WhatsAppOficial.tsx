import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { apiGet, apiPost, apiUpload, ApiError } from '../lib/api';
import { getSocket } from '../lib/socket';
import { useAuth } from '../context/AuthContext';
import { useAlerts } from '../context/AlertContext';
import { PageHeader, PageShell, Panel, StatCard, StatGrid, Pill, EmptyState, LoadingRows } from '../components/PageKit';
import { EmojiPicker } from '../components/EmojiPicker';
import { loadMetaSdk, launchMetaCoexistence } from '../lib/metaSignup';
import { Ui } from '../components/Ui';
import { Link } from 'react-router-dom';
import '../styles/whatsapp-oficial.css';
import { parseOfficialRecipients } from '../lib/waOfficialRecipients';

const gs = (v: number) => `Gs. ${Math.round(v).toLocaleString('es-PY')}`;

type Account = { id: string; wabaId: string; phoneNumberId: string; displayPhone: string | null; verifiedName: string | null; qualityRating: string | null; messagingLimit: string | null; status: string; connectedAt: string; isCoexistence?: boolean | null; platformType?: string | null; lastVerifiedAt?: string | null } | null;
type MetaCfg = { appId: string; configId: string; graphVersion: string; embeddedReady: boolean; webhookConfigured: boolean; billingMode: string };
type Status = { connectionError?: string | null; configured: boolean; meta?: MetaCfg; account: Account; counts: { templates: number; campaigns: number; optIns: number } };

type Template = { id: string; name: string; language: string; category: string; status: string; bodyText: string; variablesCount: number; createdAt: string; rejectionReason?: string; components?: { type: string; format?: string; text?: string; buttons?: { type: string; text: string; url?: string }[] }[] };
type Campaign = { id: string; name: string; status: string; category: string | null; unitPrice: number; totalCount: number; sentCount: number; failedCount: number; costCharged: number; createdAt: string; template?: { name: string; category: string } };

type Tab = 'resumen' | 'plantillas' | 'campanas' | 'contactos';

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
            <div className="wa-account"><Ui name="whatsapp" size={30} /><Pill tone={connected ? 'success' : 'warning'} dot>{connected ? 'Número conectado' : 'Conexión pendiente'}</Pill><strong>{account?.displayPhone || 'Tu próximo canal de atención'}</strong><span>{account?.verifiedName || 'WhatsApp Business'}</span></div>
          </section>
          <StatGrid>
            <StatCard label="Enviados" value={sent.toLocaleString('es-PY')} tone="success" icon={<Ui name="send" size={17} />} hint="Últimas 100 campañas" />
            <StatCard label="Plantillas aprobadas" value={approvedCount} hint={`${status?.counts.templates ?? 0} plantillas en total`} icon={<Ui name="file" size={17} />} />
            <StatCard label="Contactos con opt-in" value={status?.counts.optIns ?? 0} hint="Consentimiento registrado" icon={<Ui name="users" size={17} />} />
            <StatCard label="Inversión en campañas" value={gs(spent)} hint="Últimas 100 campañas" icon={<Ui name="chart" size={17} />} />
          </StatGrid>

          <nav className="wa-tabs" aria-label="Secciones de WhatsApp Oficial">
            {(['resumen', 'plantillas', 'campanas', 'contactos'] as Tab[]).map((t) => (
              <button key={t} type="button" aria-current={tab === t ? 'page' : undefined} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
                {t === 'resumen' ? 'Resumen' : t === 'plantillas' ? `Plantillas (${templates.length})` : t === 'campanas' ? 'Campañas' : 'Contactos'}
              </button>
            ))}
          </nav>

          {tab === 'resumen' && <div className="wa-overview"><Panel title="Prepará tu próxima campaña"><div className="wa-checklist">{[{ title: 'Conectá tu número', text: 'Vinculá tu cuenta de WhatsApp Business.', done: connected, target: 'resumen' }, { title: 'Aprobá una plantilla', text: 'Prepará el mensaje que recibirán tus contactos.', done: approvedCount > 0, target: 'plantillas' }, { title: 'Revisá tu audiencia', text: 'Trabajá con contactos que dieron su consentimiento.', done: (status?.counts.optIns || 0) > 0, target: 'contactos' }].map((item, i) => <button key={item.title} onClick={() => setTab(item.target as Tab)}><span className={item.done ? 'done' : ''}>{item.done ? '✓' : i + 1}</span><div><strong>{item.title}</strong><small>{item.text}</small></div><Ui name="arrow-right" size={16} /></button>)}</div></Panel><Panel title="Salud del canal"><ReviewRow label="Calidad del número" value={account?.qualityRating ? qualityLabel(account.qualityRating) : 'Sin datos'} /><ReviewRow label="Campañas en curso" value={String(campaigns.filter(c => c.status === 'SENDING').length)} /><ReviewRow label="Campañas pausadas" value={String(campaigns.filter(c => c.status === 'PAUSED').length)} /><ReviewRow label="Envíos con error (últimas 100 campañas)" value={String(failed)} tone={failed ? 'danger' : undefined} /></Panel></div>}
          {tab === 'contactos' && <OptInContacts />}
          {tab === 'resumen' && <Resumen status={status} canManage={canManage} onChange={load} />}
          {tab === 'plantillas' && <Plantillas templates={templates} connected={connected} canManage={canManage} onChange={load} />}
          {tab === 'campanas' && <Campanas campaigns={campaigns} templates={templates} connected={connected} canManage={canManage} onChange={load} />}
        </>
      )}
    </div></PageShell>
  );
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
    const signup = launchMetaCoexistence(status.meta.configId);
    activeSignup.current = signup;
    signup.result.then(info => apiPost('/api/org/wa-official/connect', { ...info, coexistence: true }))
      .then(() => { notify('Número conectado. Conservá tu WhatsApp Business en el celular.', { tone: 'success' }); onChange(); })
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

// Vista previa rica de la plantilla como mensaje de WhatsApp (encabezado + cuerpo + pie + botones).
function TemplatePreview({ f }: { f: TForm }) {
  const parts = f.bodyText.split(/(\{\{\s*\d+\s*\}\})/g);
  const now = new Date().toLocaleTimeString('es-PY', { hour: '2-digit', minute: '2-digit' });
  const btnIcon = (b: Btn) => (b.type === 'URL' ? '🔗' : b.type === 'PHONE_NUMBER' ? '📞' : '↩️');
  return (
    <div style={{ background: '#0b141a', backgroundImage: 'radial-gradient(rgba(255,255,255,.035) 1px, transparent 1px)', backgroundSize: '18px 18px', borderRadius: 14, padding: 18 }}>
      <div style={{ maxWidth: 320, marginLeft: 'auto' }}>
        <div style={{ background: '#005c4b', color: '#e9edef', borderRadius: '10px 10px 2px 10px', padding: 6, boxShadow: '0 1px 1px rgba(0,0,0,.2)' }}>
          {f.headerType === 'IMAGE' && f.headerPreviewUrl && <img src={f.headerPreviewUrl} alt="" style={{ width: '100%', borderRadius: 7, display: 'block', marginBottom: 5, maxHeight: 180, objectFit: 'cover' }} />}
          {f.headerType === 'VIDEO' && f.headerPreviewUrl && <div style={{ background: '#000', borderRadius: 7, marginBottom: 5, aspectRatio: '16/9', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#fff', fontSize: 22 }}>▶</div>}
          {f.headerType === 'DOCUMENT' && f.headerHandle && <div style={{ background: 'rgba(255,255,255,.12)', borderRadius: 7, marginBottom: 5, padding: '10px 12px', fontSize: 12.5 }}>📄 Documento adjunto</div>}
          <div style={{ padding: '2px 4px 4px', fontSize: 13.5, lineHeight: 1.42, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {f.headerType === 'TEXT' && f.headerText && <div style={{ fontWeight: 700, marginBottom: 3 }}>{f.headerText}</div>}
            {f.bodyText ? parts.map((p, i) => /\{\{/.test(p) ? <span key={i} style={{ background: 'rgba(255,255,255,.18)', borderRadius: 4, padding: '0 3px', fontWeight: 600 }}>{p}</span> : <span key={i}>{p}</span>) : <span style={{ opacity: .5 }}>Escribí el cuerpo del mensaje…</span>}
            {f.footer && <div style={{ fontSize: 11.5, color: 'rgba(233,237,239,.6)', marginTop: 6 }}>{f.footer}</div>}
            <div style={{ textAlign: 'right', fontSize: 10.5, color: 'rgba(233,237,239,.55)', marginTop: 3 }}>{now} <span style={{ color: '#53bdeb' }}>✓✓</span></div>
          </div>
        </div>
        {f.buttons.length > 0 && (
          <div style={{ marginTop: 3, display: 'flex', flexDirection: 'column', gap: 2 }}>
            {f.buttons.map((b, i) => (
              <div key={i} style={{ background: '#1f2c34', color: '#53bdeb', borderRadius: 8, padding: '9px', textAlign: 'center', fontSize: 13, fontWeight: 500 }}>{btnIcon(b)} {b.text || 'Botón'}</div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Plantillas({ templates, connected, canManage, onChange }: { templates: Template[]; connected: boolean; canManage: boolean; onChange: () => void }) {
  const { notify } = useAlerts();
  const [form, setForm] = useState<TForm>(EMPTY_TFORM);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [showEmojis, setShowEmojis] = useState(false);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('ALL');
  const filtered = templates.filter(t => (filter === 'ALL' || t.status === filter) && `${t.name} ${t.bodyText}`.toLowerCase().includes(query.toLowerCase()));
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const set = (patch: Partial<TForm>) => setForm((f) => ({ ...f, ...patch }));

  const insertInBody = (text: string) => {
    const ta = bodyRef.current;
    const pos = ta ? ta.selectionStart : form.bodyText.length;
    const next = form.bodyText.slice(0, pos) + text + form.bodyText.slice(pos);
    set({ bodyText: next });
    setTimeout(() => { if (ta) { ta.focus(); ta.selectionStart = ta.selectionEnd = pos + text.length; } }, 0);
  };
  const addVariable = () => { const n = Math.max(0, ...Array.from(form.bodyText.matchAll(/\{\{\s*(\d+)\s*\}\}/g), m => Number(m[1]))) + 1; insertInBody(`{{${n}}}`); };

  const uploadHeader = async (file: File | undefined) => {
    if (!file) return;
    setUploading(true);
    try {
      const fd = new FormData(); fd.append('file', file);
      const res = await apiUpload<{ handle: string }>('/api/org/wa-official/templates/media', fd);
      set({ headerHandle: res.handle, headerPreviewUrl: URL.createObjectURL(file) });
      notify('Archivo subido.', { tone: 'success' });
    } catch (e) { notify(e instanceof ApiError ? e.message : 'No se pudo subir el archivo.', { tone: 'error' }); }
    finally { setUploading(false); }
  };

  const addButton = (type: Btn['type']) => { if (form.buttons.length >= 3) return; set({ buttons: [...form.buttons, { type, text: '' }] }); };
  const updBtn = (i: number, patch: Partial<Btn>) => set({ buttons: form.buttons.map((b, idx) => (idx === i ? { ...b, ...patch } : b)) });
  const delBtn = (i: number) => set({ buttons: form.buttons.filter((_, idx) => idx !== i) });

  const mediaMissing = ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(form.headerType) && !form.headerHandle;

  const create = async () => {
    if (mediaMissing) { notify('Subí el archivo del encabezado.', { tone: 'error' }); return; }
    setBusy(true);
    try {
      const header = form.headerType === 'NONE' ? undefined
        : form.headerType === 'TEXT' ? { format: 'TEXT', text: form.headerText }
          : { format: form.headerType, mediaHandle: form.headerHandle };
      await apiPost('/api/org/wa-official/templates', { language: form.language, name: form.name, category: form.category, bodyText: form.bodyText, footer: form.footer || undefined, header, buttons: form.buttons });
      notify('Plantilla enviada a aprobación de Meta.', { tone: 'success' });
      setForm(EMPTY_TFORM); setCreating(false); onChange();
    } catch (e) { notify(e instanceof ApiError ? e.message : 'No se pudo crear la plantilla.', { tone: 'error' }); }
    finally { setBusy(false); }
  };

  const accept = form.headerType === 'IMAGE' ? 'image/jpeg,image/png' : form.headerType === 'VIDEO' ? 'video/mp4,video/3gpp' : 'application/pdf';

  return (
    <>
      <Panel title="Plantillas" actions={canManage && connected ? (
        <>
          <button type="button" className="btn secondary" onClick={() => apiPost('/api/org/wa-official/templates/sync', {}).then(onChange).catch((e) => notify(e instanceof ApiError ? e.message : 'No se pudo actualizar. Intentá de nuevo.', { tone: 'error' }))}><Ui name="refresh" size={14} /> Sincronizar</button>
          <button type="button" className="btn" onClick={() => setCreating((v) => !v)}><Ui name="plus" size={14} /> Nueva plantilla</button>
        </>
      ) : undefined}>
        <div className="wa-toolbar"><input className="input" type="search" aria-label="Buscar plantillas" placeholder="Buscar por nombre o mensaje…" value={query} onChange={e => setQuery(e.target.value)} /><select className="input" aria-label="Estado de plantilla" value={filter} onChange={e => setFilter(e.target.value)}><option value="ALL">Todos los estados</option>{Object.entries(TPL_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
        {!connected ? <EmptyState icon={<Ui name="whatsapp" size={22} />} title="Conectá tu número primero" text="Las plantillas se crean sobre tu número conectado." />
          : templates.length === 0 ? <EmptyState icon={<Ui name="file" size={22} />} title="Sin plantillas todavía" text="Creá una plantilla y mandala a aprobar a Meta (se aprueba una vez y la reusás en muchas campañas)." />
            : (
              <div className="table-wrap">
                <table className="data">
                  <thead><tr><th>Nombre</th><th>Tipo</th><th>Estado</th><th>Texto</th></tr></thead>
                  <tbody>
                    {!filtered.length && <tr><td colSpan={4}>No hay plantillas que coincidan con tu búsqueda.</td></tr>}
                    {filtered.map((t) => (
                      <tr key={t.id}>
                        <td><b>{t.name}</b></td>
                        <td>{CAT_LABEL[t.category] || t.category}</td>
                        <td><Pill tone={TPL_TONE[t.status] || 'neutral'}>{TPL_LABEL[t.status] || t.status}</Pill>{t.rejectionReason && <small className="wa-muted">{t.rejectionReason}</small>}</td>
                        <td className="text"><span className="clamp">{t.bodyText}</span></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
      </Panel>

      {creating && (
        <Panel title="Nueva plantilla">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: 20, alignItems: 'start' }}>
            {/* Editor */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <input className="input" aria-label="Nombre (ej. promo_octubre)" placeholder="Nombre (ej. promo_octubre)" value={form.name} onChange={(e) => set({ name: e.target.value })} />
              <select aria-label="Categoría de plantilla" className="input" value={form.category} onChange={(e) => set({ category: e.target.value })}>
                <option value="MARKETING">Marketing (promos)</option>
                <option value="UTILITY">Utilidad (avisos, confirmaciones)</option>

              </select>

              <select className="input" aria-label="Idioma de plantilla" value={form.language} onChange={e => set({ language: e.target.value })}><option value="es">Español</option><option value="es_AR">Español (Argentina)</option><option value="pt_BR">Portugués (Brasil)</option><option value="en_US">Inglés (EE. UU.)</option></select>
              <button className="btn secondary" onClick={() => set({ bodyText: '¡Hola! Queremos conocer tu opinión. ¿Cómo fue tu experiencia con nosotros?', buttons: [{ type: 'QUICK_REPLY', text: 'Excelente' }, { type: 'QUICK_REPLY', text: 'Buena' }, { type: 'QUICK_REPLY', text: 'Necesito ayuda' }] })}>Usar ejemplo de encuesta con opciones</button>
              <p className="wa-muted">Encuestas mediante respuestas rápidas: las respuestas se guardan en el detalle de la campaña. Los enlaces pueden ser fijos o terminar en {'{{1}}'} para personalizarlos.</p>
              {/* Encabezado */}
              <div>
                <label style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Encabezado</label>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '6px 0' }}>
                  {(['NONE', 'TEXT', 'IMAGE', 'VIDEO', 'DOCUMENT'] as HeaderType[]).map((h) => (
                    <button key={h} type="button" className={`btn ${form.headerType === h ? '' : 'secondary'} sm`} disabled={uploading} onClick={() => set({ headerType: h, headerHandle: '', headerPreviewUrl: '' })} style={{ fontSize: 12 }}>
                      {h === 'NONE' ? 'Ninguno' : h === 'TEXT' ? 'Texto' : h === 'IMAGE' ? 'Imagen' : h === 'VIDEO' ? 'Video' : 'Documento'}
                    </button>
                  ))}
                </div>
                {form.headerType === 'TEXT' && <input className="input" aria-label="Texto del encabezado (máx. 60)" placeholder="Texto del encabezado (máx. 60)" maxLength={60} value={form.headerText} onChange={(e) => set({ headerText: e.target.value })} />}
                {['IMAGE', 'VIDEO', 'DOCUMENT'].includes(form.headerType) && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <input type="file" accept={accept} onChange={(e) => uploadHeader(e.target.files?.[0])} disabled={uploading} style={{ fontSize: 12.5 }} />
                    {uploading && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>subiendo…</span>}
                    {form.headerHandle && !uploading && <span style={{ fontSize: 12, color: 'var(--success)' }}>✓ listo</span>}
                  </div>
                )}
              </div>

              {/* Cuerpo */}
              <div>
                <label style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Cuerpo del mensaje</label>
                <textarea aria-label="Cuerpo del mensaje" maxLength={1024} ref={bodyRef} className="input" rows={5} style={{ marginTop: 6 }} placeholder={'¡Hola {{1}}! En {{2}} tenemos precios desde {{3}}.'} value={form.bodyText} onChange={(e) => set({ bodyText: e.target.value })} />
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 6, alignItems: 'center' }}>
                  <button type="button" className="btn secondary sm" onClick={addVariable} style={{ fontSize: 12 }}>+ Variable</button>
                  <button className="btn secondary sm" data-emoji-toggle aria-expanded={showEmojis} onClick={() => setShowEmojis(v => !v)}>Emojis</button>
                  {showEmojis && <EmojiPicker inline keepOpen onPick={insertInBody} onClose={() => setShowEmojis(false)} />}

                </div>
              </div>

              {/* Pie */}
              <input className="input" aria-label="Pie de página (opcional, máx. 60)" placeholder="Pie de página (opcional, máx. 60)" maxLength={60} value={form.footer} onChange={(e) => set({ footer: e.target.value })} />

              {/* Botones */}
              <div>
                <label style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>Botones (hasta 3)</label>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '6px 0' }}>
                  <button type="button" className="btn secondary sm" disabled={form.buttons.length >= 3} onClick={() => addButton('URL')} style={{ fontSize: 12 }}>🔗 URL</button>
                  <button type="button" className="btn secondary sm" disabled={form.buttons.length >= 3} onClick={() => addButton('PHONE_NUMBER')} style={{ fontSize: 12 }}>📞 Llamar</button>
                  <button type="button" className="btn secondary sm" disabled={form.buttons.length >= 3} onClick={() => addButton('QUICK_REPLY')} style={{ fontSize: 12 }}>↩️ Respuesta</button>
                </div>
                {form.buttons.map((b, i) => (
                  <div key={i} style={{ display: 'flex', gap: 6, marginBottom: 6, alignItems: 'center' }}>
                    <input className="input" style={{ flex: 1 }} aria-label="Texto del botón" placeholder="Texto del botón" maxLength={25} value={b.text} onChange={(e) => updBtn(i, { text: e.target.value })} />
                    {b.type === 'URL' && <input className="input" style={{ flex: 1.4 }} aria-label="https://…" placeholder="https://…" value={b.url || ''} onChange={(e) => updBtn(i, { url: e.target.value })} />}
                    {b.type === 'PHONE_NUMBER' && <input className="input" style={{ flex: 1.4 }} aria-label="595981…" placeholder="595981…" value={b.phone || ''} onChange={(e) => updBtn(i, { phone: e.target.value })} />}
                    <button type="button" className="btn secondary sm" onClick={() => delBtn(i)} title="Quitar"><Ui name="x" size={14} /></button>
                  </div>
                ))}
              </div>

              <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>Meta revisa la plantilla (minutos a 24 h). Las variables no pueden ir solas ni al principio/final: rodealas de texto fijo.</div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="btn" disabled={busy || uploading || !form.name || form.bodyText.length < 3 || mediaMissing} onClick={create}><Ui name="send" size={15} /> {busy ? 'Enviando…' : 'Enviar a aprobación'}</button>
                <button type="button" className="btn secondary" disabled={busy || uploading} onClick={() => { setForm(EMPTY_TFORM); setCreating(false); }}>Cancelar</button>
              </div>
            </div>

            {/* Preview */}
            <div style={{ position: 'sticky', top: 12 }}>
              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: .5 }}>Vista previa</div>
              <TemplatePreview f={form} />
            </div>
          </div>
        </Panel>
      )}
    </>
  );
}

// Vista previa del mensaje como burbuja de WhatsApp (resalta las variables {{1}}).
function WaBubble({ text }: { text: string }) {
  const parts = text.split(/(\{\{\s*\d+\s*\}\})/g);
  const now = new Date().toLocaleTimeString('es-PY', { hour: '2-digit', minute: '2-digit' });
  return (
    <div style={{ background: '#0b141a', backgroundImage: 'radial-gradient(rgba(255,255,255,.035) 1px, transparent 1px)', backgroundSize: '18px 18px', borderRadius: 14, padding: 18, display: 'flex' }}>
      <div style={{ marginLeft: 'auto', maxWidth: 320, background: '#005c4b', color: '#e9edef', borderRadius: '10px 10px 2px 10px', padding: '7px 10px 5px', fontSize: 13.5, lineHeight: 1.42, whiteSpace: 'pre-wrap', wordBreak: 'break-word', boxShadow: '0 1px 1px rgba(0,0,0,.2)' }}>
        {text ? parts.map((p, i) => /\{\{/.test(p) ? <span key={i} style={{ background: 'rgba(255,255,255,.18)', borderRadius: 4, padding: '0 3px', fontWeight: 600 }}>{p}</span> : <span key={i}>{p}</span>) : <span style={{ opacity: .5 }}>Elegí una plantilla para ver la vista previa…</span>}
        <div style={{ textAlign: 'right', fontSize: 10.5, color: 'rgba(233,237,239,.55)', marginTop: 3 }}>{now} <span style={{ color: '#53bdeb' }}>✓✓</span></div>
      </div>
    </div>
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

function Campanas({ campaigns, templates, connected, canManage, onChange }: { campaigns: Campaign[]; templates: Template[]; connected: boolean; canManage: boolean; onChange: () => void }) {
  const { notify } = useAlerts();
  const approved = useMemo(() => templates.filter((t) => t.status === 'APPROVED'), [templates]);
  const requestKey = useRef('');
  const submitting = useRef(false);
  const [wizard, setWizard] = useState(false);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('ALL');
  const filtered = campaigns.filter(c => (filter === 'ALL' || c.status === filter) && c.name.toLowerCase().includes(query.toLowerCase()));
  const [step, setStep] = useState(1);
  const [form, setForm] = useState({ name: '', templateId: '', recipients: '', optIn: false });
  const [options, setOptions] = useState<{ media: { id?: string; link?: string; filename?: string }; headerText: string; buttonValues: Record<string, string> }>({ media: {}, headerText: '', buttonValues: {} });
  const [uploadingMedia, setUploadingMedia] = useState(false);
  const [actionId, setActionId] = useState<string | null>(null);
  const [estimate, setEstimate] = useState<{ unitPrice: number; total: number } | null>(null);
  const [balance, setBalance] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const template = approved.find((t) => t.id === form.templateId) || null;
  const varsCount = template?.variablesCount || 0;
  const header = template?.components?.find(c => c.type === 'HEADER');
  const buttons = template?.components?.find(c => c.type === 'BUTTONS')?.buttons || [];
  const needsMedia = Boolean(header?.format && ['IMAGE', 'VIDEO', 'DOCUMENT'].includes(header.format));
  const needsHeaderText = header?.format === 'TEXT' && header.text?.includes('{{');
  const optionsMissing = (needsMedia && !options.media.id && !/^https:\/\//.test(options.media.link || '')) || (needsHeaderText && !options.headerText.trim()) || buttons.some((b, i) => b.type === 'URL' && b.url?.includes('{{') && !options.buttonValues[i]?.trim());
  const uploadMedia = async (file?: File) => {
    if (!file) return;
    setUploadingMedia(true);
    try {
      const fd = new FormData(); fd.append('file', file);
      const { media } = await apiUpload<{ media: { id: string; type: string; filename: string } }>('/api/org/wa-official/campaigns/media', fd);
      if (media.type !== header?.format) throw new Error('El archivo no coincide con el encabezado de la plantilla.');
      setOptions(o => ({ ...o, media }));
    } catch (error) { notify(error instanceof Error ? error.message : 'No se pudo subir el archivo.', { tone: 'error' }); }
    finally { setUploadingMedia(false); }
  };
  const campaignAction = async (campaign: Campaign, action: 'send' | 'pause') => {
    setActionId(campaign.id);
    try { await apiPost(`/api/org/wa-official/campaigns/${campaign.id}/${action}`, {}); onChange(); }
    catch (error) { notify(error instanceof Error ? error.message : 'No se pudo actualizar la campaña.', { tone: 'error' }); }
    finally { setActionId(null); }
  };
  // Cada línea: número, valor1, valor2… (los valores rellenan {{1}}, {{2}}… de la plantilla).
  const { recipients, invalid: invalidRecipients, duplicates } = useMemo(() => parseOfficialRecipients(form.recipients, varsCount), [form.recipients, varsCount]);
  const phones = useMemo(() => recipients.map((r) => r.phone), [recipients]);

  useEffect(() => {
    if (!form.templateId || phones.length === 0) { setEstimate(null); return; }
    let active = true;
    setEstimate(null);
    apiPost<{ unitPrice: number; total: number }>('/api/org/wa-official/campaigns/estimate', { templateId: form.templateId, count: phones.length }).then(value => { if (active) setEstimate(value); }).catch(() => { if (active) setEstimate(null); });
    return () => { active = false; };
  }, [form.templateId, phones.length]);

  const openWizard = () => { requestKey.current = crypto.randomUUID(); setOptions({ media: {}, headerText: '', buttonValues: {} }); setBalance(null); setEstimate(null); setForm({ name: '', templateId: '', recipients: '', optIn: false }); setStep(1); setWizard(true); apiGet<{ balance: number }>('/api/org/wallet').then((w) => setBalance(w.balance)).catch(() => setBalance(null)); };

  const create = async () => {
    if (submitting.current || !canManage || busy || uploadingMedia || optionsMissing || !estimate || invalidRecipients.length || !recipients.length) return;
    if (!form.optIn) { notify('Confirmá que los contactos aceptaron recibir mensajes (opt-in).', { tone: 'error' }); return; }
    submitting.current = true;
    setBusy(true);
    try {
      await apiPost('/api/org/wa-official/opt-in', { phones, source: 'campaña' });
      await apiPost('/api/org/wa-official/campaigns', { requestKey: requestKey.current, name: form.name || 'Campaña', templateId: form.templateId, recipients, options, startNow: true });
      notify('Campaña iniciada 🚀 Se descuenta de tu billetera por mensaje.', { tone: 'success' });
      setWizard(false); onChange();
    } catch (e) { notify(e instanceof ApiError ? e.message : 'No se pudo crear la campaña.', { tone: 'error' }); }
    finally { setBusy(false); submitting.current = false; }
  };

  const steps = ['Mensaje', 'Contactos', 'Revisar'];
  const grid2 = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 240px), 1fr))', gap: 18, alignItems: 'start' } as const;

  return (
    <>
      {detailId && <CampaignMessages key={detailId} id={detailId} onClose={() => setDetailId(null)} />}
      <Panel title="Campañas" actions={canManage && connected ? <button type="button" className="btn" disabled={approved.length === 0} onClick={openWizard}><Ui name="plus" size={14} /> Nueva campaña</button> : undefined}>
        <div className="wa-toolbar"><input className="input" type="search" aria-label="Buscar campañas" placeholder="Buscar campaña…" value={query} onChange={e => setQuery(e.target.value)} /><select className="input" aria-label="Estado de campaña" value={filter} onChange={e => setFilter(e.target.value)}><option value="ALL">Todos los estados</option>{Object.entries(CAMP_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></div>
        {!connected ? <EmptyState icon={<Ui name="whatsapp" size={22} />} title="Conectá tu número primero" />
          : approved.length === 0 ? <EmptyState icon={<Ui name="file" size={22} />} title="Necesitás una plantilla aprobada" text="Creá y aprobá una plantilla en la pestaña Plantillas antes de hacer campañas." />
            : campaigns.length === 0 ? <EmptyState icon={<Ui name="send" size={22} />} title="Sin campañas todavía" text="Creá tu primera campaña con una plantilla aprobada y contactos con opt-in." action={canManage ? <button type="button" className="btn" onClick={openWizard}><Ui name="plus" size={14} /> Nueva campaña</button> : undefined} />
              : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {!filtered.length && <EmptyState title="Sin coincidencias" text="Probá con otro nombre o estado." />}
                  {filtered.map((c) => {
                    const total = c.totalCount || 1;
                    const pct = Math.round((c.sentCount / total) * 100);
                    const failPct = Math.round((c.failedCount / total) * 100);
                    return (
                      <div key={c.id} style={{ border: '1px solid var(--border-color)', borderRadius: 12, padding: '12px 14px', background: 'var(--bg-surface)' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <button className="btn secondary" onClick={() => setDetailId(c.id)}>{c.name} <Ui name="arrow-right" size={14} /></button>
                            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>{c.template?.name || ''}{c.category ? ` · ${CAT_LABEL[c.category] || c.category}` : ''}</div>
                          </div>
                          {canManage && ['DRAFT', 'PAUSED', 'SENDING'].includes(c.status) && <button className="btn secondary" disabled={actionId === c.id} onClick={() => campaignAction(c, c.status === 'SENDING' ? 'pause' : 'send')}>{actionId === c.id ? 'Procesando…' : c.status === 'SENDING' ? 'Pausar' : c.status === 'PAUSED' ? 'Reanudar' : 'Iniciar'}</button>}
                          <Pill tone={c.status === 'COMPLETED' ? 'success' : c.status === 'FAILED' ? 'danger' : 'neutral'} dot={c.status === 'SENDING'}>{CAMP_LABEL[c.status] || c.status}</Pill>
                          <div style={{ fontVariantNumeric: 'tabular-nums', fontSize: 13, color: 'var(--text-muted)' }}>{gs(c.costCharged)}</div>
                        </div>
                        <div className="progress" style={{ marginTop: 10 }}><span className="ok" style={{ width: `${pct}%` }} /><span className="ko" style={{ width: `${failPct}%` }} /></div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, fontSize: 12, color: 'var(--text-muted)' }}>
                          <span>{c.sentCount}/{c.totalCount} enviados{c.failedCount ? ` · ${c.failedCount} con error` : ''}</span>
                          <span>{new Date(c.createdAt).toLocaleDateString('es-PY')}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
      </Panel>

      {wizard && (
        <Panel title="Nueva campaña">
          <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
            {steps.map((s, i) => (
              <div key={s} style={{ flex: 1, textAlign: 'center', padding: '8px 4px', borderRadius: 8, fontSize: 12.5, fontWeight: 600, background: 'var(--bg-surface-2)', color: step === i + 1 ? 'var(--primary)' : step > i + 1 ? 'var(--success)' : 'var(--text-muted)', border: step === i + 1 ? '1px solid var(--primary)' : '1px solid transparent' }}>
                {step > i + 1 ? '✓ ' : `${i + 1}. `}{s}
              </div>
            ))}
          </div>

          {step === 1 && (
            <div style={grid2}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                <input className="input" aria-label="Nombre de la campaña (ej. Promo octubre)" placeholder="Nombre de la campaña (ej. Promo octubre)" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} />
                <select aria-label="Plantilla aprobada" className="input" value={form.templateId} disabled={uploadingMedia} onChange={(e) => { setForm((f) => ({ ...f, templateId: e.target.value })); setOptions({ media: {}, headerText: '', buttonValues: {} }); }}>
                  <option value="">Elegí una plantilla aprobada…</option>
                  {approved.map((t) => <option key={t.id} value={t.id}>{t.name} · {CAT_LABEL[t.category] || t.category}</option>)}
                </select>
                {needsMedia && <div className="wa-media-input"><label htmlFor="campaign-media">{header?.format === 'IMAGE' ? 'Imagen JPG/PNG (hasta 5 MB)' : header?.format === 'VIDEO' ? 'Video MP4/3GP (hasta 16 MB)' : 'Documento PDF (hasta 16 MB)'}</label><input id="campaign-media" type="file" disabled={uploadingMedia} accept={header?.format === 'IMAGE' ? 'image/jpeg,image/png' : header?.format === 'VIDEO' ? 'video/mp4,video/3gpp' : 'application/pdf'} onChange={e => uploadMedia(e.target.files?.[0])} /><span className="wa-muted">{uploadingMedia ? 'Subiendo a Meta…' : options.media.id ? `Archivo listo: ${options.media.filename}` : 'Subí el archivo que recibirán los destinatarios.'}</span><input className="input" type="url" aria-label="URL pública del archivo" placeholder="O URL pública HTTPS del archivo" value={options.media.link || ''} disabled={uploadingMedia} onChange={e => setOptions(o => ({ ...o, media: { link: e.target.value } }))} /></div>}
                {needsHeaderText && <input className="input" aria-label="Variable del encabezado" placeholder="Valor de la variable del encabezado" maxLength={60} value={options.headerText} onChange={e => setOptions(o => ({ ...o, headerText: e.target.value }))} />}
                {buttons.map((b, i) => b.type === 'URL' && b.url?.includes('{{') ? <label key={i} className="wa-media-input">Valor del enlace: {b.text}<input className="input" value={options.buttonValues[i] || ''} onChange={e => setOptions(o => ({ ...o, buttonValues: { ...o.buttonValues, [i]: e.target.value } }))} /><small className="wa-muted">{b.url.replace('{{1}}', options.buttonValues[i] || '…')}</small></label> : null)}
                {template && <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Categoría: <b>{CAT_LABEL[template.category] || template.category}</b>{template.variablesCount ? ` · ${template.variablesCount} variable(s)` : ''}</div>}
              </div>
              <div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: .5 }}>Vista previa</div>
                <WaBubble text={template?.bodyText || ''} />
              </div>
            </div>
          )}

          {step === 2 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, maxWidth: 640 }}>
              {varsCount > 0 && (
                <div style={{ background: 'var(--bg-surface-2)', borderRadius: 10, padding: '10px 14px', fontSize: 12.5, color: 'var(--text-muted)' }}>
                  Esta plantilla tiene <b style={{ color: 'var(--text-main, inherit)' }}>{varsCount}</b> variable(s). En cada línea: <b>número, valor1{varsCount > 1 ? ', valor2…' : ''}</b> (separados por coma). Reemplazan {'{{1}}'}{varsCount > 1 ? ', {{2}}…' : ''} de tu mensaje.
                </div>
              )}
              <textarea aria-label="Destinatarios y variables" className="input" rows={7} placeholder={varsCount > 0 ? '595981123456, Juan, 20%\n595971654321, María, 15%' : 'Números, uno por línea (con código de país).\nEj:\n595981123456\n595971654321'} value={form.recipients} onChange={(e) => setForm((f) => ({ ...f, recipients: e.target.value }))} />
              <div style={{ fontSize: 13, color: 'var(--text-muted)' }}><b style={{ color: 'var(--text-main, inherit)' }}>{phones.length}</b> contacto(s) único(s) detectado(s).</div>
              {invalidRecipients.length > 0 && <div className="wa-notice" role="alert">Corregí {invalidRecipients.length} línea(s): número con código de país (7–15 dígitos) y exactamente {varsCount} variable(s) no vacía(s).</div>}
              {duplicates > 0 && <p className="wa-muted">Se quitaron {duplicates} número(s) duplicado(s); se usará la última línea de cada número.</p>}
              <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 13 }}>
                <input type="checkbox" checked={form.optIn} onChange={(e) => setForm((f) => ({ ...f, optIn: e.target.checked }))} style={{ marginTop: 3 }} />
                <span>Confirmo que estos contactos <b>aceptaron</b> recibir mis mensajes (opt-in). Enviar sin consentimiento hace que Meta baje la calidad y bloquee el número.</span>
              </label>
            </div>
          )}

          {step === 3 && (
            <div style={grid2}>
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                <ReviewRow label="Campaña" value={form.name || 'Campaña'} />
                <ReviewRow label="Plantilla" value={`${template?.name || ''} (${CAT_LABEL[template?.category || ''] || template?.category || ''})`} />
                <ReviewRow label="Contactos" value={`${phones.length}`} />
                {needsMedia && <ReviewRow label="Archivo" value={options.media.filename || options.media.link || 'Archivo en Meta'} />}
                {buttons.length > 0 && <ReviewRow label="Opciones" value={buttons.map(b => b.text).join(' · ')} />}
                <ReviewRow label="Precio por mensaje" value={estimate ? gs(estimate.unitPrice) : '—'} />
                <ReviewRow label="Costo total estimado" value={estimate ? gs(estimate.total) : '—'} strong />
                {!estimate && <div className="wa-notice" role="status">Esperando una estimación de costo. Si no aparece, volvé atrás y reintentá.</div>}
                {balance !== null && <ReviewRow label="Tu saldo" value={gs(balance)} tone={estimate && estimate.total > balance ? 'danger' : undefined} />}
                {balance !== null && estimate && estimate.total > balance && <div style={{ fontSize: 12.5, color: 'var(--danger)', marginTop: 8 }}>⚠️ El saldo no alcanza para toda la campaña; se envía hasta donde dé y se pausa. Recargá en Billetera.</div>}
              </div>
              <div>
                <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginBottom: 6, textTransform: 'uppercase', letterSpacing: .5 }}>Vista previa</div>
                <WaBubble text={template?.bodyText || ''} />
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: 8, marginTop: 18, justifyContent: 'space-between' }}>
            <button type="button" className="btn secondary" disabled={busy} onClick={() => (step === 1 ? setWizard(false) : setStep((s) => s - 1))}>{step === 1 ? 'Cancelar' : '← Atrás'}</button>
            {step < 3
              ? <button type="button" className="btn" disabled={(step === 1 && (!form.templateId || optionsMissing || uploadingMedia)) || (step === 2 && (phones.length === 0 || !form.optIn || invalidRecipients.length > 0))} onClick={() => setStep((s) => s + 1)}>Siguiente →</button>
              : <button type="button" className="btn" disabled={busy || uploadingMedia || optionsMissing || !canManage || !estimate || !form.optIn || invalidRecipients.length > 0 || !form.templateId || phones.length === 0} onClick={create}><Ui name="send" size={15} /> {busy ? 'Enviando…' : 'Enviar campaña'}</button>}
          </div>
        </Panel>
      )}
    </>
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
