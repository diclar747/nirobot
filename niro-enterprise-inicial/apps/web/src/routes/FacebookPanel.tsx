import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { apiGet, refreshAccessSession } from '../lib/api';
import { FACEBOOK_BASE_ROUTE, sectionByPanelHash, sectionByRoute } from '../lib/facebookPanel';
import { EmptyState } from '../components/PageKit';
import { useTheme } from '../context/ThemeContext';

// Colores: el panel usa EXACTAMENTE los del tema de Niro. Se leen las variables del tema activo
// (styles/app-theme.css) y se escriben sobre las del panel (sus --bg, --surface, --ink, --violet...),
// así todo el sistema queda con la misma paleta y cambia junto con el selector de Niro.
const PANEL_FROM_NIRO: Array<[string, string]> = [
  ['--bg', '--bg-app'],
  ['--surface', '--bg-surface'],
  ['--surface-2', '--bg-surface-2'],
  ['--surface-3', '--bg-surface-hover'],
  ['--ink', '--text-main'],
  ['--ink-2', '--text-muted'],
  ['--muted', '--text-dim'],
  ['--faint', '--text-dim'],
  ['--line', '--border-subtle'],
  ['--line-2', '--border-color'],
  ['--violet', '--primary'],
  ['--violet-dark', '--primary-glow'],
  ['--violet-soft', '--primary-soft'],
  ['--chart', '--primary-glow'],
  ['--green', '--success'],
  ['--green-soft', '--success-soft'],
  ['--orange', '--warning'],
  ['--red', '--danger'],
  ['--red-soft', '--danger-soft'],
  ['--shadow', '--shadow-app'],
];

// Luminancia relativa (0 = negro, 1 = blanco) de un color #rrggbb; 1 si no se puede leer (no se toca).
function luminance(color: string) {
  const hex = color.trim().match(/^#([0-9a-f]{6})$/i)?.[1];
  if (!hex) return 1;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function applyAppearance(win: Window | null | undefined, theme: string) {
  try {
    const root = win?.document.documentElement;
    if (!root) return;
    // Modo claro/oscuro para las reglas del panel que dependen de él; los colores vienen de Niro.
    root.dataset.theme = theme === 'light' ? 'light' : 'dark';
    delete root.dataset.accent;
    const niro = getComputedStyle(document.documentElement);
    for (const [panelVar, niroVar] of PANEL_FROM_NIRO) {
      const value = niro.getPropertyValue(niroVar).trim();
      if (value) root.style.setProperty(panelVar, value);
    }
    root.style.setProperty('--on-accent', '#ffffff');
    // El panel usa el color principal también para íconos y textos activos: si en un tema oscuro es
    // muy apagado (grafito), se usa su variante clara para que se lea.
    if (theme !== 'light' && luminance(niro.getPropertyValue('--primary')) < 0.12) {
      const glow = niro.getPropertyValue('--primary-glow').trim();
      if (glow) root.style.setProperty('--violet', glow);
    }
  } catch { /* todavía cargando */ }
}

export function FacebookPanel() {
  const { section } = useParams();
  const navigate = useNavigate();
  const current = sectionByRoute(section);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'denied' | 'error'>('loading');
  const [src, setSrc] = useState('');
  const reopened = useRef(0);
  // El panel (iframe, mismo dominio) la llama si recibe 401: renueva la sesión de Niro y reintenta el
  // pedido, en vez de recargarse entero.
  useEffect(() => {
    const w = window as Window & { niroRefreshSession?: () => Promise<boolean> };
    w.niroRefreshSession = refreshAccessSession;
    return () => { delete w.niroRefreshSession; };
  }, []);
  const { theme } = useTheme();
  // ThemeProvider (padre) cambia data-theme en SU efecto, que corre después de este: se espera un tick
  // para leer ya los colores del tema nuevo.
  useEffect(() => {
    const timer = window.setTimeout(() => applyAppearance(frameRef.current?.contentWindow, theme), 30);
    return () => window.clearTimeout(timer);
  }, [theme]);

  // apiGet renueva la sesión de Niro si hace falta, antes de que el iframe pida /facebook/open.
  useEffect(() => {
    apiGet<{ enabled: boolean }>('/api/org/facebook/status')
      .then((res) => {
        if (!res.enabled) return setStatus('denied');
        setSrc(`/api/org/facebook/open?section=${current.panel}`);
        setStatus('ready');
      })
      .catch(() => setStatus('error'));
    // Solo al entrar: los cambios de sección van por hash (efecto de abajo).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // nginx deja pasar cada pedido del panel solo con la sesión de Niro viva: AuthContext la renueva sola
  // antes de que venza (renewSessionIfStale), aunque la persona trabaje solo dentro del iframe.

  // Sección elegida en el menú de Niro → hash del panel.
  useEffect(() => {
    const win = frameRef.current?.contentWindow;
    if (!win) return;
    try {
      if (!win.location.pathname.startsWith('/facebook')) return;
      if (sectionByPanelHash(win.location.hash).route !== current.route) win.location.hash = `#/${current.panel}`;
    } catch { /* todavía cargando */ }
  }, [current]);

  const handleLoad = () => {
    const win = frameRef.current?.contentWindow;
    if (!win) return;
    try {
      // Venció la sesión del panel → se vuelve a pedir por el puente (una sola vez seguida).
      if (win.location.pathname.endsWith('/login.html')) {
        if (reopened.current++ < 1) {
          void refreshAccessSession().then((ok) => {
            if (ok) setSrc(`/api/org/facebook/open?section=${current.panel}&r=${Date.now()}`);
            else setStatus('error');
          });
        } else setStatus('error');
        return;
      }
      if (!win.location.pathname.startsWith('/facebook')) return setStatus('error');
      reopened.current = 0;
      applyAppearance(win, theme);
      win.addEventListener('hashchange', () => {
        const next = sectionByPanelHash(win.location.hash);
        if (!window.location.pathname.endsWith(`/${next.route}`)) navigate(`${FACEBOOK_BASE_ROUTE}/${next.route}`, { replace: true });
      });
    } catch {
      setStatus('error');
    }
  };

  if (status === 'denied') {
    return <div className="page-shell"><EmptyState title="Facebook / Instagram no está habilitado" text="Tu cuenta no tiene acceso a este módulo. Pedíselo al administrador." /></div>;
  }
  if (status === 'error') {
    return <div className="page-shell"><EmptyState title="No se pudo abrir Facebook / Instagram" text="El módulo no respondió. Probá de nuevo en unos segundos." action={<button className="btn" onClick={() => window.location.reload()}>Reintentar</button>} /></div>;
  }
  return (
    <div className="fb-embed">
      {src && <iframe ref={frameRef} src={src} title={`Facebook / Instagram — ${current.label}`} onLoad={handleLoad} />}
    </div>
  );
}
