import { useSyncExternalStore } from 'react';
import { apiGet } from '../../lib/api';
import { getSocket } from '../../lib/socket';
import type { Board, BoardsResponse, NotificationSetup } from './types';

/** Tarjeta activa de un contacto en un tablero propio: la bandeja la muestra como etiqueta «Tablero · Etapa». */
export interface Placement { cardId: string; contactId: string; conversationId: string | null; boardId: string; boardName: string; stageId: string; stageName: string; color: string }
interface State { boards: Board[]; setup: NotificationSetup | null; byContact: Map<string, Placement[]> }

// Un solo estado compartido por la lista de chats, el encabezado y la ficha: se carga una vez y se actualiza en vivo.
const EMPTY: State = { boards: [], setup: null, byContact: new Map() };
let state = EMPTY;
let users = 0;
let timer: number | undefined;
const listeners = new Set<() => void>();

export async function reloadCrmPlacements() {
  try {
    const [boards, placed] = await Promise.all([apiGet<BoardsResponse>('/api/org/crm/boards'), apiGet<{ placements: Placement[] }>('/api/org/crm/placements')]);
    const byContact = new Map<string, Placement[]>();
    for (const item of placed.placements) byContact.set(item.contactId, [...(byContact.get(item.contactId) || []), item]);
    state = { boards: boards.boards, setup: boards.notifications, byContact };
  } catch {
    state = EMPTY; // sin permiso de CRM: el chat sigue como siempre, sin etiquetas de tableros
  }
  listeners.forEach((listener) => listener());
}
const onCard = () => { window.clearTimeout(timer); timer = window.setTimeout(reloadCrmPlacements, 400); };

function subscribe(listener: () => void) {
  listeners.add(listener);
  users += 1;
  if (users === 1) { reloadCrmPlacements(); getSocket().on('crm:card', onCard); }
  return () => {
    listeners.delete(listener);
    users -= 1;
    if (users === 0) { getSocket().off('crm:card', onCard); window.clearTimeout(timer); state = EMPTY; }
  };
}

export function useCrmPlacements() {
  return useSyncExternalStore(subscribe, () => state);
}

/** Etapas del embudo de ventas tal como las nombró la empresa, por clave fija (abiertas, pendientes…). */
export function funnelStagesByKey(boards: Board[]) {
  const funnel = boards.find((board) => board.kind === 'funnel');
  const on = Boolean(funnel?.notifyEnabled);
  return new Map((funnel?.stages || []).filter((stage) => stage.systemKey).map((stage) => [stage.systemKey as string, { name: stage.name, notifies: on && stage.notifyEnabled }]));
}
