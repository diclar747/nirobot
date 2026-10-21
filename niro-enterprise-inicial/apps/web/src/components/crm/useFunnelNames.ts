import { useEffect, useState } from 'react';
import { apiGet } from '../../lib/api';
import type { BoardsResponse } from './types';

// Nombres que la empresa les puso a las cinco etapas del embudo de ventas, por clave fija (abiertas, pendientes…).
// Se piden una vez por visita; sin permiso de CRM quedan los nombres de siempre.
let cached: Record<string, string> | null = null;
let pending: Promise<Record<string, string>> | null = null;

function load() {
  if (!pending) {
    pending = apiGet<BoardsResponse>('/api/org/crm/boards')
      .then((data) => Object.fromEntries((data.boards.find((board) => board.kind === 'funnel')?.stages || []).filter((stage) => stage.systemKey).map((stage) => [stage.systemKey as string, stage.name])))
      .catch(() => ({}))
      .then((names) => { cached = names; return names; });
  }
  return pending;
}

/** Nombre actual de una etapa del embudo; si todavía no se cargó, la clave con mayúscula inicial. */
export function funnelStageName(key: string | null | undefined) {
  if (!key) return '';
  return cached?.[key] || key[0].toUpperCase() + key.slice(1);
}

export function useFunnelNames() {
  const [names, setNames] = useState<Record<string, string>>(cached || {});
  useEffect(() => {
    let alive = true;
    pending = null; // cada pantalla que lo usa vuelve a pedirlos: pudieron renombrarse
    load().then((value) => { if (alive) setNames(value); });
    return () => { alive = false; };
  }, []);
  return names;
}
