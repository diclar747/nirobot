import { useMemo } from 'react';
import { groupSegments, type CrmSegment } from './segments';

/** Selector de audiencia por etapa del CRM: un grupo por tablero, con la misma cantidad que su columna. */
export function SegmentChips({ segments, contacts, selected, onToggle, loading }: {
  segments: CrmSegment[]; contacts: { crmSegments?: string[] }[]; selected: string[]; onToggle: (id: string) => void; loading?: boolean;
}) {
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    contacts.forEach((contact) => (contact.crmSegments || []).forEach((id) => map.set(id, (map.get(id) || 0) + 1)));
    return map;
  }, [contacts]);
  const groups = useMemo(() => groupSegments(segments), [segments]);
  if (!groups.length) return loading ? null : <div className="campaign-tag-group"><span className="campaign-tag-group-label">Etapas del CRM</span><span className="campaign-field-hint">No se pudieron cargar las etapas del CRM.</span></div>;
  return (
    <>
      {groups.map((group) => (
        <div className="campaign-tag-group" key={group.boardId}>
          <span className="campaign-tag-group-label">{group.kind === 'funnel' ? `Etapas del CRM · ${group.boardName}` : `Tablero · ${group.boardName}`}</span>
          <div className="campaign-tags">
            {group.stages.map((stage) => {
              const count = counts.get(stage.id) || 0;
              const active = selected.includes(stage.id);
              return (
                <button type="button" key={stage.id} className={`campaign-tag crm ${active ? 'active' : ''}`} disabled={count === 0 && !active} onClick={() => onToggle(stage.id)}
                  title={count === 0 ? 'No hay contactos con teléfono en esta etapa' : `Contactos que hoy están en «${stage.stageName}»`}>
                  <i className="campaign-tag-dot" style={{ background: stage.color }} /> {stage.stageName} <em>{count}</em>
                </button>
              );
            })}
          </div>
        </div>
      ))}
    </>
  );
}
