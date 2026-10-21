import { FormEvent, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { apiUpload, ApiError } from '../../lib/api';
import { PageHeader, PageShell, Panel, Pill } from '../PageKit';
import { Ui } from '../Ui';
import { APPLICATION_STATE, fmtDate, MEMBERSHIP_LABEL, type ApplicationState, type Terms } from './types';

interface Mismatch { field: 'name' | 'phone'; label: string; profile: string | null; application: string }

const norm = (value: string) => value.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9ñ ]/g, ' ').replace(/\s+/g, ' ').trim();
const digits = (value: string) => value.replace(/\D/g, '');
/** Mayor de edad: la fecha más reciente que se puede elegir es la de hace 18 años. */
const adultLimit = () => { const d = new Date(); d.setFullYear(d.getFullYear() - 18); return d.toISOString().slice(0, 10); };

/** Menú «Socios» antes de la aprobación: requisitos y formulario, solicitud en revisión, correcciones o rechazo. */
export function PartnerOnboarding({ data, onChanged }: { data: ApplicationState; onChanged: () => void }) {
  const { state, application, membership, policy } = data;
  // Con correcciones pedidas el formulario ya está abierto; sin solicitud o rechazada se abre con el botón.
  const [formOpen, setFormOpen] = useState(state === 'needs_changes' && data.canSubmit);
  const status = application ? APPLICATION_STATE[state === 'suspended' ? 'suspended' : application.status] : null;

  return (
    <PageShell>
      <PageHeader tone="emerald" icon={<Ui name="crown" size={22} />} title="Programa de socios"
        subtitle={`Recomendá Niro y ganá el ${policy.rate} % de cada pago confirmado de tus referidos`}
        hero={{ eyebrow: 'Socios', title: 'Solicitá ser socio y empezá a ganar por tus referidos.', compact: true }} />

      {state === 'submitted' && (
        <div className="partner-status tone-warning">
          <Ui name="clock" size={22} />
          <div>
            <h2>Tu solicitud está en revisión</h2>
            <p>La enviaste el <b>{fmtDate(application?.submittedAt)}</b>. La administración de Niro revisa tus datos y tu documento; te avisamos acá y con una notificación cuando haya una respuesta. Enviar la solicitud todavía no te habilita como socio.</p>
            {status && <Pill tone={status.tone} dot>{status.label}</Pill>}
          </div>
        </div>
      )}

      {state === 'needs_changes' && (
        <div className="partner-status tone-primary">
          <Ui name="edit" size={22} />
          <div>
            <h2>Tu solicitud requiere correcciones</h2>
            {application?.reviewNote
              ? <><p>Observaciones de la administración ({fmtDate(application.reviewedAt)}):</p><blockquote>{application.reviewNote}</blockquote></>
              : <p>La administración pidió corregir la solicitud.</p>}
            {!data.canSubmit && <p><b>{application?.applicantName || 'La persona que la envió'}</b> es quien tiene que corregirla y reenviarla.</p>}
          </div>
        </div>
      )}

      {state === 'rejected' && (
        <div className="partner-status tone-danger">
          <Ui name="x" size={22} />
          <div>
            <h2>Tu solicitud fue rechazada</h2>
            <p>Motivo ({fmtDate(application?.reviewedAt)}):</p>
            <blockquote>{application?.reviewNote || 'Sin detalle.'}</blockquote>
            <p>Si ya resolviste lo que se indica, podés volver a solicitar.</p>
          </div>
        </div>
      )}

      {state === 'suspended' && (
        <div className="partner-status tone-neutral">
          <Ui name="pause" size={22} />
          <div>
            <h2>Tu participación en el programa está suspendida</h2>
            <p>Tu solicitud sigue aprobada, pero la administración de Niro suspendió el programa para tu cuenta: por ahora no se generan comisiones ni está disponible el panel. Escribinos para revisarlo.</p>
          </div>
        </div>
      )}

      {!membership.active && state !== 'suspended' && (
        <div className="aff-warning">
          <Ui name="alert" size={18} />
          <div><b>Tu membresía de Niro no está activa ({MEMBERSHIP_LABEL[membership.state]}).</b> Podés enviar la solicitud igual, pero aunque se apruebe no vas a generar comisiones hasta activarla: los pagos de tus referidos que se confirmen con tu membresía inactiva se pierden. <Link to="/billing">Activar mi plan</Link></div>
        </div>
      )}

      {(state === 'none' || state === 'rejected') && (
        <Panel title="Requisitos para ser socio">
          <ul className="aff-terms">
            <li><Ui name="check" size={15} /> Ser mayor de 18 años y tener tu propia cuenta de Niro.</li>
            <li><Ui name="check" size={15} /> Completar tu nombre y apellido, documento, fecha de nacimiento, dirección y teléfono. Tienen que coincidir con los de tu perfil.</li>
            <li><Ui name="check" size={15} /> Adjuntar una copia legible de tu documento de identidad. Es privada: solo la ves vos y la administración de Niro.</li>
            <li><Ui name="check" size={15} /> Aceptar los términos del programa. La administración revisa la solicitud y puede aprobarla, pedirte correcciones o rechazarla.</li>
            <li><Ui name="check" size={15} /> Para generar comisiones tenés que mantener tu membresía de Niro activa: si está inactiva cuando se confirma el pago de un referido, esa comisión se pierde y no se recupera al renovar.</li>
          </ul>
          {!formOpen && data.canSubmit && (
            <div className="aff-actions" style={{ marginTop: 16 }}>
              <button className="btn" onClick={() => setFormOpen(true)}><Ui name="crown" size={16} /> {state === 'rejected' ? 'Volver a solicitar' : 'Solicitar ser socio'}</button>
            </div>
          )}
        </Panel>
      )}

      {formOpen && data.canSubmit && <ApplicationForm data={data} onDone={onChanged} />}

      {application && data.isApplicant && state !== 'none' && !formOpen && <Summary data={data} />}

      {application?.events && application.events.length > 0 && (
        <Panel title="Historial de tu solicitud">
          <ol className="partner-timeline">
            {application.events.map((event) => (
              <li key={event.id}><b>{event.label}</b><span>{fmtDate(event.createdAt)}</span>{event.note && <p>{event.note}</p>}</li>
            ))}
          </ol>
        </Panel>
      )}
    </PageShell>
  );
}

function Summary({ data }: { data: ApplicationState }) {
  const a = data.application;
  if (!a) return null;
  return (
    <Panel title="Datos que enviaste">
      <dl className="partner-data">
        <div><dt>Nombre y apellido</dt><dd>{a.fullName}</dd></div>
        <div><dt>Documento</dt><dd>{a.documentNumber}</dd></div>
        <div><dt>Fecha de nacimiento</dt><dd>{a.birthDate ? a.birthDate.split('-').reverse().join('/') : '—'}</dd></div>
        <div><dt>Teléfono</dt><dd>{a.phone}</dd></div>
        <div className="wide"><dt>Dirección</dt><dd>{a.address}</dd></div>
        <div><dt>Copia del documento</dt><dd>{a.document ? <a href={a.document.url} target="_blank" rel="noreferrer">Ver archivo <Ui name="external" size={13} /></a> : '—'}</dd></div>
        <div><dt>Términos aceptados</dt><dd>Versión {a.termsVersion} · {fmtDate(a.termsAcceptedAt)}</dd></div>
      </dl>
      <p className="aff-sub">Tu documento es privado: solo lo ves vos y el personal autorizado de Niro.</p>
    </Panel>
  );
}

export function TermsText({ terms }: { terms: Terms }) {
  return (
    <div className="partner-terms" tabIndex={0} role="region" aria-label={terms.title}>
      <h3>{terms.title}</h3>
      {terms.sections.map((section) => (
        <section key={section.title}>
          <h4>{section.title}</h4>
          {section.paragraphs.map((text) => <p key={text}>{text}</p>)}
        </section>
      ))}
      <small>Versión {terms.version}</small>
    </div>
  );
}

function ApplicationForm({ data, onDone }: { data: ApplicationState; onDone: () => void }) {
  const previous = data.isApplicant ? data.application : null;
  const [form, setForm] = useState({
    fullName: previous?.fullName || data.profile.name || '',
    documentNumber: previous?.documentNumber || '',
    birthDate: previous?.birthDate || '',
    address: previous?.address || '',
    phone: previous?.phone || data.profile.phone || ''
  });
  const [file, setFile] = useState<File | null>(null);
  // Las casillas arrancan siempre desmarcadas, también al corregir: cada envío es una aceptación nueva.
  const [accepted, setAccepted] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [serverMismatch, setServerMismatch] = useState<Mismatch[] | null>(null);
  const hasDocument = Boolean(previous?.document);
  const allAccepted = data.terms.declarations.every((d) => accepted[d.key]);

  // Diferencias con el perfil: se resuelven antes de enviar (corrigiendo la solicitud o actualizando el perfil).
  const mismatches = useMemo<Mismatch[]>(() => {
    const out: Mismatch[] = [];
    if (form.fullName.trim() && norm(form.fullName) !== norm(data.profile.name || '')) out.push({ field: 'name', label: 'Nombre y apellido', profile: data.profile.name || null, application: form.fullName.trim() });
    if (digits(form.phone) && digits(form.phone) !== digits(data.profile.phone || '')) out.push({ field: 'phone', label: 'Teléfono', profile: data.profile.phone, application: form.phone.trim() });
    return out;
  }, [form.fullName, form.phone, data.profile.name, data.profile.phone]);
  const pending = serverMismatch || mismatches;
  const [syncProfile, setSyncProfile] = useState(false);
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => { setForm((cur) => ({ ...cur, [key]: e.target.value })); setServerMismatch(null); };

  function applyProfileData() {
    setForm((cur) => ({ ...cur, fullName: data.profile.name || cur.fullName, phone: data.profile.phone || cur.phone }));
    setServerMismatch(null); setSyncProfile(false);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!file && !hasDocument) { setError('Adjuntá una copia legible de tu documento de identidad.'); return; }
    if (!allAccepted) { setError('Tenés que marcar las tres declaraciones para enviar la solicitud.'); return; }
    if (pending.length > 0 && !syncProfile) { setError('Tus datos no coinciden con los de tu perfil. Elegí cómo corregirlo en el aviso de arriba.'); return; }
    setBusy(true); setError(null);
    const body = new FormData();
    Object.entries(form).forEach(([key, value]) => body.append(key, value.trim()));
    body.append('termsVersion', data.terms.version);
    body.append('declarations', JSON.stringify(data.terms.declarations.filter((d) => accepted[d.key]).map((d) => d.key)));
    if (syncProfile) body.append('syncProfile', 'true');
    if (file) body.append('document', file);
    try {
      await apiUpload('/api/org/affiliate/application', body);
      onDone();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'PROFILE_MISMATCH') setServerMismatch(((err.details as { mismatches?: Mismatch[] })?.mismatches) || []);
      setError(err instanceof ApiError ? err.message : 'No se pudo enviar la solicitud');
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="partner-form">
      <Panel title={previous ? 'Corregí tu solicitud' : 'Solicitud para ser socio'}>
        <div className="partner-grid">
          <label className="field"><span>Nombre y apellido</span>
            <input className="input" required maxLength={120} autoComplete="name" value={form.fullName} onChange={set('fullName')} placeholder="Como figura en tu documento" /></label>
          <label className="field"><span>Número de documento de identidad</span>
            <input className="input" required maxLength={30} inputMode="numeric" value={form.documentNumber} onChange={set('documentNumber')} placeholder="Ej.: 1.234.567" /></label>
          <label className="field"><span>Fecha de nacimiento</span>
            <input className="input" type="date" required max={adultLimit()} value={form.birthDate} onChange={set('birthDate')} />
            <small className="aff-sub">Tenés que ser mayor de 18 años.</small></label>
          <label className="field"><span>Teléfono</span>
            <input className="input" required maxLength={20} inputMode="tel" autoComplete="tel" value={form.phone} onChange={set('phone')} placeholder="+595 981 123 456" /></label>
          <label className="field wide"><span>Dirección</span>
            <input className="input" required minLength={8} maxLength={200} autoComplete="street-address" value={form.address} onChange={set('address')} placeholder="Calle, número, barrio y ciudad" /></label>
        </div>

        {pending.length > 0 && (
          <div className="partner-mismatch" role="alert">
            <b><Ui name="alert" size={16} /> Estos datos no coinciden con tu perfil</b>
            <ul>{pending.map((m) => <li key={m.field}>{m.label}: en tu perfil figura <b>{m.profile || 'sin cargar'}</b> y en la solicitud <b>{m.application}</b>.</li>)}</ul>
            <div className="partner-mismatch-actions">
              {pending.some((m) => m.profile) && <button type="button" className="btn secondary small" onClick={applyProfileData}>Usar los datos de mi perfil</button>}
              <label className="aff-terms-check"><input type="checkbox" checked={syncProfile} onChange={(e) => setSyncProfile(e.target.checked)} /> Los datos de la solicitud son los correctos: actualizar mi perfil con ellos al enviar.</label>
            </div>
          </div>
        )}

        <div className="partner-upload">
          <span className="partner-upload-title">Copia de tu documento de identidad</span>
          <p className="aff-sub">Foto o escaneo legible (JPG, PNG, WEBP o PDF, hasta 8 MB). Es privada: solo la ven vos y el personal autorizado de Niro; nunca aparece en tu perfil.</p>
          {hasDocument && !file && <p className="partner-upload-current"><Ui name="check" size={15} /> Ya cargaste <a href={previous?.document?.url} target="_blank" rel="noreferrer">{previous?.document?.name || 'tu documento'}</a>. Podés dejarla o reemplazarla.</p>}
          <label className="btn secondary partner-upload-btn">
            <Ui name="paperclip" size={16} /> {file ? 'Cambiar archivo' : hasDocument ? 'Reemplazar archivo' : 'Elegir archivo'}
            <input type="file" accept="image/jpeg,image/png,image/webp,application/pdf" onChange={(e) => { setFile(e.target.files?.[0] || null); setError(null); }} />
          </label>
          {file && <span className="partner-upload-name">{file.name} · {(file.size / 1024 / 1024).toFixed(1)} MB</span>}
        </div>
      </Panel>

      <Panel title="Términos del programa">
        <TermsText terms={data.terms} />
        <h4 className="partner-subtitle">Condiciones comerciales vigentes</h4>
        <ul className="aff-terms">{data.policy.rules.map((rule) => <li key={rule}><Ui name="check" size={15} /> {rule}</li>)}</ul>
        <fieldset className="partner-declarations">
          <legend>Para enviar la solicitud marcá las tres declaraciones</legend>
          {data.terms.declarations.map((d) => (
            <label key={d.key} className="aff-terms-check">
              <input type="checkbox" checked={Boolean(accepted[d.key])} onChange={(e) => setAccepted((cur) => ({ ...cur, [d.key]: e.target.checked }))} /> {d.text}
            </label>
          ))}
        </fieldset>
        {error && <div className="campaign-alert error" role="alert">{error}</div>}
        <div className="aff-actions" style={{ marginTop: 14 }}>
          <button className="btn" disabled={busy}>{busy ? 'Enviando…' : previous ? 'Corregir y reenviar la solicitud' : 'Enviar solicitud'}</button>
          <small>La administración la revisa antes de habilitarte como socio.</small>
        </div>
      </Panel>
    </form>
  );
}
