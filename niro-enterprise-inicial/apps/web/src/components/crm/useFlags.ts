import { useCallback, useEffect, useState } from 'react';
import { apiGet } from '../../lib/api';
import { getSocket } from '../../lib/socket';
import type { NotificationFlag } from './types';

export const flagKey = (cardId: string | null | undefined, conversationId?: string | null) => cardId || `c:${conversationId}`;

/** Avisos pendientes o fallidos de un tablero, por tarjeta (o por conversación en el embudo). Se actualiza en vivo. */
export function useNotificationFlags(boardId: string | null) {
  const [flags, setFlags] = useState<Map<string, NotificationFlag>>(new Map());
  const load = useCallback(() => {
    if (!boardId) { setFlags(new Map()); return; }
    apiGet<{ flags: NotificationFlag[] }>(`/api/org/crm/boards/${boardId}/notification-flags`)
      .then((data) => setFlags(new Map(data.flags.map((flag) => [flagKey(flag.cardId, flag.conversationId), flag]))))
      .catch(() => {});
  }, [boardId]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (!boardId) return undefined;
    const socket = getSocket();
    let timer: number | undefined;
    const onChange = (event: { boardId: string }) => {
      if (event.boardId !== boardId) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(load, 300);
    };
    socket.on('crm:notification', onChange);
    return () => { window.clearTimeout(timer); socket.off('crm:notification', onChange); };
  }, [boardId, load]);
  return flags;
}
