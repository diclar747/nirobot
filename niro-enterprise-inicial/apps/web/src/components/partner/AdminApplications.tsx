import { displayContact } from '../../lib/format';
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { apiGet, apiPost, ApiError } from '../../lib/api';
import { Modal } from '../Modal';
import { EmptyState, LoadingRows, Panel, Pill } from '../PageKit';
import { Ui } from '../Ui';
import { useAlerts } from '../../context/AlertContext';
import { Pager } from './PartnerTabs';
import { APPLICATION_STATE, fmtDate, fmtDay, fmtPlainDay, MEMBERSHIP_LABEL, type ApplicationEvent, type Declaration, type Membership } from './types';

interface Row {
  id: string; organizationId: string; organization: string; status: string; state: string; fullName: string; documentNumber: string; phone: string;
  submittedAt: string; reviewedAt: string | null; membership: Membership; termsCurrent: boolean;
}
interface List { items: Row[]; total: number; page: number; pageSize: number; counts: Record<string, number> }
interface Detail {
  id: string; status: string; state: string; fullName: string; documentNumber: string; birthDate: string; address: string; phone: string; age: number;
  document: { name: string | null; mime: string | null; size: number | null; url: string } | null;
  submittedAt: string; reviewedAt: string | null; reviewNote: string | null;
  organization: { id: string; name: string; code: string | null; enabled: boolean; verifiedAt: string | null };
  applicant: { id: string; name: string; email: string; phone: string | null; role: string; active: boolean } | null;
  profileMatch: { ok: boolean; mismatches: { field: string; label: string; profile: string | null; application: string }[] };
  membership: Membership;
  terms: { version: string; current: string; isCurrent: boolean; acceptedAt: string };
  declarations: Declaration[]; missing: string[]; canApprove: boolean; events: ApplicationEvent[];
}

const STATUS_FILTERS = [
  { key: '', label: 'Todas' }, { key: 'submitted', label: 'En revisión' }, { key: 'needs_changes', label: 'Con correcciones pedidas' },
  { key: 'approved', label: 'Aprobadas' }, { key: 'rejected', label: 'Rechazadas' }
];

/** Solicitudes de socios: filtros por fecha, estado, nombre y documento; al abrir una se revisa y se decide. */
export function AdminApplications({ onChanged }: { onChanged: () => void }) {
  const [filters, setFilters] = useState({ status: 'submitted', q: '', from: '', to: '' });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<List | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const search = new URLSearchParams({ page: String(page), pageSize: '15' });
    Object.entries(filters).forEach(([key, value]) => { if (value.trim()) search.set(key, value.trim()); });
    try { setData(await apiGet<List>(`/api/superadmin/affiliates/applications?${search}`)); setError(null); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudieron cargar las solicitudes'); }
  }, [filters, page]);
  useEffect(() => { const timer = setTimeout(load, filters.q ? 300 : 0); return () => clearTimeout(timer); }, [load, filters.q]);
  // Las solicitudes nuevas (o reenviadas) aparecen al volver a esta pestaña, sin recargar la página.
  useEffect(() => {
    const onFocus = () => { if (document.visibilityState === 'visible') load(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    return () => { window.removeEventListener('focus', onFocus); document.removeEventListener('visibilitychange', onFocus); };
  }, [load]);
  const change = (patch: Partial<typeof filters>) => { setFilters((cur) => ({ ...cur, ...patch })); setPage(1); };

  return (
    <Panel flush title="Solicitudes de socios">
      <div className="partner-filters in-panel">
        <label className="partner-search"><Ui name="search" size={15} /><input className="input" type="search" placeholder="Nombre, cuenta o documento…" value={filters.q} onChange={(e) => change({ q: e.target.value })} aria-label="Buscar solicitud por nombre, cuenta o documento" /></label>
        <label className="partner-filters-date">Estado
          <select className="input" value={filters.status} onChange={(e) => change({ status: e.target.value })}>
            {STATUS_FILTERS.map((item) => <option key={item.key} value={item.key}>{item.label}{item.key && data?.counts[item.key] ? ` (${data.counts[item.key]})` : ''}</option>)}
          </select>
        </label>
        <label className="partner-filters-date">Enviada desde <input className="input" type="date" value={filters.from} max={filters.to || undefined} onChange={(e) => change({ from: e.target.value })} /></label>
        <label className="partner-filters-date">hasta <input className="input" type="date" value={filters.to} min={filters.from || undefined} onChange={(e) => change({ to: e.target.value })} /></label>
        <button className="btn secondary small partner-filters-export" onClick={load}><Ui name="refresh" size={14} /> Actualizar</button>
      </div>
      {error && <div className="campaign-alert error" style={{ margin: 16 }}>{error}</div>}
      {!data ? <LoadingRows /> : data.items.length === 0 ? (
        <EmptyState title={filters.status === 'submitted' && !filters.q && !filters.from && !filters.to ? 'No hay solicitudes por revisar' : 'Ninguna solicitud coincide con los filtros'}
          text="Cuando un cliente completa «Solicitar ser socio» desde su menú Socios, aparece acá para revisar." />
      ) : (
        <>
          <div className="page-table-wrap"><table>
            <thead><tr><th>Solicitante</th><th>Documento</th><th>Cuenta</th><th>Membresía</th><th>Enviada</th><th>Estado</th><th></th></tr></thead>
            <tbody>{data.items.map((row) => { const st = APPLICATION_STATE[row.state] || APPLICATION_STATE[row.status]; return (
              <tr key={row.id}>
                <td><b>{row.fullName}</b><div className="aff-sub">{row.phone}</div></td>
                <td>{row.documentNumber}</td>
                <td>{row.organization}</td>
                <td><Pill tone={row.membership.active ? 'success' : 'danger'} dot>{MEMBERSHIP_LABEL[row.membership.state]}</Pill>{row.membership.endsAt && <div className="aff-sub">vence {fmtDay(row.membership.endsAt)}</div>}</td>
                <td>{fmtDate(row.submittedAt)}</td>
                <td><Pill tone={st.tone} dot>{st.label}</Pill>{!row.termsCurrent && <div className="aff-sub danger">Términos anteriores</div>}</td>
                <td className="actions"><button className="btn small" onClick={() => setOpenId(row.id)}>{row.status === 'submitted' ? 'Revisar' : 'Ver'}</button></td>
              </tr>); })}</tbody></table></div>
          <Pager page={data.page} pageSize={data.pageSize} total={data.total} onPage={setPage} />
        </>
      )}
      {openId && <ReviewModal id={openId} onClose={() => setOpenId(null)} onChanged={() => { load(); onChanged(); }} />}
    </Panel>
  );
}

function Check({ ok, children }: { ok: boolean; children: ReactNode }) {
  return <div className={`partner-check ${ok ? 'ok' : 'bad'}`}><Ui name={ok ? 'check' : 'x'} size={16} /><div>{children}</div></div>;
}

function ReviewModal({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const { confirm } = useAlerts();
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [showDoc, setShowDoc] = useState(false);

  useEffect(() => {
    apiGet<{ application: Detail }>(`/api/superadmin/affiliates/applications/${id}`).then((res) => setDetail(res.application))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudo abrir la solicitud'));
  }, [id]);

  async function decide(action: 'approve' | 'changes' | 'reject') {
    if (action !== 'approve' && note.trim().length < 5) { setError(action === 'changes' ? 'Escribí qué tiene que corregir.' : 'Escribí el motivo del rechazo.'); return; }
    if (action === 'reject' && !(await confirm({ title: 'Rechazar solicitud', message: 'El solicitante verá el motivo y podrá volver a solicitar.', confirmLabel: 'Rechazar', tone: 'danger' }))) return;
    setBusy(action); setError(null);
    try {
      const res = await apiPost<{ application: Detail }>(`/api/superadmin/affiliates/applications/${id}/${action}`, { note: note.trim() || undefined });
      setDetail(res.application); setNote(''); onChanged();
    } catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo guardar la decisión'); }
    finally { setBusy(null); }
  }

  const st = detail ? APPLICATION_STATE[detail.state] || APPLICATION_STATE[detail.status] : null;
  const open = detail && ['submitted', 'needs_changes'].includes(detail.status);
  return (
    <Modal title={detail ? `Solicitud de ${detail.fullName}` : 'Solicitud de socio'} onClose={onClose} className="partner-review-modal">
      {!detail ? (error ? <div className="campaign-alert error">{error}</div> : <LoadingRows rows={5} />) : (
        <div className="partner-review">
          <div className="partner-review-section">
            <div className="partner-identity">{st && <Pill tone={st.tone} dot>{st.label}</Pill>}<span>Cuenta: <b>{detail.organization.name}</b></span><span>Enviada el {fmtDate(detail.submittedAt)}</span>{detail.organization.code && <span>Código: <b>{detail.organization.code}</b></span>}</div>
          </div>

          <div className="partner-review-section">
            <h4>Datos personales</h4>
            <dl className="partner-data">
              <div><dt>Nombre y apellido</dt><dd>{detail.fullName}</dd></div>
              <div><dt>Documento de identidad</dt><dd>{detail.documentNumber}</dd></div>
              <div><dt>Fecha de nacimiento</dt><dd>{fmtPlainDay(detail.birthDate)} ({detail.age} años)</dd></div>
              <div><dt>Teléfono</dt><dd>{detail.phone}</dd></div>
              <div className="wide"><dt>Dirección</dt><dd>{detail.address}</dd></div>
              <div className="wide"><dt>Usuario que la envió</dt><dd>{detail.applicant ? [detail.applicant.name.replace(/\s+\d{6,}\s*$/, '').trim() || detail.applicant.name, displayContact(detail.applicant.email), ({ OWNER: 'Propietario', ADMIN: 'Administrador', SUPERVISOR: 'Supervisor', AGENT: 'Agente' } as Record<string, string>)[detail.applicant.role] || detail.applicant.role, detail.applicant.active ? '' : 'inactivo'].filter(Boolean).join(' · ') : 'Ya no existe'}</dd></div>
            </dl>
            <div style={{ marginTop: 10 }}>
              <Check ok={detail.profileMatch.ok}>
                {detail.profileMatch.ok ? 'Los datos coinciden con el perfil del usuario.' : 'Los datos no coinciden con el perfil del usuario:'}
                {detail.profileMatch.mismatches.map((m) => <small key={m.field}>{m.label}: perfil «{m.profile || 'sin cargar'}» · solicitud «{m.application}»</small>)}
              </Check>
              <Check ok={detail.age >= 18}>{detail.age >= 18 ? 'Es mayor de edad.' : 'Es menor de 18 años.'}</Check>
            </div>
          </div>

          <div className="partner-review-section">
            <h4>Documento de identidad adjunto</h4>
            {!detail.document ? <Check ok={false}>No hay copia del documento.</Check> : (
              <div className="partner-doc">
                <span className="aff-sub">Acceso privado: solo el titular y los administradores autorizados. Cada apertura queda en la auditoría.</span>
                <div className="aff-actions">
                  {detail.document.mime?.startsWith('image/') && <button className="btn secondary small" aria-expanded={showDoc} onClick={() => setShowDoc((v) => !v)}><Ui name="eye" size={14} /> {showDoc ? 'Ocultar documento' : 'Ver documento'}</button>}
                  <a className="btn secondary small" href={detail.document.url} target="_blank" rel="noreferrer"><Ui name="external" size={14} /> Abrir {detail.document.mime === 'application/pdf' ? 'el PDF' : 'en otra pestaña'}</a>
                  <small>{detail.document.name}{detail.document.size ? ` · ${(detail.document.size / 1024 / 1024).toFixed(1)} MB` : ''}</small>
                </div>
                {showDoc && <img src={detail.document.url} alt={`Documento de identidad de ${detail.fullName}`} />}
              </div>
            )}
          </div>

          <div className="partner-review-section">
            <h4>Membresía</h4>
            <Check ok={detail.membership.active}>
              {MEMBERSHIP_LABEL[detail.membership.state]}{detail.membership.endsAt ? ` · vence el ${fmtDay(detail.membership.endsAt)} (${detail.membership.daysLeft} días)` : ''}
              <small>{detail.membership.active ? 'La verificación y la membresía son estados distintos.' : 'Se puede aprobar igual: queda verificado, pero no genera comisiones mientras su membresía esté inactiva.'}</small>
            </Check>
          </div>

          <div className="partner-review-section">
            <h4>Aceptación de términos</h4>
            <Check ok={detail.terms.isCurrent}>Términos versión {detail.terms.version}, aceptados el {fmtDate(detail.terms.acceptedAt)}{detail.terms.isCurrent ? ' (versión vigente).' : ` — la vigente es ${detail.terms.current}.`}</Check>
            {detail.declarations.map((d) => <Check key={d.key} ok={Boolean(d.acceptedAt)}>{d.text}<small>{d.acceptedAt ? `Aceptada el ${fmtDate(d.acceptedAt)} · versión ${detail.terms.version}` : 'Sin aceptar'}</small></Check>)}
          </div>

          <div className="partner-review-section">
            <h4>Historial de observaciones y cambios de estado</h4>
            <ol className="partner-timeline">
              {detail.events.map((event) => <li key={event.id}><b>{event.label}</b><span>{fmtDate(event.createdAt)}{event.actor ? ` · ${event.actor}` : ''}</span>{event.note && <p>{event.note}</p>}</li>)}
            </ol>
          </div>

          {open && (
            <div className="partner-review-actions">
              {detail.missing.length > 0 && <div className="campaign-alert error" role="alert"><b>No se puede aprobar todavía:</b> {detail.missing.join(' ')}</div>}
              <label className="field" style={{ margin: 0 }}><span>Observaciones o motivo (obligatorio para pedir correcciones o rechazar; lo ve el solicitante)</span>
                <textarea className="input" rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} /></label>
              {error && <div className="campaign-alert error" role="alert">{error}</div>}
              <div className="row">
                {detail.status === 'submitted' && <button className="btn" disabled={Boolean(busy) || !detail.canApprove} title={detail.canApprove ? undefined : 'La solicitud está incompleta'} onClick={() => decide('approve')}><Ui name="check" size={16} /> {busy === 'approve' ? 'Aprobando…' : 'Aprobar y habilitar como socio'}</button>}
                {detail.status === 'submitted' && <button className="btn secondary" disabled={Boolean(busy)} onClick={() => decide('changes')}><Ui name="edit" size={16} /> {busy === 'changes' ? 'Enviando…' : 'Solicitar correcciones'}</button>}
                <button className="btn secondary" disabled={Boolean(busy)} onClick={() => decide('reject')}><Ui name="x" size={16} /> {busy === 'reject' ? 'Rechazando…' : 'Rechazar'}</button>
              </div>
            </div>
          )}
          {!open && error && <div className="campaign-alert error">{error}</div>}
        </div>
      )}
    </Modal>
  );
}
