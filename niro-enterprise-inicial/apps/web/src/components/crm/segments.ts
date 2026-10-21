// Etapas del CRM usadas como audiencia o filtro (campañas, llamadas, contactos). El servidor calcula en qué etapa
// está cada contacto igual que el tablero y la identifica con un texto: "crm:embudo:<clave>" o "crm:etapa:<id>".
export interface CrmSegment {
  id: string; kind: 'funnel' | 'custom'; boardId: string; boardName: string; stageId: string; stageName: string; color: string; systemKey: string | null;
  /** Mover a alguien a mano a esta etapa le envía su aviso. */
  notifies?: boolean;
}
export interface SegmentGroup { boardId: string; boardName: string; kind: 'funnel' | 'custom'; stages: CrmSegment[] }

export const isSegment = (value: string) => value.startsWith('crm:');

export function groupSegments(segments: CrmSegment[]): SegmentGroup[] {
  const groups: SegmentGroup[] = [];
  for (const segment of segments) {
    let group = groups.find((item) => item.boardId === segment.boardId);
    if (!group) { group = { boardId: segment.boardId, boardName: segment.boardName, kind: segment.kind, stages: [] }; groups.push(group); }
    group.stages.push(segment);
  }
  return groups;
}

// Nombres ya conocidos de los segmentos: los llenan el listado de campañas y las audiencias al cargar.
const known = new Map<string, string>();
export function rememberSegments(source: CrmSegment[] | Record<string, string> | undefined | null) {
  if (!source) return;
  if (Array.isArray(source)) source.forEach((segment) => known.set(segment.id, `${segment.boardName} · ${segment.stageName}`));
  else Object.entries(source).forEach(([id, label]) => known.set(id, label));
}
/** Cómo se muestra una entrada de audiencia: el nombre actual de la etapa, o la etiqueta tal cual. */
export const filterLabel = (value: string) => (isSegment(value) ? known.get(value) || 'Etapa del CRM' : value);
export const filterChip = (value: string) => (isSegment(value) ? filterLabel(value) : `#${value}`);

// Campañas guardadas antes de los tableros usaban el nombre de la etiqueta de etapa ("Clientes"). Al editarlas o
// duplicarlas se pasan a la etapa real del embudo, salvo que exista una etiqueta de contacto con ese mismo nombre.
const LEGACY: Record<string, string> = { Abiertas: 'abiertas', Pendientes: 'pendientes', Clientes: 'clientes', Interesados: 'interesados', Cerradas: 'cerradas' };
export function upgradeLegacyFilter(selected: string[], contactTags: Set<string>) {
  const next = selected.map((value) => (LEGACY[value] && !contactTags.has(value) ? `crm:embudo:${LEGACY[value]}` : value));
  return next.some((value, index) => value !== selected[index]) ? [...new Set(next)] : selected;
}

/** Etapas en las que está un contacto, en texto corto (para la fila y la búsqueda). */
export function stageNames(ids: string[] | undefined, segments: CrmSegment[]) {
  return (ids || []).map((id) => segments.find((segment) => segment.id === id)).filter((segment): segment is CrmSegment => Boolean(segment))
    .map((segment) => (segment.kind === 'funnel' ? segment.stageName : `${segment.boardName} · ${segment.stageName}`));
}
