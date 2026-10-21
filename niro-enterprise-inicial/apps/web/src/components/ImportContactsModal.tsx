import { FormEvent, useMemo, useRef, useState } from 'react';
import { apiPost, apiUpload, ApiError } from '../lib/api';
import { Modal } from './Modal';
import { Ui } from './Ui';
import { groupSegments, type CrmSegment } from './crm/segments';

interface PreviewRow { line: number; raw: string; name: string | null; phone: string | null; valid: boolean; reason: string | null; exists: boolean }
interface Preview {
  rows: PreviewRow[];
  recipients: { phone: string; name: string | null }[];
  summary: { total: number; valid: number; existing: number; fresh: number; duplicates: number; invalid: number; truncated: boolean };
}
interface ImportResult {
  total: number; created: number; existing: number; updated: number; tags: string[];
  stage: { id: string; label: string; created: number; moved: number; kept: number } | null;
}

const EXAMPLE = '0985768793, Juan Pérez\n595981222333, María\n982444555';
const plural = (count: number, one: string, many: string) => `${count.toLocaleString('es-PY')} ${count === 1 ? one : many}`;

/**
 * Importar contactos: se pega la lista (un número por línea, con o sin nombre) o se sube un CSV / Excel, se revisa lo
 * que se entendió y recién ahí se guarda. Opcionalmente se les pone una etiqueta y una etapa del CRM. No envía mensajes.
 */
export function ImportContactsModal({ segments, tagOptions, onClose, onImported }: {
  segments: CrmSegment[]; tagOptions: string[]; onClose: () => void; onImported: () => void;
}) {
  const [text, setText] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [segment, setSegment] = useState('');
  const [moveExisting, setMoveExisting] = useState(false);
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const groups = useMemo(() => groupSegments(segments), [segments]);
  const chosen = segments.find((item) => item.id === segment);

  async function review(run: () => Promise<Preview>) {
    setBusy(true); setError(null);
    try { setPreview(await run()); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo leer la lista. Probá de nuevo.'); }
    finally { setBusy(false); }
  }
  function reviewText(e: FormEvent) {
    e.preventDefault();
    if (!text.trim()) { setError('Pegá al menos un número, o elegí un archivo.'); return; }
    setFileName(null);
    review(() => apiPost<Preview>('/api/org/contacts/import/preview', { text }));
  }
  function reviewFile(file: File | undefined) {
    if (!file) return;
    setFileName(file.name);
    const form = new FormData();
    form.append('file', file);
    review(() => apiUpload<Preview>('/api/org/contacts/import/preview', form));
    if (fileInput.current) fileInput.current.value = '';
  }
  function addTag(value: string) {
    const tag = value.replace(/\s+/g, ' ').trim().slice(0, 30);
    if (tag && !tags.some((item) => item.toLowerCase() === tag.toLowerCase()) && tags.length < 10) setTags([...tags, tag]);
    setTagDraft('');
  }
  async function save() {
    if (!preview) return;
    setBusy(true); setError(null);
    try {
      const pending = tagDraft.trim() ? [...tags, tagDraft.trim()] : tags;
      setResult(await apiPost<ImportResult>('/api/org/contacts/import', { recipients: preview.recipients, tags: pending, segment: segment || null, moveExisting }));
      onImported();
    } catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudieron importar los contactos.'); }
    finally { setBusy(false); }
  }

  if (result) {
    return (
      <Modal title="Contactos importados" onClose={onClose} className="contact-import-modal">
        <div className="contact-import">
          <div className="contact-import-done">
            <Ui name="check" size={22} />
            <div>
              <strong>{plural(result.total, 'contacto listo', 'contactos listos')} en tu libreta</strong>
              <span>{plural(result.created, 'nuevo', 'nuevos')} · {plural(result.existing, 'ya estaba', 'ya estaban')}{result.updated ? ` (${plural(result.updated, 'actualizado', 'actualizados')} con nombre o etiquetas)` : ''}</span>
            </div>
          </div>
          {result.tags.length > 0 && <p className="contact-import-note"><Ui name="tag" size={14} /> Etiquetas puestas: {result.tags.map((tag) => `#${tag}`).join(' · ')}</p>}
          {result.stage && (
            <p className="contact-import-note">
              <Ui name="flow" size={14} /> CRM «{result.stage.label}»: {plural(result.stage.created, 'entró', 'entraron')} a la etapa
              {result.stage.moved > 0 && ` · ${plural(result.stage.moved, 'se movió', 'se movieron')} desde otra`}
              {result.stage.kept > 0 && ` · ${plural(result.stage.kept, 'ya estaba en el tablero y conservó su etapa', 'ya estaban en el tablero y conservaron su etapa')}`}.
            </p>
          )}
          <p className="contact-import-note muted">No se envió ningún mensaje ni aviso.</p>
          <div className="contact-import-actions"><button type="button" className="btn" onClick={onClose}>Listo</button></div>
        </div>
      </Modal>
    );
  }

  if (preview) {
    const { summary } = preview;
    return (
      <Modal title="Revisá antes de importar" onClose={onClose} className="contact-import-modal">
        <div className="contact-import">
          <div className="contact-import-summary">
            <span className="ok"><b>{summary.valid.toLocaleString('es-PY')}</b> para importar</span>
            <span><b>{summary.fresh.toLocaleString('es-PY')}</b> nuevos</span>
            <span><b>{summary.existing.toLocaleString('es-PY')}</b> ya están en tu libreta</span>
            {summary.duplicates > 0 && <span className="warn"><b>{summary.duplicates.toLocaleString('es-PY')}</b> repetidos en la lista</span>}
            {summary.invalid > 0 && <span className="bad"><b>{summary.invalid.toLocaleString('es-PY')}</b> con error</span>}
          </div>
          {summary.truncated && <div className="campaign-alert error" role="alert">La lista es muy larga: se toman las primeras 10.000 líneas. Importá el resto en otra tanda.</div>}

          <div className="contact-import-table" role="table" aria-label="Vista previa de la lista">
            {preview.rows.map((row) => (
              <div key={`${row.line}-${row.raw}`} role="row" className={`contact-import-row ${row.valid ? '' : row.reason === 'Número repetido' ? 'warn' : 'bad'}`}>
                <span className="n">{row.line}</span>
                <span className="phone">{row.phone ? `+${row.phone}` : row.raw}</span>
                <span className="name">{row.valid ? row.name || 'Sin nombre' : ''}</span>
                <span className="state">{row.valid ? (row.exists ? 'Ya está' : 'Nuevo') : row.reason}</span>
              </div>
            ))}
          </div>
          {summary.total > preview.rows.length && <p className="contact-import-note muted">Se muestran las primeras {preview.rows.length} líneas de {summary.total.toLocaleString('es-PY')}.</p>}

          <div className="contact-import-options">
            <label className="field"><span>Etapa del CRM (opcional)</span>
              <select className="input" value={segment} onChange={(e) => { setSegment(e.target.value); setMoveExisting(false); }}>
                <option value="">No ponerlos en ninguna etapa</option>
                {groups.map((group) => <optgroup key={group.boardId} label={group.boardName}>{group.stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.stageName}</option>)}</optgroup>)}
              </select>
            </label>
            <div className="field"><span>Etiquetas (opcional)</span>
              <div className="contact-import-tags">
                {tags.map((tag) => <span key={tag} className="contact-chip">#{tag}<button type="button" onClick={() => setTags(tags.filter((item) => item !== tag))} aria-label={`Quitar ${tag}`}>×</button></span>)}
                <input className="input" value={tagDraft} maxLength={30} placeholder={tags.length ? 'Otra etiqueta…' : 'Ej.: lista octubre'} aria-label="Nueva etiqueta"
                  onChange={(e) => setTagDraft(e.target.value)} onBlur={() => tagDraft.trim() && addTag(tagDraft)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addTag(tagDraft); } }} />
              </div>
              {tagOptions.filter((tag) => !tags.includes(tag)).length > 0 && (
                <div className="contact-import-suggest">{tagOptions.filter((tag) => !tags.includes(tag)).slice(0, 8).map((tag) => <button type="button" key={tag} className="contact-chip suggest" onClick={() => addTag(tag)}>+ {tag}</button>)}</div>
              )}
            </div>
          </div>
          {chosen && (
            <>
              <label className="contacts-check contact-import-check">
                <input type="checkbox" checked={moveExisting} onChange={(e) => setMoveExisting(e.target.checked)} />
                Cambiar también a «{chosen.stageName}» a los contactos que ya están en «{chosen.boardName}» (si no, conservan su etapa actual).
              </label>
              {chosen.kind === 'funnel' && <p className="contact-import-note muted">En el embudo de ventas cada contacto es un chat: a los que todavía no tienen uno se les crea vacío, al final de la bandeja.</p>}
            </>
          )}
          <p className="contact-import-note"><Ui name="info" size={14} /> Importar no envía ningún mensaje ni aviso, aunque la etapa tenga su notificación activada.</p>

          {error && <div className="campaign-alert error" role="alert">{error}</div>}
          <div className="contact-import-actions">
            <button type="button" className="btn secondary" onClick={() => { setPreview(null); setError(null); }} disabled={busy}>Volver</button>
            <button type="button" className="btn" onClick={save} disabled={busy || summary.valid === 0}>{busy ? 'Importando…' : summary.valid === 0 ? 'Nada para importar' : `Importar ${plural(summary.valid, 'contacto', 'contactos')}`}</button>
          </div>
        </div>
      </Modal>
    );
  }

  return (
    <Modal title="Importar contactos" onClose={onClose} className="contact-import-modal">
      <form className="contact-import" onSubmit={reviewText}>
        <p className="contact-import-note">Pegá los números <b>uno debajo del otro</b>. Puede ir solo el número o el número y el nombre separados por coma. Se guardan siempre completos con el código de país: <b>0985768793</b>, <b>985768793</b> y <b>595985768793</b> quedan los tres como <b>+595985768793</b>.</p>
        <label className="field"><span>Lista de números</span>
          <textarea className="input" rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder={EXAMPLE} spellCheck={false} />
        </label>
        <div className="contact-import-file">
          <span>o subí un archivo</span>
          <button type="button" className="btn secondary small" onClick={() => fileInput.current?.click()} disabled={busy}><Ui name="paperclip" size={14} /> Elegir CSV o Excel</button>
          <input ref={fileInput} type="file" hidden accept=".csv,.txt,.xlsx,text/csv,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" onChange={(e) => reviewFile(e.target.files?.[0])} />
          <small>{fileName ? `Leyendo ${fileName}…` : 'Una persona por fila: una columna con el teléfono y, si querés, otra con el nombre. Excel en formato .xlsx.'}</small>
        </div>
        <p className="contact-import-note muted">Los números de otros países van con su código (por ejemplo 5491155554444). En el paso siguiente elegís la etapa del CRM y las etiquetas.</p>
        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div className="contact-import-actions">
          <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
          <button className="btn" disabled={busy}>{busy ? 'Leyendo…' : 'Revisar lista'}</button>
        </div>
      </form>
    </Modal>
  );
}
