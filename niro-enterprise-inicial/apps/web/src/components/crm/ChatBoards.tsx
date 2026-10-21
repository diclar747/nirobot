import { useState, type ReactNode } from 'react';
import { apiPost, ApiError } from '../../lib/api';
import { useAlerts } from '../../context/AlertContext';
import type { Conversation } from '../../types';
import { describeNotification, newMoveId, type Board, type StageNotification } from './types';
import { reloadCrmPlacements, useCrmPlacements } from './usePlacements';
import '../../styles/crm-boards.css';

/** Etiquetas «Tablero · Etapa» de un contacto (sus tarjetas activas en los tableros propios). */
export function PlacementChips({ contactId }: { contactId: string }) {
  const { byContact } = useCrmPlacements();
  const items = byContact.get(contactId);
  if (!items?.length) return null;
  return (
    <>
      {items.map((item) => (
        <span key={item.cardId} className="crm-placement-chip" title={`En el tablero «${item.boardName}», etapa «${item.stageName}»`}>
          <i style={{ background: item.color }} />{item.boardName} · {item.stageName}
        </span>
      ))}
    </>
  );
}

/**
 * Bloque «CRM» de la ficha del chat: una fila por tablero, todas iguales. La primera es el embudo de ventas (su
 * selector lo arma la bandeja, porque cambia el estado de la conversación) y después van los tableros propios, donde
 * elegir una etapa crea la tarjeta del contacto o mueve la que ya tiene. Así se ve que es UN solo CRM con varios
 * tableros, y no dos cosas distintas.
 */
export function ChatBoardsField({ conversation, funnel }: { conversation: Conversation; funnel: ReactNode }) {
  const { boards, setup, byContact } = useCrmPlacements();
  const { notify } = useAlerts();
  const [busy, setBusy] = useState<string | null>(null);
  const custom = boards.filter((board) => board.kind === 'custom');
  const funnelName = boards.find((board) => board.kind === 'funnel')?.name || 'Embudo de ventas';
  const mine = byContact.get(conversation.contact.id) || [];

  async function send(board: Board, stageId: string) {
    if (!stageId) return;
    setBusy(board.id);
    try {
      const res = await apiPost<{ created: boolean; moved: boolean; notification: StageNotification | null }>(`/api/org/crm/boards/${board.id}/place`, {
        contactId: conversation.contact.id, conversationId: conversation.id, stageId, moveId: newMoveId()
      });
      const stage = board.stages.find((item) => item.id === stageId);
      const outcome = describeNotification(res.notification);
      notify(outcome ? outcome.message : `${res.created ? 'Enviado al tablero' : 'Movido en el tablero'} «${board.name}»: ${stage?.name || ''}.`, { tone: outcome ? outcome.tone : 'success' });
      await reloadCrmPlacements();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo enviar al tablero. No se envió ningún aviso.', { tone: 'error' });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="crm-chat-boards">
      <span className="crm-chat-boards-title">CRM{custom.length > 0 ? ' · una etapa en cada tablero' : ''}</span>
      <label className="crm-chat-board">
        <span>{funnelName}</span>
        {funnel}
      </label>
      {custom.map((board) => {
        const current = mine.find((item) => item.boardId === board.id);
        const notifying = Boolean(setup?.enabled && board.notifyEnabled);
        return (
          <label key={board.id} className="crm-chat-board">
            <span>{board.name}</span>
            <select className="input" value={current?.stageId || ''} disabled={busy === board.id} onChange={(e) => send(board, e.target.value)}>
              {!current && <option value="">No está en este tablero · elegí una etapa…</option>}
              {board.stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.name}{notifying && stage.notifyEnabled ? ' · avisa' : ''}</option>)}
            </select>
          </label>
        );
      })}
      {custom.length > 0 && <small className="crm-chat-boards-hint">Cada tablero es un proceso aparte: mover el contacto en uno no cambia su etapa en los otros.</small>}
    </div>
  );
}
