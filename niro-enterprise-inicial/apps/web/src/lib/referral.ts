// Enlace de socio (/r/CODIGO o ?ref=CODIGO): se guarda 30 días en el navegador y se manda al iniciar el QR,
// para que el cliente nuevo quede ligado al socio que lo trajo.
const KEY = 'niro_ref';
const TTL_MS = 30 * 24 * 3600 * 1000;

export function captureReferral(code: string | null | undefined) {
  const clean = String(code || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{6,12}$/.test(clean)) return;
  try { localStorage.setItem(KEY, JSON.stringify({ code: clean, at: Date.now() })); } catch { /* sin almacenamiento */ }
}

export function getReferral(): string | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || 'null') as { code?: string; at?: number } | null;
    if (!saved || !saved.code || !saved.at || Date.now() - saved.at > TTL_MS) return null;
    return saved.code;
  } catch {
    return null;
  }
}
