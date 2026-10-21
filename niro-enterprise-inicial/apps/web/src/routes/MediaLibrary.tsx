import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiDelete, apiGet, apiPatch, apiPost, apiUpload, api, ApiError } from '../lib/api';
import { useAlerts } from '../context/AlertContext';
import { useAuth } from '../context/AuthContext';
import { can } from '../lib/permissions';
import { EmptyState, LoadingRows, PageHeader, PageShell, Panel, Pill } from '../components/PageKit';
import { Modal } from '../components/Modal';
import { Ui } from '../components/Ui';
import { FACEBOOK_BASE_ROUTE } from '../lib/facebookPanel';
import '../styles/media-library.css';

type Format = 'square' | 'vertical' | 'horizontal';
interface Asset {
  id: string; source: 'ai' | 'upload'; title: string; prompt: string | null; format: Format;
  mimeType: string; size: number; width: number | null; height: number | null;
  approved: boolean; approvedAt: string | null; cost: number | null; model: string | null;
  usedCount: number; lastUsedAt: string | null; createdAt: string; fileUrl: string;
}
interface Brand { businessName: string; colors: string[]; style: string; tone: string; avoid: string; suggestedName?: string }
interface Usage { today: number; limit: number; costToday: number; month: number; costMonth: number }
interface FormatDef { key: Format; label: string; hint: string; size: string }
interface LibraryResponse { assets: Asset[]; brand: Brand; usage: Usage; formats: FormatDef[]; canApprove: boolean; aiConfigured: boolean }

type Filter = 'all' | 'pending' | 'approved';
const FORMAT_SHORT: Record<Format, string> = { square: '1:1', vertical: '9:16', horizontal: '16:9' };
const IDEAS = [
  'Foto de producto sobre fondo limpio, luz natural, para promoción de fin de semana',
  'Banner para anunciar horario extendido, estilo moderno y colores de la marca',
  'Imagen para historia: “Nuevo ingreso”, con espacio arriba para texto',
  'Ilustración amigable para invitar a escribir por WhatsApp'
];

const fmtNumber = (n: number) => new Intl.NumberFormat('es-PY').format(Math.round(n));
const fmtDate = (iso: string) => new Date(iso).toLocaleString('es-PY', { dateStyle: 'medium', timeStyle: 'short' });
const errorText = (err: unknown) => (err instanceof ApiError || err instanceof Error ? err.message : 'Ocurrió un error');

export function MediaLibrary() {
  const { user } = useAuth();
  const { notify, confirm } = useAlerts();
  const [data, setData] = useState<LibraryResponse | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [prompt, setPrompt] = useState('');
  const [format, setFormat] = useState<Format>('square');
  const [useBrand, setUseBrand] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [showBrand, setShowBrand] = useState(false);
  const [preview, setPreview] = useState<Asset | null>(null);
  const [statusFor, setStatusFor] = useState<Asset | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const hasWhatsapp = user?.organization?.services?.whatsapp !== false;
  const hasFacebook = Boolean(user?.organization?.services?.facebook) && can(user, 'facebook');
  const canStatus = hasWhatsapp && can(user, 'statuses');

  const load = useCallback(async () => {
    try {
      setData(await apiGet<LibraryResponse>('/api/org/media-library?limit=120'));
      setError('');
    } catch (err) { setError(errorText(err)); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const assets = useMemo(() => (data?.assets || []).filter((a) => (filter === 'all' ? true : filter === 'pending' ? !a.approved : a.approved)), [data, filter]);
  const pendingCount = (data?.assets || []).filter((a) => !a.approved).length;
  const usage = data?.usage;
  const limitReached = Boolean(usage && usage.today >= usage.limit);

  async function generate() {
    if (prompt.trim().length < 5) { notify('Describí la imagen con un poco más de detalle', { tone: 'warning' }); return; }
    setGenerating(true);
    try {
      const res = await apiPost<{ asset: Asset; usage: Usage }>('/api/org/media-library/generate', { prompt: prompt.trim(), format, useBrand });
      setData((d) => (d ? { ...d, assets: [res.asset, ...d.assets], usage: res.usage } : d));
      setFilter('all');
      setPreview(res.asset);
      notify('Imagen lista. Revisala y aprobala para poder publicarla.', { tone: 'success' });
    } catch (err) { notify(errorText(err), { tone: 'error' }); }
    finally { setGenerating(false); }
  }

  async function upload(files: FileList | null) {
    if (!files || files.length === 0) return;
    const form = new FormData();
    Array.from(files).slice(0, 10).forEach((file) => form.append('files', file));
    setUploading(true);
    try {
      const res = await apiUpload<{ assets: Asset[] }>('/api/org/media-library/upload', form);
      setData((d) => (d ? { ...d, assets: [...res.assets, ...d.assets] } : d));
      notify(res.assets.length === 1 ? 'Imagen subida' : `${res.assets.length} imágenes subidas`, { tone: 'success' });
    } catch (err) { notify(errorText(err), { tone: 'error' }); }
    finally { setUploading(false); if (fileInput.current) fileInput.current.value = ''; }
  }

  function replace(asset: Asset) {
    setData((d) => (d ? { ...d, assets: d.assets.map((a) => (a.id === asset.id ? asset : a)) } : d));
    setPreview((p) => (p && p.id === asset.id ? asset : p));
  }

  async function setApproved(asset: Asset, approved: boolean) {
    try {
      const res = await apiPatch<{ asset: Asset }>(`/api/org/media-library/${asset.id}`, { approved });
      replace(res.asset);
      notify(approved ? 'Imagen aprobada: ya se puede publicar' : 'Se quitó la aprobación', { tone: 'success' });
    } catch (err) { notify(errorText(err), { tone: 'error' }); }
  }

  async function remove(asset: Asset) {
    const ok = await confirm({ title: 'Borrar imagen', message: `¿Borrar «${asset.title || 'imagen'}» de la biblioteca? Las publicaciones que ya la usaron no cambian.`, confirmLabel: 'Borrar', tone: 'danger' });
    if (!ok) return;
    try {
      await apiDelete(`/api/org/media-library/${asset.id}`);
      setData((d) => (d ? { ...d, assets: d.assets.filter((a) => a.id !== asset.id) } : d));
      setPreview(null);
    } catch (err) { notify(errorText(err), { tone: 'error' }); }
  }

  return (
    <PageShell>
      <PageHeader tone="fuchsia" icon={<Ui name="sparkles" size={22} />} title="Imágenes con IA"
        subtitle="Creá imágenes para tus publicaciones, aprobalas y usalas en Estados de WhatsApp, Facebook e Instagram"
        actions={<>
          <button className="btn secondary" onClick={() => setShowBrand(true)}><Ui name="settings" size={16} /> Identidad de marca</button>
          <button className="btn secondary" disabled={uploading} onClick={() => fileInput.current?.click()}><Ui name="plus" size={16} /> {uploading ? 'Subiendo…' : 'Subir imágenes'}</button>
          <input ref={fileInput} type="file" accept="image/jpeg,image/png,image/webp" multiple hidden onChange={(e) => upload(e.target.files)} />
        </>} />
      {error && <div className="campaign-alert error">{error}</div>}

      <Panel title="Crear una imagen">
        {!data ? <LoadingRows rows={3} /> : (
          <div className="ml-generator">
            {!data.aiConfigured && <div className="campaign-alert error">La IA de imágenes todavía no está configurada en el servidor.</div>}
            <label className="ml-label" htmlFor="ml-prompt">¿Qué imagen necesitás?</label>
            <textarea id="ml-prompt" className="input ml-prompt" rows={3} maxLength={1500} value={prompt} onChange={(e) => setPrompt(e.target.value)}
              placeholder="Ej.: Hamburguesa doble con papas sobre mesa de madera, luz cálida, para promo del viernes" />
            <div className="ml-ideas">
              {IDEAS.map((idea) => <button key={idea} type="button" className="ml-idea" onClick={() => setPrompt(idea)}>{idea}</button>)}
            </div>

            <div className="ml-formats" role="radiogroup" aria-label="Formato">
              {data.formats.map((f) => (
                <button key={f.key} type="button" role="radio" aria-checked={format === f.key} className={`ml-format ${format === f.key ? 'is-active' : ''}`} onClick={() => setFormat(f.key)}>
                  <span className={`ml-format-shape is-${f.key}`} aria-hidden="true" />
                  <span className="ml-format-text"><b>{f.label}</b><small>{f.hint}</small></span>
                </button>
              ))}
            </div>

            <label className="ml-check">
              <input type="checkbox" checked={useBrand} onChange={(e) => setUseBrand(e.target.checked)} />
              <span>Usar la identidad de mi marca {data.brand.businessName ? <b>({data.brand.businessName})</b> : <button type="button" className="ml-link" onClick={() => setShowBrand(true)}>— configurarla</button>}</span>
              {data.brand.colors.length > 0 && <span className="ml-swatches">{data.brand.colors.map((c) => <i key={c} style={{ background: c }} title={c} />)}</span>}
            </label>

            <div className="ml-generate-row">
              <button className="btn" disabled={generating || limitReached || !data.aiConfigured} onClick={generate}>
                <Ui name="sparkles" size={16} /> {generating ? 'Creando imagen… (hasta 1 minuto)' : 'Crear imagen'}
              </button>
              {usage && (
                <span className="ml-usage">
                  Hoy: <b>{usage.today}</b> de {usage.limit} imágenes · Últimos 30 días: {usage.month} ({fmtNumber(usage.costMonth)} créditos de IA)
                </span>
              )}
            </div>
            {generating && <div className="ml-progress" aria-live="polite"><span /> La IA está dibujando tu imagen. Podés seguir usando Niro; no cierres esta pestaña.</div>}
            <p className="ml-note"><Ui name="info" size={14} /><span>Las imágenes creadas con IA quedan <b>pendientes de aprobación</b>: revisalas antes de publicarlas. La IA puede equivocarse con textos, logos o detalles.</span></p>
          </div>
        )}
      </Panel>

      <Panel title="Biblioteca" actions={
        <div className="ml-tabs" role="tablist">
          {([['all', 'Todas'], ['pending', `Por aprobar${pendingCount ? ` (${pendingCount})` : ''}`], ['approved', 'Aprobadas']] as [Filter, string][]).map(([key, label]) => (
            <button key={key} role="tab" aria-selected={filter === key} className={`btn small ${filter === key ? '' : 'secondary'}`} onClick={() => setFilter(key)}>{label}</button>
          ))}
        </div>
      }>
        {!data ? <LoadingRows rows={4} /> : assets.length === 0 ? (
          <EmptyState icon={<Ui name="image" size={28} />} title={filter === 'all' ? 'Todavía no hay imágenes' : filter === 'pending' ? 'No hay imágenes por aprobar' : 'No hay imágenes aprobadas'}
            text="Creá una con IA o subí las tuyas: quedan guardadas acá para usarlas cuando quieras." />
        ) : (
          <div className="ml-grid">
            {assets.map((asset) => (
              <article key={asset.id} className="ml-card">
                <button type="button" className={`ml-thumb is-${asset.format}`} onClick={() => setPreview(asset)} aria-label={`Ver ${asset.title}`}>
                  <img src={asset.fileUrl} alt={asset.title} loading="lazy" />
                </button>
                <div className="ml-card-body">
                  <div className="ml-card-pills">
                    {asset.approved ? <Pill tone="success" dot>Aprobada</Pill> : <Pill tone="warning" dot>Por aprobar</Pill>}
                    <Pill tone={asset.source === 'ai' ? 'violet' : 'neutral'}>{asset.source === 'ai' ? 'IA' : 'Subida'}</Pill>
                    <Pill>{FORMAT_SHORT[asset.format]}</Pill>
                  </div>
                  <div className="ml-card-title" title={asset.title}>{asset.title || 'Sin título'}</div>
                  <div className="ml-card-meta">{fmtDate(asset.createdAt)}{asset.usedCount > 0 ? ` · usada ${asset.usedCount} vez${asset.usedCount === 1 ? '' : 'es'}` : ''}</div>
                  <div className="ml-card-actions">
                    {!asset.approved && data.canApprove && <button className="btn small" onClick={() => setApproved(asset, true)}><Ui name="check" size={14} /> Aprobar</button>}
                    {asset.approved && canStatus && <button className="btn small secondary" onClick={() => setStatusFor(asset)}><Ui name="smartphone" size={14} /> Estado</button>}
                    <a className="btn small secondary" href={`${asset.fileUrl}?download=1`} title="Descargar"><Ui name="download" size={14} /></a>
                    <button className="btn small secondary" onClick={() => remove(asset)} title="Borrar"><Ui name="trash" size={14} /></button>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
        {data && hasFacebook && (
          <p className="ml-note"><Ui name="info" size={14} /><span>En <Link to={`${FACEBOOK_BASE_ROUTE}/publicar`}>Facebook / Instagram → Crear publicación</Link> usá «Desde la biblioteca de Niro» para adjuntar una imagen aprobada.</span></p>
        )}
      </Panel>

      {preview && (
        <PreviewModal asset={preview} canApprove={Boolean(data?.canApprove)} canStatus={canStatus}
          onClose={() => setPreview(null)} onApprove={(v) => setApproved(preview, v)} onRemove={() => remove(preview)}
          onStatus={() => { setStatusFor(preview); setPreview(null); }}
          onVariant={() => { setPrompt(preview.prompt || ''); setFormat(preview.format); setPreview(null); window.scrollTo({ top: 0, behavior: 'smooth' }); }}
          onRename={async (title) => { try { replace((await apiPatch<{ asset: Asset }>(`/api/org/media-library/${preview.id}`, { title })).asset); } catch (err) { notify(errorText(err), { tone: 'error' }); } }} />
      )}
      {statusFor && <StatusModal asset={statusFor} onClose={() => setStatusFor(null)} onDone={() => { setStatusFor(null); load(); }} />}
      {showBrand && data && <BrandModal brand={data.brand} onClose={() => setShowBrand(false)} onSaved={(brand) => { setData((d) => (d ? { ...d, brand } : d)); setShowBrand(false); }} />}
    </PageShell>
  );
}

function PreviewModal({ asset, canApprove, canStatus, onClose, onApprove, onRemove, onStatus, onVariant, onRename }: {
  asset: Asset; canApprove: boolean; canStatus: boolean; onClose: () => void; onApprove: (v: boolean) => void; onRemove: () => void;
  onStatus: () => void; onVariant: () => void; onRename: (title: string) => void;
}) {
  const [title, setTitle] = useState(asset.title);
  return (
    <Modal title={asset.source === 'ai' ? 'Imagen creada con IA' : 'Imagen'} onClose={onClose} className="ml-preview-modal">
      <div className="ml-preview">
        <div className={`ml-preview-img is-${asset.format}`}><img src={asset.fileUrl} alt={asset.title} /></div>
        <div className="ml-preview-side">
          <label className="ml-label" htmlFor="ml-title">Nombre</label>
          <input id="ml-title" className="input" value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} onBlur={() => title.trim() !== asset.title && onRename(title.trim())} />
          <dl className="ml-facts">
            <dt>Estado</dt><dd>{asset.approved ? <Pill tone="success" dot>Aprobada</Pill> : <Pill tone="warning" dot>Por aprobar</Pill>}</dd>
            <dt>Formato</dt><dd>{FORMAT_SHORT[asset.format]}{asset.width && asset.height ? ` · ${asset.width}×${asset.height}px` : ''}</dd>
            <dt>Origen</dt><dd>{asset.source === 'ai' ? `IA${asset.cost !== null ? ` · ${fmtNumber(asset.cost)} créditos` : ''}` : 'Subida por tu equipo'}</dd>
            <dt>Creada</dt><dd>{fmtDate(asset.createdAt)}</dd>
            {asset.usedCount > 0 && <><dt>Usada</dt><dd>{asset.usedCount} vez{asset.usedCount === 1 ? '' : 'es'}</dd></>}
          </dl>
          {asset.prompt && <><div className="ml-label">Pedido a la IA</div><p className="ml-prompt-text">{asset.prompt}</p></>}
          {!asset.approved && <p className="ml-note"><Ui name="alert" size={14} /><span>Revisá textos, logos y detalles antes de aprobar.</span></p>}
          <div className="ml-preview-actions">
            {canApprove && (asset.approved
              ? <button className="btn secondary" onClick={() => onApprove(false)}>Quitar aprobación</button>
              : <button className="btn" onClick={() => onApprove(true)}><Ui name="check" size={16} /> Aprobar</button>)}
            {asset.approved && canStatus && <button className="btn secondary" onClick={onStatus}><Ui name="smartphone" size={16} /> Publicar en Estado</button>}
            {asset.source === 'ai' && asset.prompt && <button className="btn secondary" onClick={onVariant}><Ui name="refresh" size={16} /> Crear otra parecida</button>}
            <a className="btn secondary" href={`${asset.fileUrl}?download=1`}><Ui name="download" size={16} /> Descargar</a>
            <button className="btn danger" onClick={onRemove}><Ui name="trash" size={16} /> Borrar</button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function toLocalInput(date: Date) {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function StatusModal({ asset, onClose, onDone }: { asset: Asset; onClose: () => void; onDone: () => void }) {
  const { notify } = useAlerts();
  const [caption, setCaption] = useState('');
  const [mode, setMode] = useState<'NOW' | 'SCHEDULED'>('NOW');
  const [when, setWhen] = useState(toLocalInput(new Date(Date.now() + 60 * 60 * 1000)));
  const [busy, setBusy] = useState(false);
  async function submit() {
    setBusy(true);
    try {
      await apiPost('/api/org/media-library/' + asset.id + '/whatsapp-status', { caption: caption.trim() || undefined, mode, scheduledAt: mode === 'SCHEDULED' ? new Date(when).toISOString() : undefined });
      notify(mode === 'NOW' ? 'Publicando el Estado… lo ves en «Estados WhatsApp»' : 'Estado programado', { tone: 'success' });
      onDone();
    } catch (err) { notify(errorText(err), { tone: 'error' }); }
    finally { setBusy(false); }
  }
  return (
    <Modal title="Publicar en Estado de WhatsApp" onClose={onClose}>
      <div className="ml-status">
        <img src={asset.fileUrl} alt="" className={`ml-status-img is-${asset.format}`} />
        <div className="ml-status-form">
          <label className="ml-label" htmlFor="ml-caption">Texto (opcional)</label>
          <textarea id="ml-caption" className="input" rows={3} maxLength={700} value={caption} onChange={(e) => setCaption(e.target.value)} placeholder="Ej.: ¡Este finde 2x1! Escribinos para reservar." />
          <div className="ml-tabs">
            <button className={`btn small ${mode === 'NOW' ? '' : 'secondary'}`} onClick={() => setMode('NOW')}>Publicar ahora</button>
            <button className={`btn small ${mode === 'SCHEDULED' ? '' : 'secondary'}`} onClick={() => setMode('SCHEDULED')}>Programar</button>
          </div>
          {mode === 'SCHEDULED' && <input type="datetime-local" className="input" value={when} min={toLocalInput(new Date())} onChange={(e) => setWhen(e.target.value)} aria-label="Fecha y hora" />}
          <small className="ml-note">Se publica para todos tus contactos, con la misma línea de WhatsApp conectada. {asset.format !== 'vertical' && 'Para Estados conviene el formato vertical 9:16.'}</small>
          <div className="ml-preview-actions">
            <button className="btn" disabled={busy} onClick={submit}>{busy ? 'Enviando…' : mode === 'NOW' ? 'Publicar' : 'Programar'}</button>
            <button className="btn secondary" onClick={onClose}>Cancelar</button>
          </div>
        </div>
      </div>
    </Modal>
  );
}

function BrandModal({ brand, onClose, onSaved }: { brand: Brand; onClose: () => void; onSaved: (b: Brand) => void }) {
  const { notify } = useAlerts();
  const [form, setForm] = useState<Brand>({ ...brand, businessName: brand.businessName || brand.suggestedName || '' });
  const [busy, setBusy] = useState(false);
  const set = (patch: Partial<Brand>) => setForm((f) => ({ ...f, ...patch }));
  async function save() {
    setBusy(true);
    try {
      const res = await api<{ brand: Brand }>('/api/org/media-library/brand', { method: 'PUT', body: JSON.stringify({ businessName: form.businessName, colors: form.colors, style: form.style, tone: form.tone, avoid: form.avoid }), headers: { 'Content-Type': 'application/json' } });
      notify('Identidad de marca guardada', { tone: 'success' });
      onSaved(res.brand);
    } catch (err) { notify(errorText(err), { tone: 'error' }); }
    finally { setBusy(false); }
  }
  return (
    <Modal title="Identidad de marca" onClose={onClose}>
      <div className="ml-brand">
        <p className="ml-note">Se suma sola a cada pedido a la IA para que las imágenes salgan con el estilo de tu negocio.</p>
        <label className="ml-label" htmlFor="b-name">Nombre del negocio</label>
        <input id="b-name" className="input" maxLength={80} value={form.businessName} onChange={(e) => set({ businessName: e.target.value })} />
        <div className="ml-label">Colores de la marca (hasta 5)</div>
        <div className="ml-colors">
          {form.colors.map((c, i) => (
            <span key={i} className="ml-color">
              <input type="color" value={c} onChange={(e) => set({ colors: form.colors.map((x, j) => (j === i ? e.target.value : x)) })} aria-label={`Color ${i + 1}`} />
              <button type="button" className="ml-link" onClick={() => set({ colors: form.colors.filter((_, j) => j !== i) })} aria-label="Quitar color">×</button>
            </span>
          ))}
          {form.colors.length < 5 && <button type="button" className="btn small secondary" onClick={() => set({ colors: [...form.colors, '#25D366'] })}><Ui name="plus" size={14} /> Color</button>}
        </div>
        <label className="ml-label" htmlFor="b-style">Estilo visual</label>
        <input id="b-style" className="input" maxLength={300} value={form.style} onChange={(e) => set({ style: e.target.value })} placeholder="Ej.: fotografía real, minimalista, fondos claros" />
        <label className="ml-label" htmlFor="b-tone">Tono</label>
        <input id="b-tone" className="input" maxLength={200} value={form.tone} onChange={(e) => set({ tone: e.target.value })} placeholder="Ej.: cercano y alegre" />
        <label className="ml-label" htmlFor="b-avoid">Qué evitar</label>
        <input id="b-avoid" className="input" maxLength={300} value={form.avoid} onChange={(e) => set({ avoid: e.target.value })} placeholder="Ej.: textos largos, personas, fondos oscuros" />
        <div className="ml-preview-actions">
          <button className="btn" disabled={busy} onClick={save}>{busy ? 'Guardando…' : 'Guardar'}</button>
          <button className="btn secondary" onClick={onClose}>Cancelar</button>
        </div>
      </div>
    </Modal>
  );
}
