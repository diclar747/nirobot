import { Ui } from '../Ui';
import type { BoardStage, NotificationFlag } from './types';

/** Encabezado de una columna: nombre, si avisa al contacto, cantidad de tarjetas y (administración) sus acciones. */
export function StageHeader({ stage, count, notifying, canManage, onEdit, onBulkMove }: {
  stage: BoardStage; count: number; notifying: boolean; canManage: boolean; onEdit?: () => void; onBulkMove?: () => void;
}) {
  return (
    <div className="crm-board-column-header">
      <span className="crm-board-column-dot" style={{ background: stage.color }} />
      <span className="crm-board-column-name" title={stage.name}>{stage.name}</span>
      {stage.notifyEnabled && (
        <span className={`crm-stage-bell ${notifying ? 'on' : ''}`} title={notifying ? 'Al entrar a esta etapa, el contacto recibe un aviso' : 'Esta etapa tiene aviso, pero las notificaciones están apagadas más arriba'}>
          <Ui name="bell" size={13} />
        </span>
      )}
      <span className="crm-board-column-count">{count}</span>
      {canManage && onBulkMove && count > 0 && (
        <button type="button" className="crm-stage-action" onClick={onBulkMove} title="Mover todas las tarjetas de esta etapa" aria-label={`Mover todas las tarjetas de ${stage.name}`}><Ui name="transfer" size={14} /></button>
      )}
      {canManage && onEdit && (
        <button type="button" className="crm-stage-action" onClick={onEdit} title="Nombre, color y aviso de esta etapa" aria-label={`Configurar la etapa ${stage.name}`}><Ui name="settings" size={14} /></button>
      )}
    </div>
  );
}

/** Marca en la tarjeta cuando su último aviso quedó pendiente o no se pudo enviar. */
export function FlagChip({ flag }: { flag: NotificationFlag | undefined }) {
  if (!flag) return null;
  const failed = flag.status === 'failed';
  return (
    <span className={`crm-flag ${failed ? 'failed' : 'pending'}`} title={flag.reason || (failed ? 'El aviso no se pudo enviar' : 'El aviso está en cola')}>
      <Ui name={failed ? 'alert' : 'clock'} size={12} /> {failed ? 'Aviso no enviado' : 'Aviso pendiente'}
    </span>
  );
}
