import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { DndContext, DragOverlay, PointerSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import { apiGet, apiPatch, apiPost, ApiError } from '../../lib/api';
import { getSocket } from '../../lib/socket';
import { contactLabel, formatPhone, formatTime, initials, isUsablePhone, phoneDigits } from '../../lib/format';
import { useAlerts } from '../../context/AlertContext';
import { Modal } from '../Modal';
import { Ui } from '../Ui';
import { NotificationHistory } from './NotificationHistory';
import { FlagChip, StageHeader } from './StageHeader';
import { flagKey, useNotificationFlags } from './useFlags';
import type { Order } from '../../types';
import { describeNotification, fmtWhen, newMoveId, type Board, type BoardCard, type BoardStage, type NotificationFlag, type NotificationSetup, type StageNotification } from './types';

const nameOf = (card: BoardCard) => (card.contact ? contactLabel({ name: card.contact.name, phone: card.contact.phone, email: card.contact.email }) : 'Contacto eliminado');

/** Tablero propio (Pedidos, Ventas, Servicios…): columnas = etapas, tarjetas = contactos con su pedido opcional. */
export function CustomBoard({ board, setup, canManage, refreshKey, onChanged, onEditStage, onBulkMove, onAddCard }: {
  board: Board; setup: NotificationSetup; canManage: boolean; refreshKey: number;
  onChanged: () => void; onEditStage: (stage: BoardStage) => void; onBulkMove: (stage: BoardStage) => void; onAddCard: () => void;
}) {
  const { notify } = useAlerts();
  const [cards, setCards] = useState<BoardCard[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [moving, setMoving] = useState<Set<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  const flags = useNotificationFlags(board.id);
  // Los cambios de una misma tarjeta salen de a uno y en orden: mover rápido dos veces no los cruza en el servidor.
  const chains = useRef(new Map<string, Promise<void>>());
  const inFlight = useRef(0);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const load = useCallback(() => apiGet<{ cards: BoardCard[] }>(`/api/org/crm/boards/${board.id}/cards`)
    .then((data) => { setCards(data.cards); setError(null); })
    .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudieron cargar las tarjetas')), [board.id]);
  useEffect(() => { load(); }, [load, refreshKey]);

  // Otro usuario movió, creó o archivó tarjetas: se recarga (esperando a que terminen los cambios propios en curso).
  useEffect(() => {
    const socket = getSocket();
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => { if (inFlight.current > 0) schedule(); else load(); }, 500);
    };
    const onCard = (event: { boardId: string }) => { if (event.boardId === board.id) schedule(); };
    socket.on('crm:card', onCard);
    return () => { window.clearTimeout(timer); socket.off('crm:card', onCard); };
  }, [board.id, load]);

  const columns = useMemo(() => {
    const byStage = new Map<string, BoardCard[]>(board.stages.map((stage) => [stage.id, []]));
    for (const card of cards || []) byStage.get(card.stageId)?.push(card);
    // Primero la que lleva más tiempo esperando en la etapa.
    for (const list of byStage.values()) list.sort((a, b) => new Date(a.stageEnteredAt).getTime() - new Date(b.stageEnteredAt).getTime());
    return byStage;
  }, [cards, board.stages]);

  function move(cardId: string, stageId: string) {
    const card = (cards || []).find((item) => item.id === cardId);
    const target = board.stages.find((stage) => stage.id === stageId);
    if (!card || !target || card.stageId === stageId) return; // misma columna: no se guarda ni se avisa
    setCards((current) => current && current.map((item) => (item.id === cardId ? { ...item, stageId, stageName: target.name, stageEnteredAt: new Date().toISOString() } : item)));
    setMoving((current) => new Set(current).add(cardId));
    inFlight.current += 1;
    const moveId = newMoveId();
    const run = async () => {
      try {
        const res = await apiPost<{ card: BoardCard; moved: boolean; notification: StageNotification | null }>(`/api/org/crm/cards/${cardId}/move`, { stageId, moveId });
        setCards((current) => current && current.map((item) => (item.id === cardId ? res.card : item)));
        const outcome = describeNotification(res.notification);
        if (outcome) notify(outcome.message, { tone: outcome.tone });
        onChanged();
      } catch (err) {
        notify(err instanceof ApiError ? err.message : 'No se pudo guardar el cambio de etapa. La tarjeta volvió a donde estaba y no se envió ningún aviso.', { tone: 'error' });
        load();
      } finally {
        inFlight.current -= 1;
        setMoving((current) => { const next = new Set(current); next.delete(cardId); return next; });
      }
    };
    const previous = chains.current.get(cardId) || Promise.resolve();
    chains.current.set(cardId, previous.then(run, run));
  }

  function handleDragEnd(event: DragEndEvent) {
    setActiveId(null);
    if (event.over) move(String(event.active.id), String(event.over.id));
  }

  const activeCard = (cards || []).find((card) => card.id === activeId) || null;
  const openCard = (cards || []).find((card) => card.id === openId) || null;
  const notifying = setup.enabled && board.notifyEnabled;

  if (error && !cards) return <p className="crm-board-message danger">{error}</p>;
  if (!cards) return <p className="crm-board-message">Cargando tablero…</p>;
  return (
    <>
      {cards.length === 0 && (
        <div className="crm-board-hint">
          <Ui name="info" size={16} />
          <span>Este tablero tiene sus propias tarjetas y todavía está vacío: agregá un contacto (y su pedido, si corresponde) para empezar a moverlo entre etapas. El embudo de ventas y los demás tableros siguen igual, en las pestañas de arriba.</span>
          <button type="button" className="btn small" onClick={onAddCard}><Ui name="plus" size={14} /> Nueva tarjeta</button>
        </div>
      )}
      <DndContext sensors={sensors} onDragStart={(event: DragStartEvent) => setActiveId(String(event.active.id))} onDragEnd={handleDragEnd} onDragCancel={() => setActiveId(null)}>
        <div className="crm-board-columns dynamic" style={{ ['--crm-cols' as string]: board.stages.length }}>
          {board.stages.map((stage) => (
            <Column key={stage.id} stage={stage} cards={columns.get(stage.id) || []} flags={flags} moving={moving} notifying={notifying && stage.notifyEnabled} canManage={canManage}
              onEdit={() => onEditStage(stage)} onBulkMove={() => onBulkMove({ ...stage, cards: (columns.get(stage.id) || []).length })} onOpen={setOpenId} />
          ))}
        </div>
        <DragOverlay>{activeCard && <div className="crm-board-card dragging"><CardBody card={activeCard} flag={flags.get(flagKey(activeCard.id))} /></div>}</DragOverlay>
      </DndContext>
      {openCard && (
        <CardDetailModal card={openCard} board={board} busy={moving.has(openCard.id)} onClose={() => setOpenId(null)} onMove={(stageId) => move(openCard.id, stageId)}
          onSaved={(card) => setCards((current) => current && current.map((item) => (item.id === card.id ? card : item)))} />
      )}
    </>
  );
}

function Column({ stage, cards, flags, moving, notifying, canManage, onEdit, onBulkMove, onOpen }: {
  stage: BoardStage; cards: BoardCard[]; flags: Map<string, NotificationFlag>; moving: Set<string>; notifying: boolean; canManage: boolean;
  onEdit: () => void; onBulkMove: () => void; onOpen: (id: string) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: stage.id });
  return (
    <div className={`crm-board-column ${isOver ? 'drag-over' : ''}`} ref={setNodeRef}>
      <StageHeader stage={stage} count={cards.length} notifying={notifying} canManage={canManage} onEdit={onEdit} onBulkMove={onBulkMove} />
      <div className="crm-board-column-body">
        {cards.length === 0 && <p className="crm-board-empty">Sin tarjetas</p>}
        {cards.map((card) => {
          const flag = flags.get(flagKey(card.id));
          return <DraggableCard key={card.id} card={card} flag={flag && flag.stageId === card.stageId ? flag : undefined} moving={moving.has(card.id)} onClick={() => onOpen(card.id)} />;
        })}
      </div>
    </div>
  );
}

function DraggableCard({ card, flag, moving, onClick }: { card: BoardCard; flag?: NotificationFlag; moving: boolean; onClick: () => void }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: card.id });
  const style = transform ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` } : undefined;
  return (
    <div ref={setNodeRef} style={style} {...listeners} {...attributes} onClick={() => { if (!transform) onClick(); }}
      className={`crm-board-card ${moving ? 'moving' : ''} ${isDragging ? 'ghost' : ''}`}>
      <CardBody card={card} flag={flag} />
    </div>
  );
}

function CardBody({ card, flag }: { card: BoardCard; flag?: NotificationFlag }) {
  const name = nameOf(card);
  const phone = card.contact?.phone ? formatPhone(card.contact.phone) : null;
  return (
    <>
      <div className="crm-board-card-top">
        <div className="crm-conv-avatar crm-card-avatar">
          {card.contact?.avatarUrl ? <img src={card.contact.avatarUrl} alt="" /> : initials(name)}
        </div>
        <div className="crm-card-main">
          <div className="crm-board-card-name">{card.title || name}</div>
          <div className="crm-card-sub">{card.title ? name : phone || 'Sin teléfono'}</div>
        </div>
      </div>
      <div className="crm-card-foot">
        {card.order && <span className="crm-board-card-chip agent"><Ui name="package" size={12} /> Pedido #{card.order.number}</span>}
        {card.title && phone && <span className="crm-board-card-chip"><Ui name="phone" size={12} /> {phone}</span>}
        <FlagChip flag={flag} />
        <span className="crm-board-card-time" title={`En esta etapa desde ${fmtWhen(card.stageEnteredAt)}`}>{formatTime(card.stageEnteredAt)}</span>
      </div>
    </>
  );
}

function CardDetailModal({ card, board, busy, onClose, onMove, onSaved }: {
  card: BoardCard; board: Board; busy: boolean; onClose: () => void; onMove: (stageId: string) => void; onSaved: (card: BoardCard) => void;
}) {
  const navigate = useNavigate();
  const [title, setTitle] = useState(card.title || '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const name = nameOf(card);
  const contactId = card.contact?.id;

  // Pedidos del contacto: se puede asociar uno después (por ejemplo, si un aviso no salió porque faltaba el pedido).
  useEffect(() => {
    if (!contactId) return;
    apiGet<{ orders: Order[] }>(`/api/org/orders?contactId=${contactId}`).then((data) => setOrders(data.orders)).catch(() => {});
  }, [contactId]);

  async function saveOrder(orderId: string) {
    setSaving(true); setError(null);
    try { onSaved((await apiPatch<{ card: BoardCard }>(`/api/org/crm/cards/${card.id}`, { orderId: orderId || null })).card); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo asociar el pedido'); }
    finally { setSaving(false); }
  }
  const whatsapp = card.contact && isUsablePhone(card.contact.phone) ? phoneDigits(card.contact.phone) : null;

  async function saveTitle(e: FormEvent) {
    e.preventDefault(); setSaving(true); setError(null);
    try { onSaved((await apiPatch<{ card: BoardCard }>(`/api/org/crm/cards/${card.id}`, { title: title.trim() || null })).card); }
    catch (err) { setError(err instanceof ApiError ? err.message : 'No se pudo guardar el título'); }
    finally { setSaving(false); }
  }

  return (
    <Modal title={card.title || name} onClose={onClose} className="crm-stage-modal">
      <div className="crm-form">
        <div className="crm-picked">
          <span>
            <b>{name}</b>
            <small>{[card.contact?.phone ? formatPhone(card.contact.phone) : 'Sin teléfono', card.order && `Pedido #${card.order.number} · ${card.order.total.toLocaleString('es-PY')} Gs`].filter(Boolean).join(' · ')}</small>
          </span>
          {whatsapp && <a className="btn secondary small" href={`https://wa.me/${whatsapp}`} target="_blank" rel="noreferrer">WhatsApp <Ui name="external" size={14} /></a>}
        </div>

        <div className="crm-form-row">
          <label className="field"><span>Etapa</span>
            <select className="input" value={card.stageId} disabled={busy} onChange={(e) => onMove(e.target.value)}>
              {board.stages.map((stage) => <option key={stage.id} value={stage.id}>{stage.name}{stage.notifyEnabled ? ' · avisa' : ''}</option>)}
            </select>
            <small className="crm-muted">Cambiarla acá equivale a arrastrar la tarjeta. En esta etapa desde {fmtWhen(card.stageEnteredAt)}.</small>
          </label>
          <form className="field" onSubmit={saveTitle}><span>Título (opcional)</span>
            <div className="crm-inline">
              <input className="input" maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Ej.: Retira a las 20 h" aria-label="Título de la tarjeta" />
              <button className="btn secondary" disabled={saving || title.trim() === (card.title || '')}>{saving ? 'Guardando…' : 'Guardar'}</button>
            </div>
          </form>
        </div>
        <label className="field"><span>Pedido asociado</span>
          <select className="input" value={card.order?.id || ''} disabled={saving || (!orders.length && !card.order)} onChange={(e) => saveOrder(e.target.value)}>
            <option value="">{orders.length || card.order ? 'Sin pedido' : 'Este contacto no tiene pedidos'}</option>
            {card.order && !orders.some((o) => o.id === card.order!.id) && <option value={card.order.id}>#{card.order.number}</option>}
            {orders.map((o) => <option key={o.id} value={o.id}>#{o.id.slice(-6).toUpperCase()} · {new Date(o.createdAt).toLocaleDateString('es-PY')} · {o.total.toLocaleString('es-PY')} Gs</option>)}
          </select>
        </label>
        {error && <div className="campaign-alert error" role="alert">{error}</div>}

        <div className="field"><span>Avisos enviados por cambio de etapa</span>
          <NotificationHistory cardId={card.id} />
        </div>

        <div className="crm-form-actions">
          {card.conversationId && <button type="button" className="btn secondary" onClick={() => navigate(`/inbox?conversation=${card.conversationId}`)}><Ui name="chat" size={15} /> Abrir conversación</button>}
          <button type="button" className="btn" onClick={onClose}>Listo</button>
        </div>
      </div>
    </Modal>
  );
}
