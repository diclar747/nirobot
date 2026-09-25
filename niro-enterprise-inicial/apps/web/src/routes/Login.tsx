import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { ApiError, api, apiGet, apiPost } from '../lib/api';
import { Logo } from '../components/Logo';
import { NiroMascot } from '../components/NiroMascot';
import '../styles/qr-login.css';
import type { CurrentUser } from '../types';

type LoginMode = 'qr' | 'agent';
type QrStatus = 'disconnected' | 'connecting' | 'qr' | 'connected';

interface QrPayload {
  flowId: string;
  status: QrStatus;
  qr: string | null;
  phone: string | null;
  lastError?: string | null;
  setupRequired: boolean;
  organizationName?: string | null;
}

function destination() {
  // El acceso QR y el acceso de agentes siempre aterrizan en el panel
  // principal. Así una sesión recién iniciada no vuelve a una ruta protegida
  // anterior ni queda nuevamente en /login.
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

export function Login() {
  const { login, setUser, user, loading: authLoading } = useAuth();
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
  const sessionNotice = Boolean((location.state as { whatsappLoggedOut?: boolean } | null)?.whatsappLoggedOut);

  const completeQrLogin = useCallback(async (flowId: string) => {
    if (completingRef.current) return;
    completingRef.current = true;
    setCompleting(true);
    setQrError(null);
    try {
      const result = await apiPost<{ user: CurrentUser; phone: string }>('/api/auth/whatsapp/complete', {
        flowId,
        companyName: companyName.trim() || undefined,
        adminName: adminName.trim() || undefined
      });
      setUser(result.user);
      navigate(destination(), { replace: true });
    } catch (err) {
      completingRef.current = false;
      setCompleting(false);
      setQrError(err instanceof ApiError ? err.message : 'No se pudo completar el acceso con WhatsApp');
    }
  }, [adminName, companyName, location, navigate, setUser]);

  const startQr = useCallback(async () => {
    setQrLoading(true);
    setQrError(null);
    completingRef.current = false;
    setCompleting(false);
    try {
      const result = await api<QrPayload>('/api/auth/whatsapp/start', {
        method: 'POST',
        headers: { 'X-Niro-QR-Browser': qrBrowserKey() },
        body: '{}'
      });
      setQr(result);
    } catch (err) {
      setQrError(err instanceof ApiError ? err.message : 'No se pudo iniciar el acceso QR');
    } finally {
      setQrLoading(false);
    }
  }, []);

  // Ya hay sesión (p. ej. se cerró el navegador y se volvió a abrir): entra directo, sin pedir QR.
  useEffect(() => {
    if (!authLoading && user) navigate(destination(), { replace: true });
  }, [authLoading, user, navigate]);

  useEffect(() => {
    if (authLoading || user) return;
    startQr();
  }, [startQr, authLoading, user]);

  useEffect(() => {
    if (!qr?.flowId || qr.status === 'connected') return;
    let active = true;
    const poll = async () => {
      try {
        const next = await apiGet<QrPayload>(`/api/auth/whatsapp/status/${qr.flowId}`);
        if (active) setQr(next);
      } catch (err) {
        if (active && err instanceof ApiError && err.status === 404) {
          // El flujo QR vive en memoria del proceso. Si la API se reinicia,
          // renovar automáticamente evita dejar al usuario en una pantalla
          // de error y mantiene la experiencia tipo WhatsApp Web.
          setQr(null);
          void startQr();
        }
      }
    };
    const timer = window.setInterval(poll, 1500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [qr?.flowId, qr?.status, startQr]);

  useEffect(() => {
    if (!qr || qr.status !== 'connected' || qr.setupRequired || completingRef.current) return;
    completeQrLogin(qr.flowId);
  }, [completeQrLogin, qr]);

  async function handleAgentLogin(e: FormEvent) {
    e.preventDefault();
    setAgentError(null);
    setSubmitting(true);
    try {
      await login(email, password);
      navigate(destination(), { replace: true });
    } catch (err) {
      setAgentError(err instanceof ApiError ? err.message : 'No se pudo iniciar sesión');
    } finally {
      setSubmitting(false);
    }
  }

  const showSetup = qr?.status === 'connected' && qr.setupRequired;
  const statusText = qr?.status === 'qr'
    ? 'Escaneá el código con tu teléfono'
    : qr?.status === 'connected'
      ? showSetup ? 'WhatsApp conectado' : 'Verificando tu cuenta'
      : 'Preparando conexión segura';

  // Mientras se comprueba la sesión (o se está entrando) no se muestra el QR: evita parpadeos y vinculaciones de más.
  if (authLoading || user) return <div className="pwa-launch" role="status"><img src="/icons/niro-192.png" alt="Robot de NIRO" width="112" height="112" /><strong>NIRO Enterprise</strong><span>Abriendo tu espacio de trabajo…</span></div>;

  return (
    <div className="qr-login-shell">
      <div className="qr-login-bg-orb qr-login-bg-orb-one" />
      <div className="qr-login-bg-orb qr-login-bg-orb-two" />
      <header className="qr-login-topbar">
        <div className="qr-login-brand"><Logo size={42} /><div><strong>NIRO</strong><span>AI WhatsApp CRM</span></div></div>
        <div className="qr-login-topbar-meta"><span className="qr-login-live-dot" /> Niro Web <b>·</b> Acceso privado</div>
      </header>

      <main className="qr-login-layout">
        <section className="qr-login-hero">
          <span className="qr-login-kicker">NIRO ENTERPRISE · PLATAFORMA INTEGRAL</span>
          <h1>Automatización, Redes y CRM <em>en un solo ecosistema.</em></h1>
          <p className="qr-login-hero-copy">Conectá WhatsApp y Facebook: gestioná autoposts en grupos y perfiles, estados automáticos, chatbots con flujos de atención y CRM comercial en tiempo real.</p>
          <div className="qr-login-feature-list">
            <div><span>01</span><strong>Autopost Multicanal</strong><small>Facebook (Perfil/Páginas/Grupos) y WhatsApp Estados.</small></div>
            <div><span>02</span><strong>Chatbots & Flujos</strong><small>Menús interactivos (1, 2, 3...) y derivación a áreas.</small></div>
            <div><span>03</span><strong>CRM Kanban & Equipo</strong><small>Pipeline comercial y multiagente con acceso seguro.</small></div>
          </div>
          <div className="qr-login-hero-visual">
            <div className="qr-login-visual-ring qr-login-visual-ring-one" />
            <div className="qr-login-visual-ring qr-login-visual-ring-two" />
            <div className="qr-login-robot"><NiroMascot size={230} /></div>
            <div className="qr-login-visual-card qr-login-visual-card-top"><span>●</span><div><strong>Sesión protegida</strong><small>Vinculada a este navegador</small></div></div>
            <div className="qr-login-visual-card qr-login-visual-card-bottom"><span>✦</span><div><strong>Niro siempre contigo</strong><small>Conversá · Automatizá · Crecé</small></div></div>
          </div>
        </section>

        <section className="qr-login-card" aria-label="Acceso a Niro Web">
          {sessionNotice && <div className="qr-login-session-notice" role="status"><span>↻</span><div><strong>La sesión de WhatsApp se cerró</strong><small>Se cerró desde el teléfono. Escaneá un nuevo QR para volver a entrar a Niro.</small></div></div>}
          <div className="qr-login-card-head">
            <div><span className="qr-login-step">PASO 1 DE 2</span><h2>{mode === 'qr' ? 'Conectá tu WhatsApp' : 'Ingresá como agente'}</h2></div>
            <span className="qr-login-secure"><span className="qr-login-lock">⌁</span> Seguro</span>
          </div>

          {mode === 'qr' ? (
            <>
              <div className="qr-login-card-intro"><span className="qr-whatsapp-mark">◉</span><div><strong>Escaneá para iniciar</strong><small>Como WhatsApp Web, sin compartir contraseñas.</small></div></div>
              <div className="qr-login-panel">
                {qrLoading && <div className="qr-login-placeholder"><span className="qr-spinner" /><strong>Preparando tu acceso seguro…</strong><small>Creando una sesión exclusiva para este navegador</small></div>}
                {!qrLoading && qr?.status === 'qr' && qr.qr && <div className="qr-login-code-wrap"><div className="qr-login-code"><img src={qr.qr} alt="Código QR para iniciar sesión en Niro Web" /></div><strong>{statusText}</strong><span>WhatsApp → Dispositivos vinculados → Vincular un dispositivo</span></div>}
                {!qrLoading && qr?.status === 'connecting' && <div className="qr-login-placeholder"><span className="qr-spinner" /><strong>{statusText}…</strong><small>Estamos preparando un QR nuevo para este navegador</small></div>}
                {!qrLoading && qr?.status === 'connected' && <div className="qr-login-connected"><span>✓</span><strong>{statusText}</strong><small>+{qr.phone || 'número verificado'}</small></div>}
                {!qrLoading && qr?.status === 'disconnected' && <div className="qr-login-placeholder"><span className="qr-login-offline">!</span><strong>No se pudo mantener el QR</strong><small>Generá un código nuevo para continuar.</small></div>}
              </div>

              <div className="qr-login-browser-note"><span>⌁</span><div><strong>Sesión exclusiva de este navegador</strong><small>Si abrís Niro en otra computadora o navegador, tendrás que escanear otro QR. El teléfono conectado no habilita accesos automáticamente.</small></div></div>
              {showSetup && <div className="qr-login-setup"><div><strong>Terminemos de configurar Niro</strong><span>Solo se solicita la primera vez para crear tu empresa y tu perfil administrador.</span></div><input className="input" placeholder="Nombre de la empresa" value={companyName} onChange={(e) => setCompanyName(e.target.value)} /><input className="input" placeholder="Tu nombre" value={adminName} onChange={(e) => setAdminName(e.target.value)} /><button className="btn qr-login-primary" disabled={completing || !companyName.trim() || !adminName.trim()} onClick={() => qr && completeQrLogin(qr.flowId)}>{completing ? 'Creando entorno…' : 'Entrar a Niro'}</button></div>}
              {qrError && <div className="qr-login-error">{qrError}</div>}
              <div className="qr-login-actions"><button type="button" className="btn secondary" onClick={startQr} disabled={qrLoading || completing}>↻ Generar otro QR</button><button type="button" className="qr-login-agent-link" onClick={() => { setMode('agent'); setAgentError(null); }}>Ingresar como agente →</button></div>
            </>
          ) : (
            <>
              <div className="qr-login-card-intro qr-login-card-intro-agent"><span className="qr-login-agent-icon">♙</span><div><strong>Acceso del equipo</strong><small>Usá el usuario y contraseña entregados por el administrador.</small></div></div>
              {agentError && <div className="qr-login-error">{agentError}</div>}
              <form onSubmit={handleAgentLogin} className="qr-login-agent-form"><label className="field"><span>Usuario o correo electrónico</span><input className="input" type="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} placeholder="usuario@empresa.com" /></label><label className="field"><span>Contraseña</span><div className="qr-password-field"><input className="input" type={showPassword ? 'text' : 'password'} required value={password} onChange={(e) => setPassword(e.target.value)} placeholder="••••••••" /><button type="button" onClick={() => setShowPassword((current) => !current)}>{showPassword ? 'Ocultar' : 'Mostrar'}</button></div></label><button className="btn qr-login-primary" type="submit" disabled={submitting}>{submitting ? 'Ingresando…' : 'Ingresar al sistema'}</button></form><button type="button" className="qr-login-back" onClick={() => setMode('qr')}>← Volver al acceso QR del administrador</button>
            </>
          )}

          <div className="qr-login-card-footer"><span>🔒 Tus datos permanecen protegidos</span><span>Los agentes no necesitan QR</span></div>
        </section>
      </main>

      <section className="qr-features-showcase" aria-label="Características del sistema">
        <div className="qr-features-head">
          <span className="qr-features-kicker">SUITE COMPLETA DE HERRAMIENTAS</span>
          <h2>Todo lo que tu empresa necesita para escalar</h2>
          <p>Automatizá publicaciones, atendé a tus clientes con IA y coordiná a tu equipo desde una única plataforma conectada.</p>
        </div>

        <div className="qr-features-grid">
          <div className="qr-feature-card">
            <div className="qr-feature-top">
              <div className="qr-feature-icon fb">🚀</div>
              <span className="qr-feature-badge">Facebook & Redes</span>
            </div>
            <h3>Autopost Facebook & Instagram</h3>
            <p className="qr-feature-desc">Publicación automática y masiva en todos tus canales de Meta.</p>
            <ul className="qr-feature-list">
              <li><span className="qr-feature-bullet">✓</span><div><b>Perfiles y Fan Pages:</b> publicaciones programadas automáticas.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Grupos Masivos:</b> difusión en más de 1.300+ grupos de Facebook.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Historias y Estados:</b> contenido multimedia con fotos y videos.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Atención en Messenger:</b> respuestas directas y sincronización.</div></li>
            </ul>
          </div>

          <div className="qr-feature-card">
            <div className="qr-feature-top">
              <div className="qr-feature-icon wa">📱</div>
              <span className="qr-feature-badge">WhatsApp Marketing</span>
            </div>
            <h3>Marketing & Estados WhatsApp</h3>
            <p className="qr-feature-desc">Mantené activa tu audiencia con estados programados y campañas.</p>
            <ul className="qr-feature-list">
              <li><span className="qr-feature-bullet">✓</span><div><b>Autopost de Estados:</b> videos, fotos y estilos de texto automáticos.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Campañas Masivas:</b> personalizadas con variables dinámicas.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Grupos de WhatsApp:</b> difusión masiva con intervalos inteligentes.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Cola Resiliente:</b> reanudación y reintentos ante caídas.</div></li>
            </ul>
          </div>

          <div className="qr-feature-card">
            <div className="qr-feature-top">
              <div className="qr-feature-icon bot">🤖</div>
              <span className="qr-feature-badge">Atención 24/7 & IA</span>
            </div>
            <h3>Chatbots & Flujos con Menú</h3>
            <p className="qr-feature-desc">Guía interactiva y derivación automática a cada área de la empresa.</p>
            <ul className="qr-feature-list">
              <li><span className="qr-feature-bullet">✓</span><div><b>Menú Numérico:</b> opciones 1️⃣ Ventas, 2️⃣ Compras, 3️⃣ Asistencia...</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Derivación a Departamentos:</b> asignación inmediata a cada área.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Niro IA Integrado:</b> respuestas fluidas en lenguaje natural.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Traspaso a Humanos:</b> paso fluido y transparente a tus asesores.</div></li>
            </ul>
          </div>

          <div className="qr-feature-card">
            <div className="qr-feature-top">
              <div className="qr-feature-icon crm">📊</div>
              <span className="qr-feature-badge">Pipeline Comercial</span>
            </div>
            <h3>CRM Visual Kanban en Vivo</h3>
            <p className="qr-feature-desc">Embudo de ventas interactivo para organizar y cerrar prospectos.</p>
            <ul className="qr-feature-list">
              <li><span className="qr-feature-bullet">✓</span><div><b>Tablero Kanban:</b> etapas Abiertas, Pendientes, Interesados, Clientes.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Leads Unificados:</b> sincronización de contactos de WhatsApp y Facebook.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Gestión Comercial:</b> pedidos, notas internas y etiquetas rápidas.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Tiempo Real:</b> actualización instantánea por WebSockets.</div></li>
            </ul>
          </div>

          <div className="qr-feature-card qr-feature-card-span-2">
            <div className="qr-feature-top">
              <div className="qr-feature-icon sec">👥</div>
              <span className="qr-feature-badge">Central Multiagente</span>
            </div>
            <h3>Seguridad & Trabajo en Equipo</h3>
            <p className="qr-feature-desc">Varios asesores atendiendo una misma línea con permisos estrictos.</p>
            <ul className="qr-feature-list">
              <li><span className="qr-feature-bullet">✓</span><div><b>Acceso QR de Administrador:</b> sesión segura por navegador.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Acceso para Agentes:</b> correo y contraseña individuales sin celular físico.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Permisos por Módulo:</b> control de acceso a Facebook, CRM y campañas.</div></li>
              <li><span className="qr-feature-bullet">✓</span><div><b>Trazabilidad Total:</b> registro y auditoría de cada acción.</div></li>
            </ul>
          </div>
        </div>

        <div className="qr-stats-strip">
          <div className="qr-stats-item">
            <strong>+1.300</strong>
            <span>Grupos de Facebook integrados</span>
          </div>
          <div className="qr-stats-item">
            <strong>24 / 7</strong>
            <span>Autopost de Estados y Campañas</span>
          </div>
          <div className="qr-stats-item">
            <strong>5 Áreas</strong>
            <span>Derivación automática en Chatbots</span>
          </div>
          <div className="qr-stats-item">
            <strong>100%</strong>
            <span>Sincronización Multicanal en Tiempo Real</span>
          </div>
        </div>
      </section>

      <footer className="qr-login-footer"><span>© Niro Enterprise</span><span>Tu empresa, más cerca de las personas.</span><span>Conexión cifrada · Sesión por navegador</span></footer>
    </div>
  );
}
