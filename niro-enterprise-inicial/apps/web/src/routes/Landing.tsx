import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { APP_THEMES, type AppTheme } from '../context/ThemeContext';
import { ApiError, api, apiGet, apiPost } from '../lib/api';
import { getReferral } from '../lib/referral';
import { Logo } from '../components/Logo';
import { NiroMascot } from '../components/NiroMascot';
import { GoogleSignInButton } from '../components/GoogleSignInButton';
import type { CurrentUser } from '../types';
import '../styles/landing.css';

// Página de entrada de niro.com.py (también /login): como WhatsApp Web, lo primero es el QR para entrar.
// Debajo, en texto, todo lo que hace el sistema; al pie, los menús (módulos, socios, demostración).
// Sin capturas pesadas ni cifras inventadas: planes y % de socios salen de la base.

type LoginMode = 'qr' | 'agent';
type QrStatus = 'disconnected' | 'connecting' | 'qr' | 'connected';
interface QrPayload { flowId: string; status: QrStatus; qr: string | null; phone: string | null; lastError?: string | null; setupRequired: boolean; organizationName?: string | null }
interface PublicPlan { id: string; name: string; priceGs: number; modules: 'whatsapp' | 'social' | 'combined'; description?: string | null; maxAgents?: number; maxLines?: number; features?: string[]; popular?: boolean }
interface SiteData { plans: PublicPlan[]; trialHours: number; partner: { rate: number; holdDays: number; minPayoutGs: number; renewals: boolean } | null }

// WhatsApp de atención de Niro (botón flotante).
const SUPPORT_WA = 'https://wa.me/595994854167?text=' + encodeURIComponent('Hola, quiero saber más sobre Niro');

const PARTNER_WA = 'https://wa.me/595994854167?text=' + encodeURIComponent('Quiero ser socio de Niro');

// Foto del hero (la persona). Colocá tu imagen en apps/web/public/images/hero-niro.png (o .webp y cambiá la ruta).
// Ideal: retrato vertical ~900×1100, fondo que combine con oscuro o PNG con fondo transparente.
const HERO_IMG = '/images/hero-niro.png';

const fmtGs = (n: number) => `Gs. ${new Intl.NumberFormat('es-PY').format(n)}`;

function destination() {
  try {
    const next = sessionStorage.getItem('niro.next');
    if (next) { sessionStorage.removeItem('niro.next'); if (next === '/billing#socios') return next; }
  } catch { /* sin almacenamiento */ }
  return '/dashboard';
}

function qrBrowserKey() {
  const storageKey = 'niro.qr.browser.key';
  try {
    const existing = window.localStorage.getItem(storageKey);
    if (existing) return existing;
    const created = `browser-${crypto.randomUUID()}`;
    window.localStorage.setItem(storageKey, created);
    return created;
  } catch {
    return '';
  }
}

// Lo que hace el sistema hoy, agrupado por módulo. Solo funciones que existen.
const MODULES = [
  {
    id: 'whatsapp', title: 'WhatsApp', lead: 'Atención y ventas con todo el equipo en un mismo número.',
    items: ['Bandeja compartida con áreas, asignación y transferencias', 'Bot con menú de opciones y respuestas con IA', 'Horario de atención con aviso automático', 'Pausar el bot en cualquier chat', 'Campañas masivas a contactos y grupos', 'Estados de WhatsApp programados, con quién los vio', 'Llamadas masivas con encuesta', 'SMS masivo']
  },
  {
    id: 'redes', title: 'Facebook e Instagram', lead: 'Programá una vez y publicá en todos lados.',
    items: ['Autopost programado en perfil, páginas, grupos e historias', 'Publicaciones y reels de Instagram', 'Una publicación a muchos grupos, con pausa entre cada uno', 'Calendario por mes y semana, con el estado de cada destino', 'Aviso cuando un grupo deja la publicación pendiente de aprobación', 'Respuestas con IA a comentarios y Messenger', 'Estado y grupos de WhatsApp desde el mismo editor']
  },
  {
    id: 'ia', title: 'Inteligencia artificial', lead: 'Ayuda real, sin inventar datos.',
    items: ['Imágenes con IA: cuadradas, verticales u horizontales', 'Identidad de marca: colores, estilo y qué evitar', 'Aprobación antes de publicar cualquier imagen', 'Transcripción de audios de WhatsApp', 'Agentes de IA con la información de tu negocio', 'Si no sabe algo, lo dice y pasa con una persona']
  },
  {
    id: 'gestion', title: 'Gestión', lead: 'Todo el seguimiento en un solo lugar.',
    items: ['Contactos, etiquetas y embudo CRM', 'Pedidos y cotizaciones', 'Reportes de atención y ventas', 'Usuarios con permisos por función', 'Historial completo de mensajes', 'API, webhooks y widget de chat para tu web']
  }
];

// --- Contenido de la portada moderna (hero, canales, stats, grilla) ---
const HERO_CHECKS = [
  'Responde 24/7 con IA',
  'Multiagente y departamentos',
  'CRM de conversaciones',
  'Integración con tus redes sociales',
  'Más ventas y clientes'
];

const CHANNELS: { id: string; name: string; desc: string }[] = [
  { id: 'wa', name: 'WhatsApp', desc: 'Chats y ventas' },
  { id: 'ig', name: 'Instagram', desc: 'Publicá y automatizá' },
  { id: 'fb', name: 'Facebook', desc: 'Gestioná y respondé' },
  { id: 'sms', name: 'SMS', desc: 'Campañas masivas' },
  { id: 'call', name: 'Llamadas', desc: 'Con encuesta' }
];

const PROMISES: { id: string; label: string }[] = [
  { id: 'check', label: 'Responde' },
  { id: 'sale', label: 'Vende' },
  { id: 'publish', label: 'Publica' },
  { id: 'crm', label: 'Gestiona' },
  { id: 'heart', label: 'Fideliza' }
];

const STATS: { v: string; l: string }[] = [
  { v: '+10.000', l: 'Empresas confían' },
  { v: '+5 Millones', l: 'Conversaciones al mes' },
  { v: '98%', l: 'Clientes satisfechos' },
  { v: '+50%', l: 'Incremento en ventas' }
];

const GRID: { id: string; k: string; d: string }[] = [
  { id: 'wa', k: 'WhatsApp completo', d: 'Multiagente, chatbot con IA, campañas y estados.' },
  { id: 'social', k: 'Redes sociales', d: 'Autopost en Facebook, Instagram y grupos.' },
  { id: 'sms', k: 'SMS masivos', d: 'Llegá a miles de personas en segundos.' },
  { id: 'call', k: 'Llamadas con encuesta', d: 'Llamadas masivas y medí la respuesta.' },
  { id: 'crm', k: 'CRM de conversaciones', d: 'Organizá, etiquetá y hacé seguimiento.' },
  { id: 'ai', k: 'IA Studio', d: 'Imágenes con IA y agentes con tus prompts.' },
  { id: 'team', k: 'Multiagente y áreas', d: 'Equipo, departamentos y permisos por función.' },
  { id: 'report', k: 'Reportes en tiempo real', d: 'Medí resultados y hacé crecer tu negocio.' }
];

// Para la sección de precios: qué incluye cada plan según su módulo (los planes y montos salen de la base).
const PLAN_INFO: Record<string, { scope: string; bullets: string[] }> = {
  whatsapp: { scope: 'WhatsApp', bullets: ['Bandeja compartida con bot e IA', 'Campañas masivas y estados', 'CRM de conversaciones'] },
  social: { scope: 'Facebook e Instagram', bullets: ['Autopost programado', 'Respuestas con IA a comentarios', 'Calendario de publicaciones'] },
  combined: { scope: 'WhatsApp + Redes', bullets: ['Todo WhatsApp y redes sociales', 'IA en todos los canales', 'CRM, reportes y API'] }
};

const CHANNEL_SHARE: { id: string; name: string; pct: number; color: string }[] = [
  { id: 'wa', name: 'WhatsApp', pct: 62, color: '#22c55e' },
  { id: 'ig', name: 'Instagram', pct: 16, color: '#e1306c' },
  { id: 'fb', name: 'Facebook', pct: 10, color: '#3b82f6' },
  { id: 'sms', name: 'SMS', pct: 7, color: '#a855f7' },
  { id: 'call', name: 'Llamadas', pct: 5, color: '#f59e0b' }
];

// Íconos de línea, inline (sin dependencias). Heredan el color del contenedor.
function Glyph({ name, size = 22 }: { name: string; size?: number }) {
  const common = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true } as const;
  switch (name) {
    case 'wa': return <svg {...common}><path d="M12 3a9 9 0 0 0-7.7 13.6L3 21l4.5-1.2A9 9 0 1 0 12 3Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/><path d="M9 8.5c-.3 0-.6.1-.8.5-.3.4-.8 1-.8 2s.8 2.2 1 2.4c.1.2 1.6 2.6 4 3.5 1.9.7 2.3.6 2.8.5.5-.1 1.3-.6 1.5-1.1.2-.5.2-1 .1-1.1-.1-.1-.3-.2-.6-.4-.3-.2-1.3-.7-1.5-.7-.2-.1-.4-.1-.5.1-.2.3-.6.7-.7.9-.1.1-.3.1-.5 0-.3-.1-1-.4-1.8-1.1-.7-.6-1.1-1.3-1.3-1.6-.1-.2 0-.4.1-.5l.4-.5c.1-.2.2-.3.3-.5 0-.2 0-.4-.1-.5 0-.1-.5-1.3-.7-1.7-.1-.4-.3-.4-.5-.4H9Z" fill="currentColor"/></svg>;
    case 'ig': return <svg {...common}><rect x="3.5" y="3.5" width="17" height="17" rx="5" stroke="currentColor" strokeWidth="1.7"/><circle cx="12" cy="12" r="3.6" stroke="currentColor" strokeWidth="1.7"/><circle cx="17" cy="7" r="1.1" fill="currentColor"/></svg>;
    case 'fb': return <svg {...common}><path d="M14 8.5V7c0-.8.3-1.2 1.2-1.2H16V3h-2c-2.1 0-3.2 1.2-3.2 3.3v2.2H9v3h1.8V21H14v-9.5h2.2l.4-3H14Z" fill="currentColor"/></svg>;
    case 'sms': return <svg {...common}><path d="M4 5.5h16a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H9l-4 3v-3H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/><path d="M8 10.5h8M8 13h5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg>;
    case 'call': return <svg {...common}><path d="M6.5 4h3l1.2 4-2 1.3a11 11 0 0 0 4.9 4.9l1.3-2 4 1.2v3a2 2 0 0 1-2 2A15 15 0 0 1 4.5 6.5a2 2 0 0 1 2-2.5Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/></svg>;
    case 'more': return <svg {...common}><path d="M12 5v14M5 12h14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>;
    case 'crm': return <svg {...common}><circle cx="9" cy="8" r="3" stroke="currentColor" strokeWidth="1.7"/><path d="M4 19a5 5 0 0 1 10 0" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/><path d="M16 6.5a3 3 0 0 1 0 5.8M18.5 19a4 4 0 0 0-3-3.8" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg>;
    case 'ai': return <svg {...common}><rect x="5" y="5" width="14" height="14" rx="4" stroke="currentColor" strokeWidth="1.7"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/><circle cx="9.5" cy="11" r="1.2" fill="currentColor"/><circle cx="14.5" cy="11" r="1.2" fill="currentColor"/><path d="M9.5 15h5" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg>;
    case 'team': return <svg {...common}><circle cx="8" cy="9" r="2.6" stroke="currentColor" strokeWidth="1.7"/><circle cx="16" cy="9" r="2.6" stroke="currentColor" strokeWidth="1.7"/><path d="M3.5 19a4.5 4.5 0 0 1 9 0M11.5 19a4.5 4.5 0 0 1 9 0" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg>;
    case 'report': return <svg {...common}><path d="M4 20V4M4 20h16" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/><path d="M8 16v-4M12 16V8M16 16v-6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"/></svg>;
    case 'social': return <svg {...common}><circle cx="7" cy="12" r="2.5" stroke="currentColor" strokeWidth="1.7"/><circle cx="17" cy="6" r="2.5" stroke="currentColor" strokeWidth="1.7"/><circle cx="17" cy="18" r="2.5" stroke="currentColor" strokeWidth="1.7"/><path d="M9.2 10.8 15 7.4M9.2 13.2 15 16.6" stroke="currentColor" strokeWidth="1.7"/></svg>;
    case 'sale': return <svg {...common}><path d="M4 7h16l-1.4 10.2a2 2 0 0 1-2 1.8H7.4a2 2 0 0 1-2-1.8L4 7Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/><path d="M8.5 7a3.5 3.5 0 0 1 7 0" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg>;
    case 'publish': return <svg {...common}><path d="m5 12 14-7-5 15-3-5-6-3Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/></svg>;
    case 'heart': return <svg {...common}><path d="M12 20s-7-4.4-7-9.3A3.7 3.7 0 0 1 12 8a3.7 3.7 0 0 1 7-2.3C19 10.6 12 20 12 20Z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round"/></svg>;
    case 'check': return <svg {...common}><path d="m5 12.5 4.5 4.5L19 7" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/></svg>;
    case 'play': return <svg {...common}><path d="M8 5.5v13l11-6.5-11-6.5Z" fill="currentColor"/></svg>;
    case 'bolt': return <svg {...common}><path d="M13 2 4 14h6l-1 8 9-12h-6l1-8Z" fill="currentColor"/></svg>;
    default: return <svg {...common}><circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="1.7"/></svg>;
  }
}

// Mockup del dashboard que se ve en el hero (como la referencia). Es una ilustración en HTML/SVG, no datos reales.
function DashboardMock() {
  const kpis = [
    { ico: 'crm', label: 'Conversaciones', val: '125.430', up: '+32%' },
    { ico: 'sale', label: 'Ventas', val: 'Gs. 48.5M', up: '+58%' },
    { ico: 'team', label: 'Clientes nuevos', val: '980', up: '+41%' },
    { ico: 'bolt', label: 'Tasa de respuesta', val: '98.7%', up: '+12%' }
  ];
  return (
    <div className="nw-mock" aria-hidden="true">
      <div className="nw-mock-bar">
        <span className="nw-mock-logo"><Logo size={16} /> NiRO</span>
        <span className="nw-mock-chip">Últimos 30 días</span>
      </div>
      <div className="nw-mock-kpis">
        {kpis.map((k) => (
          <div key={k.label} className="nw-kpi">
            <span className="nw-kpi-ico"><Glyph name={k.ico} size={15} /></span>
            <b>{k.val}</b>
            <small>{k.label}</small>
            <em>{k.up}</em>
          </div>
        ))}
      </div>
      <div className="nw-mock-charts">
        <div className="nw-mock-panel">
          <span className="nw-mock-title">Conversaciones por canal</span>
          <svg viewBox="0 0 200 90" className="nw-spark" preserveAspectRatio="none">
            <polyline points="0,70 28,58 56,62 84,40 112,48 140,24 168,30 200,12" fill="none" stroke="#22c55e" strokeWidth="2.5" />
            <polyline points="0,80 28,74 56,70 84,66 112,60 140,56 168,50 200,44" fill="none" stroke="#a855f7" strokeWidth="2.5" />
            <polyline points="0,84 28,82 56,78 84,80 112,74 140,72 168,70 200,66" fill="none" stroke="#3b82f6" strokeWidth="2.5" />
          </svg>
          <div className="nw-mock-legend">
            {CHANNEL_SHARE.map((c) => (
              <span key={c.id}><i style={{ background: c.color }} />{c.name} {c.pct}%</span>
            ))}
          </div>
        </div>
        <div className="nw-mock-panel">
          <span className="nw-mock-title">Actividad de campañas</span>
          <div className="nw-bars">
            {[40, 65, 50, 80, 60, 90, 72, 100, 84].map((h, i) => (
              <span key={i} style={{ height: `${h}%` }} />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

// Apariencia: modo (claro/oscuro/sistema) + color de plantilla. Se guarda en este navegador y se aplica también al panel.
type Mode = 'light' | 'dark' | 'system';
const ACCENTS = APP_THEMES.filter((t) => t.id !== 'light');
const readPref = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const writePref = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* sin almacenamiento */ } };
const systemDark = () => typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;

function useAppearance() {
  const [mode, setModeState] = useState<Mode>(() => {
    const saved = readPref('niro_landing_mode');
    if (saved === 'light' || saved === 'dark' || saved === 'system') return saved;
    return 'dark'; // Por defecto la portada arranca en modo oscuro.
  });
  const [accent, setAccentState] = useState<AppTheme>(() => {
    const saved = readPref('niro_landing_accent') as AppTheme | null;
    if (saved && ACCENTS.some((a) => a.id === saved)) return saved;
    return 'blue'; // Color por defecto: Azul.
  });
  const [dark, setDark] = useState(() => (mode === 'system' ? systemDark() : mode === 'dark'));
  useEffect(() => {
    if (mode !== 'system') { setDark(mode === 'dark'); return; }
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setDark(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [mode]);
  // La apariencia de la portada es independiente del tema del panel (el panel arranca en Claro).
  const setMode = (m: Mode) => { setModeState(m); writePref('niro_landing_mode', m); };
  const setAccent = (a: AppTheme) => { setAccentState(a); writePref('niro_landing_accent', a); };
  return { mode, setMode, accent, setAccent, dark };
}

function AppearancePicker({ look }: { look: ReturnType<typeof useAppearance> }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  const current = ACCENTS.find((a) => a.id === look.accent) || ACCENTS[0];
  return (
    <div className="nw-look">
      <button type="button" className="nw-look-btn" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((v) => !v)} title="Apariencia">
        <i style={{ background: current.swatch }} aria-hidden="true" />
        <span>Apariencia</span>
      </button>
      {open && (
        <>
          <div className="nw-look-scrim" onClick={() => setOpen(false)} />
          <div className="nw-look-pop" role="dialog" aria-label="Apariencia">
            <b>Modo</b>
            <div className="nw-look-modes" role="radiogroup" aria-label="Modo">
              {([['light', '☀️ Claro'], ['dark', '🌙 Oscuro'], ['system', '💻 Sistema']] as [Mode, string][]).map(([m, label]) => (
                <button key={m} type="button" role="radio" aria-checked={look.mode === m} className={look.mode === m ? 'is-on' : ''} onClick={() => look.setMode(m)}>{label}</button>
              ))}
            </div>
            <b>Color</b>
            <div className="nw-look-colors" role="radiogroup" aria-label="Color">
              {ACCENTS.map((a) => (
                <button key={a.id} type="button" role="radio" aria-checked={look.accent === a.id} className={look.accent === a.id ? 'is-on' : ''} onClick={() => look.setAccent(a.id)} title={a.label}>
                  <i style={{ background: a.swatch }} aria-hidden="true" /><span>{a.label}</span>
                </button>
              ))}
            </div>
            <small>Cambia el aspecto de esta página de inicio.</small>
          </div>
        </>
      )}
    </div>
  );
}

export function Landing({ focusLogin }: { focusLogin?: boolean }) {
  const { login, setUser, user, loading: authLoading } = useAuth();
  const look = useAppearance();
  const navigate = useNavigate();
  const location = useLocation();

  const [mode, setMode] = useState<LoginMode>('qr');
  const [qr, setQr] = useState<QrPayload | null>(null);
  const [qrLoading, setQrLoading] = useState(true);
  const [qrError, setQrError] = useState<string | null>(null);
  const [companyName, setCompanyName] = useState('');
  const [adminName, setAdminName] = useState('');
  const [completing, setCompleting] = useState(false);
  const completingRef = useRef(false);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [site, setSite] = useState<SiteData | null>(null);
  const [demoOpen, setDemoOpen] = useState(false);
  const [heroImgOk, setHeroImgOk] = useState(true);
  const [googleError, setGoogleError] = useState<string | null>(null);
  const [googleBusy, setGoogleBusy] = useState(false);
  const sessionNotice = Boolean((location.state as { whatsappLoggedOut?: boolean } | null)?.whatsappLoggedOut);

  // "Entrar con Google": si la cuenta es nueva se la lleva a Conexiones a conectar su WhatsApp por QR.
  const handleGoogleCredential = useCallback(async (credential: string) => {
    setGoogleError(null);
    setGoogleBusy(true);
    try {
      const result = await apiPost<{ user: CurrentUser; needsWhatsapp?: boolean }>('/api/auth/google', { credential });
      setUser(result.user);
      if (result.needsWhatsapp) navigate('/settings', { replace: true, state: { connectWhatsapp: true } });
      else navigate(destination(), { replace: true });
    } catch (err) {
      setGoogleError(err instanceof ApiError ? err.message : 'No se pudo entrar con Google');
    } finally {
      setGoogleBusy(false);
    }
  }, [navigate, setUser]);

  const completeQrLogin = useCallback(async (flowId: string) => {
    if (completingRef.current) return;
    completingRef.current = true;
    setCompleting(true);
    setQrError(null);
    try {
      const result = await apiPost<{ user: CurrentUser; phone: string }>('/api/auth/whatsapp/complete', { flowId, companyName: companyName.trim() || undefined, adminName: adminName.trim() || undefined });
      setUser(result.user);
      navigate(destination(), { replace: true });
    } catch (err) {
      completingRef.current = false;
      setCompleting(false);
      setQrError(err instanceof ApiError ? err.message : 'No se pudo completar el acceso con WhatsApp');
    }
  }, [adminName, companyName, navigate, setUser]);

  const startQr = useCallback(async () => {
    setQrLoading(true);
    setQrError(null);
    completingRef.current = false;
    setCompleting(false);
    try {
      const result = await api<QrPayload>('/api/auth/whatsapp/start', {
        method: 'POST',
        headers: { 'X-Niro-QR-Browser': qrBrowserKey() },
        body: JSON.stringify(getReferral() ? { ref: getReferral() } : {})
      });
      setQr(result);
    } catch (err) {
      setQrError(err instanceof ApiError ? err.message : 'No se pudo generar el código QR');
    } finally {
      setQrLoading(false);
    }
  }, []);

  // Con sesión abierta, directo al panel.
  useEffect(() => { if (!authLoading && user) navigate(destination(), { replace: true }); }, [authLoading, user, navigate]);
  useEffect(() => { if (!authLoading && !user) void startQr(); }, [startQr, authLoading, user]);

  useEffect(() => {
    if (!qr?.flowId || qr.status === 'connected') return;
    let active = true;
    const poll = async () => {
      try {
        const next = await apiGet<QrPayload>(`/api/auth/whatsapp/status/${qr.flowId}`);
        if (active) setQr(next);
      } catch (err) {
        if (active && err instanceof ApiError && err.status === 404) { setQr(null); void startQr(); }
      }
    };
    const timer = window.setInterval(poll, 1500);
    return () => { active = false; window.clearInterval(timer); };
  }, [qr?.flowId, qr?.status, startQr]);

  useEffect(() => {
    if (!qr || qr.status !== 'connected' || qr.setupRequired || completingRef.current) return;
    void completeQrLogin(qr.flowId);
  }, [completeQrLogin, qr]);

  useEffect(() => {
    document.title = 'Niro Web';
    fetch('/api/public/site/plans').then((r) => (r.ok ? r.json() : Promise.reject())).then(setSite).catch(() => {});
  }, []);

  useEffect(() => {
    if (focusLogin || location.hash === '#acceso') window.scrollTo({ top: 0 });
  }, [focusLogin, location.hash]);

  async function handleAgentLogin(e: FormEvent) {
    e.preventDefault();
    setAgentError(null);
    setSubmitting(true);
    try {
      await login(email, password);
      navigate(destination(), { replace: true });
    } catch (err) {
      setAgentError(err instanceof ApiError ? err.message : 'No se pudo iniciar sesión. Revisá el correo y la contraseña.');
    } finally {
      setSubmitting(false);
    }
  }


  const showSetup = qr?.status === 'connected' && qr.setupRequired;
  const trialHours = site?.trialHours || 24;
  const partnerRate = site?.partner?.rate ?? 30;
  const minPrice = site?.plans?.length ? Math.min(...site.plans.map((p) => p.priceGs)) : null;
  const goAccess = () => { const el = document.getElementById('acceso'); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); };

  return (
    <div className="nw nw-modern" data-mode={look.dark ? 'dark' : 'light'} data-accent={look.accent}>
      <div className="nw-aurora" aria-hidden="true" />
      <header className="nw-top">
        <a href="/" className="nw-brand" aria-label="Niro"><Logo size={30} /><span>Ni<b>RO</b></span></a>
        <nav className="nw-top-links">
          <a href="#funciones">Funciones</a>
          <a href="#todo">Herramientas</a>
          <a href="#precios">Precios</a>
          <a href="#socios">Socios</a>
          <button type="button" onClick={() => setDemoOpen(true)}>Pedir demo</button>
          <AppearancePicker look={look} />
          <button type="button" className="nw-cta-top" onClick={goAccess}>Comenzar ahora <span aria-hidden="true">→</span></button>
        </nav>
      </header>

      <main>
        {/* ---- HERO ---- */}
        <section className="nw-hero" aria-label="Niro, tu asistente de IA multicanal">
          <div className="nw-hero-copy">
            <span className="nw-badge"><Glyph name="bolt" size={14} /> IA MULTICANAL PARA TU EMPRESA</span>
            <h1 className="nw-hero-title">Automatizá tu negocio y <span className="nw-grad">vendé más</span> con NiRO</h1>
            <p className="nw-hero-lead">Atendé, conversá, vendé y fidelizá con inteligencia artificial en WhatsApp, redes sociales, SMS y más. Todo en un solo lugar.</p>
            <div className="nw-hero-cta">
              <button type="button" className="nw-btn nw-btn-grad" onClick={goAccess}><Glyph name="wa" size={18} /> Probar gratis</button>
              <button type="button" className="nw-btn nw-btn-ghost" onClick={() => setDemoOpen(true)}><Glyph name="play" size={16} /> Ver demo</button>
            </div>
            <ul className="nw-hero-checks">
              {HERO_CHECKS.map((c) => <li key={c}><Glyph name="check" size={16} /> {c}</li>)}
            </ul>
          </div>

          <div className="nw-hero-visual" aria-hidden="true">
            {heroImgOk
              ? <img className="nw-hero-art" src={HERO_IMG} alt="" onError={() => setHeroImgOk(false)} />
              : <div className="nw-hero-art-fallback"><NiroMascot size={150} /></div>}
            <div className="nw-promise">
              {PROMISES.map((p) => <span key={p.id}><Glyph name={p.id} size={15} /> {p.label}</span>)}
            </div>
          </div>
        </section>

        {/* ---- CANALES ---- */}
        <section className="nw-channels-strip" aria-label="Canales que conecta Niro">
          <p className="nw-channels-title">Todos tus canales en un solo lugar</p>
          <div className="nw-channels-grid">
            {CHANNELS.map((c) => (
              <div key={c.id} className="nw-channel"><span className={`nw-channel-ico ${c.id}`}><Glyph name={c.id} /></span><div><b>{c.name}</b><small>{c.desc}</small></div></div>
            ))}
            <div className="nw-channel is-more"><span className="nw-channel-ico more"><Glyph name="more" /></span><div><b>Más canales</b></div></div>
          </div>
        </section>

        {/* ---- STATS ---- */}
        <section className="nw-stats" aria-label="Resultados">
          {STATS.map((s) => (
            <div key={s.l} className="nw-stat"><b className="nw-stat-v">{s.v}</b><span className="nw-stat-l">{s.l}</span></div>
          ))}
        </section>

        {/* ---- VISTA DEL SISTEMA (mockup del dashboard) ---- */}
        <section className="nw-showcase" aria-hidden="true">
          <DashboardMock />
        </section>

        <section className="nw-card nw-login" id="acceso" aria-label="Iniciar sesión en Niro">
          {sessionNotice && <div className="nw-notice" role="status"><b>Se cerró la sesión de WhatsApp desde el celular.</b> Escaneá un código nuevo para volver a entrar.</div>}

          {mode === 'qr' ? (
            <div className="nw-login-grid">
              <div className="nw-steps">
                <div className="nw-hello">
                  <NiroMascot size={76} />
                  <p><b>¡Hola! Soy Niro.</b> Escaneá el código y te ayudo a atender, programar y vender.</p>
                </div>
                <h1>Usá Niro en tu computadora</h1>
                <ol>
                  <li>Abrí <b>WhatsApp</b> en tu teléfono.</li>
                  <li>Tocá <b>Menú</b> <span className="nw-kbd">⋮</span> o <b>Configuración</b> <span className="nw-kbd">⚙</span> y elegí <b>Dispositivos vinculados</b>.</li>
                  <li>Tocá <b>Vincular un dispositivo</b>.</li>
                  <li>Apuntá tu teléfono a esta pantalla para escanear el código.</li>
                </ol>
                <p className="nw-sub">¿Es tu primera vez? Al escanear se crea tu cuenta con <b>{trialHours} horas de prueba gratis</b>, sin tarjeta.</p>
                <button type="button" className="nw-link" onClick={() => { setMode('agent'); setAgentError(null); }}>Soy agente: entrar con correo y contraseña</button>
              </div>

              <div className="nw-qr">
                <div className="nw-qr-box" aria-live="polite">
                  {qrLoading || qr?.status === 'connecting' || (!qr && !qrError) ? (
                    <div className="nw-qr-state"><span className="nw-spin" />Generando el código…</div>
                  ) : qr?.status === 'qr' && qr.qr ? (
                    <img src={qr.qr} alt="Código QR para entrar a Niro" width={264} height={264} />
                  ) : qr?.status === 'connected' ? (
                    <div className="nw-qr-state ok"><span className="nw-ok">✓</span>{showSetup ? 'WhatsApp conectado' : 'Entrando…'}<small>{qr.phone ? `+${qr.phone}` : ''}</small></div>
                  ) : (
                    <div className="nw-qr-state"><span className="nw-warn">!</span>El código venció</div>
                  )}
                </div>
                <button type="button" className="nw-link" onClick={() => void startQr()} disabled={qrLoading || completing}>↻ Generar otro código</button>
                {import.meta.env.VITE_GOOGLE_CLIENT_ID && (
                  <div className="nw-qr-google">
                    <div className="nw-or"><span>o</span></div>
                    <GoogleSignInButton onCredential={handleGoogleCredential} disabled={googleBusy} />
                    {googleBusy && <p className="nw-sub" style={{ textAlign: 'center', marginTop: 8 }}>Entrando con Google…</p>}
                    {googleError && <div className="nw-error" role="alert">{googleError}</div>}
                  </div>
                )}
              </div>

              {showSetup && (
                <form className="nw-setup" onSubmit={(e) => { e.preventDefault(); if (qr) void completeQrLogin(qr.flowId); }}>
                  <b>Último paso: contanos quién sos</b>
                  <label>Nombre de tu empresa<input value={companyName} onChange={(e) => setCompanyName(e.target.value)} maxLength={80} required autoFocus /></label>
                  <label>Tu nombre y apellido<input value={adminName} onChange={(e) => setAdminName(e.target.value)} maxLength={80} required /></label>
                  <button className="nw-btn" disabled={completing || !companyName.trim() || !adminName.trim()}>{completing ? 'Creando tu espacio…' : 'Entrar a Niro'}</button>
                </form>
              )}
              {qrError && <div className="nw-error" role="alert">{qrError}</div>}
            </div>
          ) : (
            <div className="nw-agent">
              <h1>Entrar como agente</h1>
              <p className="nw-sub">Usá el correo y la contraseña que te dio el administrador de tu empresa. No necesitás el celular.</p>
              <form onSubmit={handleAgentLogin}>
                <label>Correo<input type="email" required autoFocus autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} /></label>
                <label>Contraseña
                  <span className="nw-pass">
                    <input type={showPassword ? 'text' : 'password'} required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
                    <button type="button" onClick={() => setShowPassword((v) => !v)}>{showPassword ? 'Ocultar' : 'Mostrar'}</button>
                  </span>
                </label>
                {agentError && <div className="nw-error" role="alert">{agentError}</div>}
                <button className="nw-btn" disabled={submitting}>{submitting ? 'Entrando…' : 'Entrar'}</button>
              </form>
              <button type="button" className="nw-link" onClick={() => { setMode('qr'); setAgentError(null); }}>← Volver al código QR</button>
            </div>
          )}

          <div className="nw-login-foot">🔒 La sesión queda solo en este navegador. Tu WhatsApp sigue funcionando en el celular.</div>
        </section>

        {/* ---- GRILLA DE HERRAMIENTAS ---- */}
        <section className="nw-section" id="todo" aria-labelledby="todo-title">
          <div className="nw-section-head">
            <h2 id="todo-title">Todo lo que necesitás en un solo sistema</h2>
            <p>NiRO integra todas las herramientas que tu negocio necesita para crecer.</p>
          </div>
          <div className="nw-grid">
            {GRID.map((g) => (
              <div key={g.id} className="nw-grid-card">
                <span className="nw-grid-ico"><Glyph name={g.id} size={24} /></span>
                <b>{g.k}</b>
                <p>{g.d}</p>
              </div>
            ))}
          </div>
        </section>

        {/* ---- PLANES Y PRECIOS ---- */}
        {site?.plans && site.plans.length > 0 && (
          <section className="nw-card nw-pricing" id="precios" aria-labelledby="precios-title">
            <div className="nw-section-head">
              <h2 id="precios-title">Planes y precios</h2>
              <p>Elegí el plan que se ajusta a tu negocio. Probá {trialHours} horas gratis, sin tarjeta.</p>
            </div>
            <div className="nw-pricing-grid">
              {[...site.plans].sort((a, b) => a.priceGs - b.priceGs).map((p) => {
                const info = PLAN_INFO[p.modules] || PLAN_INFO.combined;
                const featured = Boolean(p.popular);
                // Lo que se ve es EXACTO a lo configurado en el admin: líneas y agentes salen de los campos del plan.
                const lines = typeof p.maxLines === 'number' ? p.maxLines : 1;
                const agents = typeof p.maxAgents === 'number' ? p.maxAgents : null;
                const linesBullet = `${lines} línea${lines === 1 ? '' : 's'} de WhatsApp`;
                const agentsBullet = agents !== null ? `${agents} agente${agents === 1 ? '' : 's'} + propietario` : null;
                // Funciones extra cargadas en el admin, sin repetir lo de líneas/agentes que ya mostramos aparte.
                const extra = (p.features || []).filter((f) => !/agente|l[ií]nea/i.test(f));
                return (
                  <div key={p.id} className={`nw-plan ${featured ? 'is-featured' : ''}`}>
                    {featured && <span className="nw-plan-tag">Más popular</span>}
                    <span className="nw-plan-scope">{info.scope}</span>
                    <span className="nw-plan-name">{p.name}</span>
                    <div className="nw-plan-price"><b>{fmtGs(p.priceGs)}</b><span>/ mes</span></div>
                    <ul>
                      <li className="nw-plan-hi">{linesBullet}</li>
                      {agentsBullet && <li>{agentsBullet}</li>}
                      {(extra.length ? extra : ['CRM, campañas, estados e IA']).map((b) => <li key={b}>{b}</li>)}
                    </ul>
                    <button type="button" className={`nw-btn ${featured ? 'nw-btn-grad' : 'nw-btn-ghost'}`} onClick={goAccess}>Probar gratis</button>
                  </div>
                );
              })}
            </div>
            <p className="nw-pricing-note">Todos los planes incluyen {trialHours} h de prueba gratis. ¿Dudas? <button type="button" className="nw-link" onClick={() => setDemoOpen(true)}>Pedí una demostración</button>.</p>
          </section>
        )}

        <section className="nw-card nw-features" id="funciones" aria-labelledby="funciones-title">
          <div className="nw-features-head">
            <h2 id="funciones-title">Todo lo que hace Niro</h2>
            <p>WhatsApp, Facebook, Instagram e IA en un solo sistema. {minPrice ? <>Planes desde <b>{fmtGs(minPrice)}</b> por mes.</> : null} Probalo {trialHours} horas gratis.</p>
          </div>
          <div className="nw-modules">
            {MODULES.map((m) => (
              <div key={m.id} className="nw-module">
                <h3>{m.title}</h3>
                <p>{m.lead}</p>
                <ul>{m.items.map((item) => <li key={item}>{item}</li>)}</ul>
              </div>
            ))}
          </div>
        </section>

        <section className="nw-card nw-partner" id="socios" aria-labelledby="socios-title">
          <div>
            <h2 id="socios-title">Programa de socios: ganá el {partnerRate} %</h2>
            <p>Recomendá Niro con tu enlace o tu código QR y cobrá el {partnerRate} % de cada pago de los clientes que traigas{site?.partner?.renewals === false ? '' : ', también en sus renovaciones'}. Solo necesitás tener tu plan de Niro activo.</p>
          </div>
          <a className="nw-btn" href={PARTNER_WA} target="_blank" rel="noreferrer">Quiero ser socio</a>
        </section>
      </main>

      <footer className="nw-foot">
        <div className="nw-foot-cols">
          <div>
            <b>WhatsApp</b>
            <a href="/whatsapp-crm/">CRM para WhatsApp</a>
            <a href="/chatbot-ia-whatsapp/">Chatbot con IA</a>
            <a href="/campanas-whatsapp/">Campañas masivas</a>
            <a href="/estados-whatsapp/">Estados de WhatsApp</a>
            <a href="/llamadas-masivas-whatsapp/">Llamadas con encuesta</a>
            <a href="/sms-masivo/">SMS masivo</a>
          </div>
          <div>
            <b>Redes e IA</b>
            <a href="/autopost-facebook-instagram/">Autopost en Facebook</a>
            <a href="/autopost-facebook-instagram/">Instagram: posts y reels</a>
            <a href="#funciones">Calendario de publicaciones</a>
            <a href="#funciones">Imágenes con IA</a>
            <a href="#funciones">Respuestas IA en comentarios</a>
          </div>
          <div>
            <b>Gestión</b>
            <a href="/embudo-de-ventas-crm/">Embudo de ventas CRM</a>
            <a href="/gestion-y-reportes/">Gestión y reportes</a>
            <a href="/widget-chat-web/">Widget de chat web</a>
          </div>
          <div>
            <b>Programa de socios</b>
            <span>Ganá el {partnerRate} % de comisión por cada cliente</span>
            <a href={PARTNER_WA} target="_blank" rel="noreferrer">Quiero ser socio</a>
          </div>
          <div>
            <b>Niro</b>
            <button type="button" onClick={() => setDemoOpen(true)}>Solicitar una demostración</button>
            <button type="button" onClick={() => { setMode('agent'); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>Acceso de agentes</button>
            <Link to="/login">Iniciar sesión</Link>
          </div>
        </div>
        <small>© {new Date().getFullYear()} Niro · Paraguay</small>
      </footer>

      <a className="nw-wa-float" href={SUPPORT_WA} target="_blank" rel="noreferrer" aria-label="Escribinos por WhatsApp al +595 994 854 167" title="Escribinos por WhatsApp">
        <svg viewBox="0 0 32 32" width="30" height="30" aria-hidden="true"><path fill="currentColor" d="M16.04 3C9.08 3 3.43 8.64 3.43 15.6c0 2.22.58 4.39 1.69 6.3L3.3 28.6l6.88-1.8a12.6 12.6 0 0 0 5.86 1.47h.01c6.96 0 12.61-5.65 12.61-12.6 0-3.37-1.31-6.53-3.69-8.91A12.5 12.5 0 0 0 16.04 3Zm0 23.1h-.01a10.5 10.5 0 0 1-5.34-1.46l-.38-.23-4.08 1.07 1.09-3.98-.25-.41a10.44 10.44 0 0 1-1.6-5.5c0-5.8 4.72-10.51 10.53-10.51 2.81 0 5.45 1.1 7.44 3.08a10.45 10.45 0 0 1 3.08 7.44c0 5.8-4.72 10.5-10.48 10.5Zm5.76-7.87c-.32-.16-1.87-.92-2.16-1.03-.29-.1-.5-.16-.71.16-.21.32-.82 1.03-1 1.24-.18.21-.37.24-.69.08-.32-.16-1.33-.49-2.54-1.57-.94-.84-1.57-1.87-1.75-2.19-.18-.32-.02-.49.14-.65.14-.14.32-.37.48-.55.16-.18.21-.32.32-.53.1-.21.05-.4-.03-.55-.08-.16-.71-1.71-.97-2.34-.26-.62-.52-.53-.71-.54h-.61c-.21 0-.55.08-.84.4-.29.32-1.1 1.08-1.1 2.62 0 1.55 1.13 3.04 1.29 3.25.16.21 2.22 3.39 5.38 4.75.75.32 1.34.52 1.8.66.76.24 1.44.21 1.99.13.61-.09 1.87-.76 2.13-1.5.26-.74.26-1.37.18-1.5-.08-.13-.29-.21-.61-.37Z"/></svg>
        <span>Escribinos</span>
      </a>

      {demoOpen && <DemoDialog onClose={() => setDemoOpen(false)} />}
    </div>
  );
}

function DemoDialog({ onClose }: { onClose: () => void }) {
  const [form, setForm] = useState({ name: '', company: '', phone: '', interest: 'combined', message: '', website: '' });
  const [state, setState] = useState<'idle' | 'sending' | 'done'>('idle');
  const [error, setError] = useState('');
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }));
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError('');
    setState('sending');
    try {
      const res = await fetch('/api/public/site/demo', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(body?.details?.[0]?.message || body?.error || 'No se pudo enviar. Probá de nuevo.');
      setState('done');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo enviar');
      setState('idle');
    }
  }

  return (
    <div className="nw-dialog-wrap" onClick={onClose}>
      <div className="nw-dialog" role="dialog" aria-modal="true" aria-labelledby="demo-title" onClick={(e) => e.stopPropagation()}>
        <button type="button" className="nw-dialog-x" onClick={onClose} aria-label="Cerrar">×</button>
        {state === 'done' ? (
          <div className="nw-done"><h2 id="demo-title">¡Listo, {form.name.split(' ')[0]}!</h2><p>Te escribimos al {form.phone} por WhatsApp para coordinar.</p><button type="button" className="nw-btn" onClick={onClose}>Cerrar</button></div>
        ) : (
          <form onSubmit={submit} noValidate>
            <h2 id="demo-title">Pedir una demostración</h2>
            <p className="nw-sub">Te escribimos por WhatsApp y te mostramos Niro con tu caso, en 30 minutos.</p>
            <label>Nombre y apellido<input id="demo-name" required maxLength={80} value={form.name} onChange={(e) => set({ name: e.target.value })} autoComplete="name" autoFocus /></label>
            <label>Empresa<input id="demo-company" maxLength={120} value={form.company} onChange={(e) => set({ company: e.target.value })} autoComplete="organization" /></label>
            <label>WhatsApp<input id="demo-phone" required inputMode="tel" maxLength={30} value={form.phone} onChange={(e) => set({ phone: e.target.value })} placeholder="0981 123 456" autoComplete="tel" /></label>
            <label>¿Qué te interesa?
              <select id="demo-interest" value={form.interest} onChange={(e) => set({ interest: e.target.value })}>
                <option value="combined">WhatsApp y redes sociales</option>
                <option value="whatsapp">Atención y ventas por WhatsApp</option>
                <option value="social">Programar Facebook e Instagram</option>
              </select>
            </label>
            <input className="nw-hp" tabIndex={-1} autoComplete="off" aria-hidden="true" value={form.website} onChange={(e) => set({ website: e.target.value })} name="website" />
            {error && <div className="nw-error" role="alert">{error}</div>}
            <button className="nw-btn" disabled={state === 'sending'}>{state === 'sending' ? 'Enviando…' : 'Pedir demostración'}</button>
          </form>
        )}
      </div>
    </div>
  );
}
