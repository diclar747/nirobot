import { useEffect, useRef, useState } from 'react';

// "Entrar con Google" con Google Identity Services (script oficial gsi/client).
// Se muestra solo si VITE_GOOGLE_CLIENT_ID está configurado; si no, no se renderiza
// nada y el acceso por QR y por contraseña siguen funcionando igual que siempre.

const GSI_SRC = 'https://accounts.google.com/gsi/client';

// Tipado mínimo de la API global de Google Identity Services.
interface GoogleCredentialResponse { credential?: string }
interface GoogleId {
  initialize: (config: { client_id: string; callback: (response: GoogleCredentialResponse) => void }) => void;
  renderButton: (parent: HTMLElement, options: Record<string, unknown>) => void;
}
declare global {
  interface Window { google?: { accounts?: { id?: GoogleId } } }
}

let scriptPromise: Promise<void> | null = null;
function loadGsiScript(): Promise<void> {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise<void>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${GSI_SRC}"]`);
    if (existing) {
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error('No se pudo cargar Google')));
      if (window.google?.accounts?.id) resolve();
      return;
    }
    const script = document.createElement('script');
    script.src = GSI_SRC;
    script.async = true;
    script.defer = true;
    script.onload = () => resolve();
    script.onerror = () => { scriptPromise = null; reject(new Error('No se pudo cargar Google')); };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export function GoogleSignInButton({
  onCredential,
  disabled
}: {
  onCredential: (credential: string) => void;
  disabled?: boolean;
}) {
  const clientId = import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined;
  const containerRef = useRef<HTMLDivElement>(null);
  const callbackRef = useRef(onCredential);
  callbackRef.current = onCredential;
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!clientId || !containerRef.current) return;
    let cancelled = false;
    loadGsiScript()
      .then(() => {
        if (cancelled || !containerRef.current) return;
        const id = window.google?.accounts?.id;
        if (!id) { setFailed(true); return; }
        id.initialize({
          client_id: clientId,
          callback: (response) => { if (response.credential) callbackRef.current(response.credential); }
        });
        containerRef.current.innerHTML = '';
        id.renderButton(containerRef.current, {
          type: 'standard',
          theme: 'outline',
          size: 'large',
          text: 'continue_with',
          shape: 'pill',
          logo_alignment: 'center',
          width: 280
        });
      })
      .catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [clientId]);

  // Sin Client ID configurado no se muestra nada: el sistema queda igual que hoy.
  if (!clientId) return null;
  if (failed) return null;

  return (
    <div className="nw-google">
      <div ref={containerRef} aria-label="Entrar con Google" style={disabled ? { opacity: 0.6, pointerEvents: 'none' } : undefined} />
    </div>
  );
}
