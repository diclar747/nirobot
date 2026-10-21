// Tipos de los tableros del CRM (embudo de ventas + tableros propios) y de los avisos por cambio de etapa.
import type { Tone } from '../PageKit';

export interface BoardStage {
  id: string; name: string; color: string; position: number; systemKey: string | null;
  notifyEnabled: boolean; notifyOnce: boolean; messageTemplate: string; cards: number;
}
export interface Board { id: string; name: string; kind: 'funnel' | 'custom'; notifyEnabled: boolean; position: number; stages: BoardStage[]; archivedCards: number }
export interface NotificationSetup {
  enabled: boolean; maxLength: number; businessName: string;
  variables: { key: string; label: string; needs: string | null }[];
  account: { channel: string; connected: boolean; phone: string | null };
}
export interface BoardsResponse { boards: Board[]; notifications: NotificationSetup; canManage: boolean }
export interface BoardCard {
  id: string; boardId: string; stageId: string; stageName: string | null; title: string | null; conversationId: string | null;
  stageEnteredAt: string; createdAt: string; updatedAt: string; archivedAt: string | null;
  contact: { id: string; name: string | null; phone: string | null; email: string | null; avatarUrl: string | null } | null;
  order: { id: string; number: string; status: string; total: number } | null;
}
export type StageNotificationStatus = 'pending' | 'sent' | 'delivered' | 'failed' | 'skipped' | 'cancelled';
export interface StageNotification {
  id: string; boardId: string; stageId: string; cardId: string | null; conversationId: string | null; boardName: string;
  fromStageName: string | null; toStageName: string; movedBy: string | null; message: string; account: string | null; phone: string | null;
  status: StageNotificationStatus; statusLabel: string; read: boolean; reason: string | null; attempts: number; canRetry: boolean;
  createdAt: string; sentAt: string | null;
}

/** Último aviso de una tarjeta que todavía no salió (pendiente) o falló: el tablero la marca en la columna. */
export interface NotificationFlag { id: string; cardId: string | null; conversationId: string | null; stageId: string; status: 'pending' | 'failed'; reason: string | null }

export const NOTIFICATION_TONE: Record<StageNotificationStatus, Tone> = {
  pending: 'warning', sent: 'primary', delivered: 'success', failed: 'danger', skipped: 'neutral', cancelled: 'neutral'
};
/** Identificador del gesto de mover una tarjeta: si el pedido se repite por mala conexión, el aviso no se duplica. */
export const newMoveId = () => `mv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
export const fmtWhen = (value: string | null | undefined) => (value ? new Date(value).toLocaleString('es-PY', { dateStyle: 'short', timeStyle: 'short' }) : '—');
/** Texto corto para avisar en pantalla qué pasó con el aviso de un movimiento. */
export function describeNotification(notification: StageNotification | null | undefined): { message: string; tone: 'success' | 'warning' | 'error' | 'info' } | null {
  if (!notification) return null;
  if (notification.status === 'pending') return { message: `Se le avisa al contacto que pasó a «${notification.toStageName}».`, tone: 'info' };
  if (notification.status === 'failed') return { message: `No se envió el aviso de «${notification.toStageName}»: ${notification.reason || 'motivo desconocido'}`, tone: 'error' };
  if (notification.status === 'skipped') return { message: `No se avisó: ${notification.reason || 'omitido'}`, tone: 'warning' };
  return null;
}
