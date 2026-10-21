import { FormEvent, useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { apiGet, apiPatch, ApiError } from '../lib/api';
import type { BusinessHours, BusinessHoursRange, OwnOrganization } from '../types';
import { useAuth } from '../context/AuthContext';
import { LoadingRows, PageHeader, PageShell, Panel, StatCard, StatGrid } from '../components/PageKit';
import { IconBuilding, IconSettings, IconUsers } from '../components/icons';
import { SyncSettings } from '../components/SyncSettings';
import { WhatsAppConnectModal } from '../components/WhatsAppConnectModal';

export function OrgSettings() {
  const { user: me } = useAuth();
  const [org, setOrg] = useState<OwnOrganization | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const isOwner = me?.role === 'OWNER';

  async function load() {
    setLoading(true);
    try {
      const data = await apiGet<{ organization: OwnOrganization }>('/api/org');
      setOrg(data.organization);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo cargar la organización');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  const header = (
    <PageHeader tone="slate" hero={{ eyebrow: 'Configuración', title: 'Tu empresa, a tu manera.', text: 'Perfil de la empresa, asistente IA, sincronización con WhatsApp y widget para tu sitio web.', features: [{ icon: 'building', label: 'Perfil' }, { icon: 'sparkles', label: 'Asistente IA' }, { icon: 'globe', label: 'Widget web' }], art: ['settings', 'building', 'globe'] }}
      icon={<IconSettings />}
      title="Ajustes de la organización"
      subtitle="Perfil de la empresa, asistente IA y widget para tu sitio web."
    />
  );

  if (loading) {
    return (
      <PageShell narrow>
        {header}
        <Panel flush>
          <LoadingRows rows={3} />
        </Panel>
      </PageShell>
    );
  }
  if (!org) {
    return (
      <PageShell narrow>
        {header}
        <div className="alert error">{error || 'No se pudo cargar la organización'}</div>
      </PageShell>
    );
  }

  const usagePct = org.maxUsers ? Math.round(((org.userCount ?? 0) / org.maxUsers) * 100) : 0;

  return (
    <PageShell narrow>
      {header}
      {error && <div className="alert error">{error}</div>}
      {success && <div className="alert success">{success}</div>}

      <StatGrid>
        <StatCard label="Plan" value={org.planTier} hint="Suscripción actual" tone="violet" icon={<IconBuilding />} />
        <StatCard
          label="Usuarios"
          value={`${org.userCount ?? 0} / ${org.maxUsers}`}
          hint={`${usagePct}% del cupo utilizado`}
          tone={usagePct >= 90 ? 'danger' : usagePct >= 70 ? 'warning' : 'success'}
          icon={<IconUsers />}
        />
      </StatGrid>

      {me?.organization?.services?.whatsapp !== false && <ConnectionsCard canManage={me?.role === 'OWNER' || me?.role === 'ADMIN'} />}
      <ProfileCard org={org} isOwner={isOwner} onSaved={(name) => { setOrg({ ...org, name }); setSuccess('Perfil actualizado'); }} onError={setError} />
      <TranscriptionCard org={org} onSaved={(settings) => { setOrg({ ...org, settings }); setSuccess('Ajustes actualizados'); }} onError={setError} />
      <CrmNotificationsCard org={org} onSaved={(settings) => { setOrg({ ...org, settings }); setSuccess(settings?.crmNotificationsEnabled ? 'Notificaciones del CRM activadas' : 'Notificaciones del CRM desactivadas'); }} onError={setError} />
      <InboundFilesCard org={org} onSaved={(settings) => { setOrg({ ...org, settings }); setSuccess(settings?.allowInboundApps ? 'Se reciben aplicaciones Android (.apk)' : 'Ya no se reciben aplicaciones Android (.apk)'); }} onError={setError} />
      <BusinessHoursCard org={org} onSaved={(settings) => { setOrg({ ...org, settings }); setSuccess('Horario de atención guardado'); }} onError={setError} />
      <SyncSettings />
      <WidgetEmbedCard slug={org.slug} />
    </PageShell>
  );
}

// Conexiones → WhatsApp: estado del número de la empresa y botón para conectar/reconectar por QR,
// sin salir del sistema. Reusa el flujo logueado (/api/org/whatsapp/*): no crea otra organización.
interface WaStatus { status: 'disconnected' | 'connecting' | 'qr' | 'connected'; phone: string | null; lastError?: string | null }

function ConnectionsCard({ canManage }: { canManage: boolean }) {
  const location = useLocation();
  const [status, setStatus] = useState<WaStatus | null>(null);
  const [loading, setLoading] = useState(true);
  // Google recién registrado llega acá con la orden de abrir el QR enseguida.
  const [showModal, setShowModal] = useState(Boolean((location.state as { connectWhatsapp?: boolean } | null)?.connectWhatsapp));

  async function loadStatus() {
    try {
      const data = await apiGet<WaStatus>('/api/org/whatsapp/status');
      setStatus(data);
    } catch {
      setStatus(null);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { loadStatus(); }, []);

  const connected = status?.status === 'connected';
  const inProgress = status?.status === 'connecting' || status?.status === 'qr';

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Conexiones · WhatsApp</h3>
      <p className="muted" style={{ marginTop: -8, marginBottom: 14, fontSize: 13, lineHeight: 1.5 }}>
        Conectá el número de WhatsApp de tu empresa escaneando un código QR, sin salir del sistema. Es la misma línea que atiende la bandeja.
      </p>
      {loading ? (
        <p className="muted" style={{ fontSize: 13 }}>Cargando estado…</p>
      ) : (
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <span className={`badge ${connected ? 'active' : inProgress ? 'role' : 'inactive'}`}>
            {connected ? `Conectado${status?.phone ? ` · +${status.phone}` : ''}` : inProgress ? 'Conectando…' : 'Desconectado'}
          </span>
          {canManage ? (
            <button type="button" className="btn" onClick={() => setShowModal(true)}>
              {connected ? 'Reconectar o cambiar número' : 'Conectar WhatsApp'}
            </button>
          ) : (
            <span className="muted" style={{ fontSize: 12 }}>Solo el propietario o un administrador puede conectar WhatsApp.</span>
          )}
        </div>
      )}
      {status?.lastError && !connected && (
        <p className="muted" style={{ fontSize: 12, marginTop: 10 }}>{status.lastError}</p>
      )}
      {showModal && <WhatsAppConnectModal onClose={() => { setShowModal(false); loadStatus(); }} />}
    </div>
  );
}

function ProfileCard({
  org,
  isOwner,
  onSaved,
  onError
}: {
  org: OwnOrganization;
  isOwner: boolean;
  onSaved: (name: string) => void;
  onError: (msg: string | null) => void;
}) {
  const [name, setName] = useState(org.name);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    onError(null);
    setSubmitting(true);
    try {
      await apiPatch('/api/org', { name });
      onSaved(name);
    } catch (err) {
      onError(err instanceof ApiError ? err.message : 'No se pudo guardar el perfil');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form className="card" onSubmit={handleSubmit}>
      <h3 style={{ marginTop: 0 }}>Perfil</h3>
      <div className="field">
        <label htmlFor="org-name">Nombre</label>
        <input
          id="org-name"
          className="input"
          required
          disabled={!isOwner}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
      </div>
      <div className="field">
        <label>Slug</label>
        <input className="input" value={org.slug} disabled />
      </div>
      {isOwner ? (
        <button className="btn" type="submit" disabled={submitting}>
          {submitting ? 'Guardando…' : 'Guardar perfil'}
        </button>
      ) : (
        <p className="muted" style={{ fontSize: 12 }}>
          Solo el propietario puede editar el perfil.
        </p>
      )}
    </form>
  );
}

function TranscriptionCard({ org, onSaved, onError }: { org: OwnOrganization; onSaved: (settings: OwnOrganization['settings']) => void; onError: (msg: string | null) => void }) {
  const enabled = Boolean(org.settings?.autoTranscribeAudio);
  const configured = org.settings?.niroAiConfigured !== false;
  const [saving, setSaving] = useState(false);

  async function toggle(next: boolean) {
    onError(null);
    setSaving(true);
    try {
      const data = await apiPatch<{ settings: OwnOrganization['settings'] }>('/api/org/settings', { autoTranscribeAudio: next });
      onSaved(data.settings);
    } catch (err) {
      onError(err instanceof ApiError ? err.message : 'No se pudo guardar la configuración');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Transcripción de audios</h3>
      <p className="muted" style={{ marginTop: -8, marginBottom: 14, fontSize: 13, lineHeight: 1.5 }}>
        Cuando un cliente te manda un audio, el sistema lo transcribe con Niro IA y muestra el <b>texto debajo del audio</b> en el chat, así lo leés sin necesidad de escucharlo.
      </p>
      <label className="transcribe-switch">
        <input type="checkbox" role="switch" checked={enabled} disabled={saving || !configured} onChange={(e) => toggle(e.target.checked)} />
        <span className="transcribe-track" />
        <span><b>Transcribir audios automáticamente</b><small>{enabled ? 'Activado: los audios nuevos se transcriben solos.' : 'Desactivado: podés transcribir un audio puntual con el botón “Transcribir” del chat.'}</small></span>
      </label>
      {!configured && <div className="alert error" style={{ marginTop: 12 }}>Falta configurar la API de Niro IA en el servidor, por eso no se puede activar.</div>}
      <p className="muted" style={{ fontSize: 12, margin: '12px 0 0' }}>Cada audio transcripto consume créditos de Niro IA. Los audios anteriores no se transcriben solos.</p>
    </div>
  );
}

// Interruptor general de los avisos por cambio de etapa. Además hay uno por tablero y otro por etapa: sale un
// mensaje solo si los tres están prendidos.
function CrmNotificationsCard({ org, onSaved, onError }: { org: OwnOrganization; onSaved: (settings: OwnOrganization['settings']) => void; onError: (msg: string | null) => void }) {
  const enabled = Boolean(org.settings?.crmNotificationsEnabled);
  const [saving, setSaving] = useState(false);

  async function toggle(next: boolean) {
    onError(null);
    setSaving(true);
    try {
      const data = await apiPatch<{ settings: OwnOrganization['settings'] }>('/api/org/settings', { crmNotificationsEnabled: next });
      onSaved(data.settings);
    } catch (err) {
      onError(err instanceof ApiError ? err.message : 'No se pudo guardar la configuración');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Notificaciones del CRM</h3>
      <p className="muted" style={{ marginTop: -8, marginBottom: 14, fontSize: 13, lineHeight: 1.5 }}>
        Enviá un mensaje automático al contacto cuando su tarjeta cambie de etapa en un tablero. El texto de cada etapa se escribe en el tablero, con el engranaje de la columna.
      </p>
      <label className="transcribe-switch">
        <input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={(e) => toggle(e.target.checked)} />
        <span className="transcribe-track" />
        <span><b>Activar notificaciones del CRM</b><small>{enabled ? 'Activado: avisan los tableros y las etapas que tengan su propio aviso prendido.' : 'Desactivado: mover tarjetas no le envía nada a nadie.'}</small></span>
      </label>
      <p className="muted" style={{ fontSize: 12, margin: '12px 0 0' }}>
        Este es el interruptor general. Cada tablero y cada etapa tienen además el suyo, y todos empiezan apagados. Al desactivarlo se cancelan los avisos que estuvieran en cola. <Link to="/board">Ir a los tableros</Link>
      </p>
    </div>
  );
}

// Qué archivos se guardan cuando un contacto los manda por WhatsApp. Fotos, audios, videos, PDF, Office y
// comprimidos entran siempre. Las aplicaciones Android también vienen activadas; la empresa las puede apagar.
function InboundFilesCard({ org, onSaved, onError }: { org: OwnOrganization; onSaved: (settings: OwnOrganization['settings']) => void; onError: (msg: string | null) => void }) {
  const enabled = org.settings?.allowInboundApps !== false;
  const maxMb = org.settings?.inboundFileMaxMb || 100;
  const [saving, setSaving] = useState(false);

  async function toggle(next: boolean) {
    onError(null);
    setSaving(true);
    try {
      const data = await apiPatch<{ settings: OwnOrganization['settings'] }>('/api/org/settings', { allowInboundApps: next });
      onSaved(data.settings);
    } catch (err) {
      onError(err instanceof ApiError ? err.message : 'No se pudo guardar la configuración');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Archivos recibidos por WhatsApp</h3>
      <p className="muted" style={{ marginTop: -8, marginBottom: 14, fontSize: 13, lineHeight: 1.5 }}>
        Fotos, audios, videos, PDF y documentos de Office se guardan siempre en el chat. Los archivos comprimidos (<b>.zip, .rar, .7z</b>) también, hasta {maxMb} MB cada uno. Los programas y scripts (.exe, .html y similares) no se guardan nunca.
      </p>
      <label className="transcribe-switch">
        <input type="checkbox" role="switch" checked={enabled} disabled={saving} onChange={(e) => toggle(e.target.checked)} />
        <span className="transcribe-track" />
        <span><b>Recibir aplicaciones Android (.apk)</b><small>{enabled ? `Activado: los .apk de hasta ${maxMb} MB quedan en el chat para descargar.` : 'Desactivado: si alguien manda un .apk, el chat avisa que no se guardó y el archivo queda solo en el teléfono.'}</small></span>
      </label>
      <p className="muted" style={{ fontSize: 12, margin: '12px 0 0' }}>
        Un .apk es un programa que se instala en un teléfono: abrí únicamente los que vengan de gente de confianza. Si tu equipo no necesita recibirlos, podés apagar esta opción. Los archivos que no se guardaron mientras estaba apagada hay que pedir que los reenvíen.
      </p>
    </div>
  );
}

const DAYS: [string, string][] = [['1', 'Lunes'], ['2', 'Martes'], ['3', 'Miércoles'], ['4', 'Jueves'], ['5', 'Viernes'], ['6', 'Sábado'], ['0', 'Domingo']];
const DEFAULT_AWAY = 'Gracias por escribirnos. En este momento estamos fuera de nuestro horario de atención: te respondemos apenas volvamos. 🙌';

function BusinessHoursCard({ org, onSaved, onError }: { org: OwnOrganization; onSaved: (settings: OwnOrganization['settings']) => void; onError: (msg: string | null) => void }) {
  const initial: BusinessHours = org.settings?.businessHours || { enabled: false, timezone: 'America/Asuncion', days: {}, message: DEFAULT_AWAY, pauseBot: false };
  const [form, setForm] = useState<BusinessHours>(() => ({
    ...initial,
    // Sin horario cargado: se propone lunes a viernes 08:00–18:00 para arrancar rápido.
    days: Object.values(initial.days || {}).some((r) => r.length) ? initial.days : { '1': [{ from: '08:00', to: '18:00' }], '2': [{ from: '08:00', to: '18:00' }], '3': [{ from: '08:00', to: '18:00' }], '4': [{ from: '08:00', to: '18:00' }], '5': [{ from: '08:00', to: '18:00' }] }
  }));
  const [saving, setSaving] = useState(false);
  const setDay = (day: string, ranges: BusinessHoursRange[]) => setForm((f) => ({ ...f, days: { ...f.days, [day]: ranges } }));

  async function save(e: FormEvent) {
    e.preventDefault();
    onError(null);
    setSaving(true);
    try {
      const days = Object.fromEntries(DAYS.map(([d]) => [d, (form.days[d] || []).filter((r) => r.from && r.to)]));
      const data = await apiPatch<{ settings: OwnOrganization['settings'] }>('/api/org/settings', { businessHours: { ...form, days } });
      onSaved(data.settings);
    } catch (err) {
      onError(err instanceof ApiError ? err.message : 'No se pudo guardar el horario');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="card" onSubmit={save}>
      <h3 style={{ marginTop: 0 }}>Horario de atención</h3>
      <p className="muted" style={{ marginTop: -8, marginBottom: 14, fontSize: 13, lineHeight: 1.5 }}>
        Fuera de este horario el bot manda <b>un solo aviso</b> por conversación (como máximo cada 12 h). La IA también usa este horario cuando le preguntan.
      </p>
      <label className="transcribe-switch">
        <input type="checkbox" role="switch" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
        <span className="transcribe-track" />
        <span><b>Usar horario de atención</b><small>{form.enabled ? 'Activado (hora de Paraguay).' : 'Desactivado: el bot atiende las 24 h.'}</small></span>
      </label>
      {form.enabled && (
        <div className="bh-grid">
          {DAYS.map(([day, label]) => {
            const ranges = form.days[day] || [];
            const open = ranges.length > 0;
            return (
              <div key={day} className="bh-row">
                <label className="bh-day"><input type="checkbox" checked={open} onChange={(e) => setDay(day, e.target.checked ? [{ from: '08:00', to: '18:00' }] : [])} /> {label}</label>
                <div className="bh-ranges">
                  {!open && <span className="muted" style={{ fontSize: 12.5 }}>Cerrado</span>}
                  {ranges.map((r, i) => (
                    <span key={i} className="bh-range">
                      <input type="time" className="input" value={r.from} onChange={(e) => setDay(day, ranges.map((x, j) => (j === i ? { ...x, from: e.target.value } : x)))} aria-label={`${label} desde`} />
                      <span>a</span>
                      <input type="time" className="input" value={r.to} onChange={(e) => setDay(day, ranges.map((x, j) => (j === i ? { ...x, to: e.target.value } : x)))} aria-label={`${label} hasta`} />
                      {ranges.length > 1 && <button type="button" className="btn secondary small" onClick={() => setDay(day, ranges.filter((_, j) => j !== i))} aria-label="Quitar tramo">×</button>}
                    </span>
                  ))}
                  {open && ranges.length < 3 && <button type="button" className="btn secondary small" onClick={() => setDay(day, [...ranges, { from: '14:00', to: '18:00' }])}>+ tramo</button>}
                </div>
              </div>
            );
          })}
          <div className="field" style={{ marginTop: 8 }}>
            <label htmlFor="bh-message">Aviso fuera de horario</label>
            <textarea id="bh-message" className="input" rows={3} maxLength={1000} value={form.message} onChange={(e) => setForm({ ...form, message: e.target.value })} />
          </div>
          <label className="bh-day"><input type="checkbox" checked={form.pauseBot} onChange={(e) => setForm({ ...form, pauseBot: e.target.checked })} /> Fuera de horario, el bot y la IA solo mandan el aviso (no siguen conversando)</label>
        </div>
      )}
      <button className="btn" type="submit" disabled={saving} style={{ marginTop: 14 }}>{saving ? 'Guardando…' : 'Guardar horario'}</button>
    </form>
  );
}

function WidgetEmbedCard({ slug }: { slug: string }) {
  const [copied, setCopied] = useState(false);
  const snippet = `<script src="${window.location.origin}/widget.js" data-org="${slug}" async><\/script>`;

  async function copy() {
    try {
      await navigator.clipboard.writeText(snippet);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // clipboard access can be blocked by the browser; the snippet is still selectable by hand
    }
  }

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>Widget de chat para tu sitio</h3>
      <p className="muted" style={{ fontSize: 13, marginTop: -6 }}>
        Pegá esta línea antes de <code>&lt;/body&gt;</code> en tu sitio web para mostrar el chat de {slug}.
      </p>
      <pre
        style={{
          background: 'var(--surface-2)',
          border: '1px solid var(--line)',
          borderRadius: 10,
          padding: '10px 12px',
          fontSize: 12,
          overflowX: 'auto',
          margin: 0
        }}
      >
        {snippet}
      </pre>
      <button className="btn secondary small" style={{ marginTop: 10 }} onClick={copy} type="button">
        {copied ? 'Copiado ✓' : 'Copiar código'}
      </button>
    </div>
  );
}
