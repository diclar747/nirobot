import { useCallback, useEffect, useMemo, useRef, useState, FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { DndContext, DragOverlay, PointerSensor, useDraggable, useDroppable, useSensor, useSensors, type DragEndEvent, type DragStartEvent } from '@dnd-kit/core';
import { apiGet, apiPatch, apiPost, ApiError } from '../lib/api';
import { getSocket } from '../lib/socket';
import { contactLabel, formatPhone, formatTime, initials, isUsablePhone, phoneDigits } from '../lib/format';
import { CRM_STAGES, deriveStage, statusForStage, tagsForStage, type CrmStage } from '../lib/crmStage';
import { Modal } from '../components/Modal';
import { PageHeader, Pill } from '../components/PageKit';
import { IconLayers } from '../components/icons';
import type { Conversation, OrgUser, Department, Message } from '../types';
import { Ui } from '../components/Ui';
import { useOutcome } from '../context/OutcomeContext';
import { useAlerts } from '../context/AlertContext';
import { CustomBoard } from '../components/crm/CustomBoard';
import { AddCardModal, ArchivedModal, BoardSettingsModal, BulkMoveModal, CleanBoardModal, NewBoardModal } from '../components/crm/BoardModals';
import { StageSettingsModal } from '../components/crm/StageSettingsModal';
import { NotificationHistory } from '../components/crm/NotificationHistory';
import { FlagChip, StageHeader } from '../components/crm/StageHeader';
import { flagKey, useNotificationFlags } from '../components/crm/useFlags';
import { describeNotification, newMoveId, type Board, type BoardStage, type BoardsResponse, type NotificationFlag, type NotificationSetup, type StageNotification } from '../components/crm/types';
import '../styles/crm-boards.css';

type Dialog = { kind: 'new' | 'settings' | 'clean' | 'archived' | 'add' } | { kind: 'stage' | 'bulk'; stage: BoardStage };
type PatchResult = { conversation: Conversation; crmNotification?: StageNotification | null } | null;

const SELECTED_KEY = 'niro.crm.board';
const MOVE_FAILED = 'No se pudo guardar el cambio de etapa. La tarjeta volvió a donde estaba y no se envió ningún aviso.';
// Mientras los tableros cargan (o si el servidor no los entrega), el embudo se dibuja con sus cinco etapas de siempre.
const FALLBACK_STAGES: BoardStage[] = CRM_STAGES.map((stage, index) => ({
  id: stage.key, name: stage.label, color: stage.color, position: index, systemKey: stage.key, notifyEnabled: false, notifyOnce: false, messageTemplate: '', cards: 0
}));

/** Estado de los avisos de un tablero, en una línea: los tres interruptores (general, tablero, etapa) y la cuenta que envía. */
function notifyState(board: Board, setup: NotificationSetup): { tone: 'on' | 'off' | 'warn'; label: string; hint: string } {
  const stages = board.stages.filter((stage) => stage.notifyEnabled).length;
  if (!setup.enabled) return { tone: 'off', label: 'Notificaciones del CRM apagadas', hint: 'Se activan en Configuración → «Activar notificaciones del CRM».' };
  if (!board.notifyEnabled) return { tone: 'off', label: 'Avisos de este tablero apagados', hint: 'Se activan en los ajustes del tablero.' };
  if (!stages) return { tone: 'off', label: 'Ninguna etapa avisa todavía', hint: 'Abrí el engranaje de una etapa para escribir su mensaje y activarlo.' };
  const label = `${stages} etapa${stages === 1 ? ' avisa' : 's avisan'} al contacto`;
  if (!setup.account.connected) return { tone: 'warn', label: `${label} · WhatsApp desconectado`, hint: 'Los avisos quedan pendientes hasta que WhatsApp vuelva a conectarse.' };
  return { tone: 'on', label, hint: `Se envían por WhatsApp desde ${setup.account.phone || 'la cuenta conectada'}.` };
}

export function CrmBoard() {
  const navigate = useNavigate();
  const { notify } = useAlerts();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const { patchConversation } = useOutcome();
  const [selectedForDetail, setSelectedForDetail] = useState<Conversation | null>(null);
  const [crm, setCrm] = useState<BoardsResponse | null>(null);
  const [boardId, setBoardId] = useState<string | null>(() => { try { return localStorage.getItem(SELECTED_KEY); } catch { return null; } });
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  // Totales reales de cada columna del embudo: las tarjetas se cargan por páginas, el número no.
  const [counts, setCounts] = useState<Record<string, number> | null>(null);
  const [loadingMore, setLoadingMore] = useState<string | null>(null);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));

  const funnel = crm?.boards.find((item) => item.kind === 'funnel') || null;
  const board = crm?.boards.find((item) => item.id === boardId) || funnel;
  const isFunnel = !board || board.kind === 'funnel';
  const canManage = Boolean(crm?.canManage);
  const setup = crm?.notifications || null;
  const funnelId = useRef<string | null>(null);
  funnelId.current = funnel?.id || null;
  const flags = useNotificationFlags(funnel?.id || null);

  const selectBoard = (id: string) => {
    setBoardId(id);
    try { localStorage.setItem(SELECTED_KEY, id); } catch { /* sin almacenamiento: se recuerda solo en esta visita */ }
  };

  const upsertConversation = useCallback((conversation: Conversation) => {
    setConversations((prev) => {
      const idx = prev.findIndex((c) => c.id === conversation.id);
      return idx === -1 ? [conversation, ...prev] : prev.map((c) => (c.id === conversation.id ? conversation : c));
    });
    setSelectedForDetail((prev) => (prev?.id === conversation.id ? conversation : prev));
  }, []);

  const loadBoards = useCallback(() => apiGet<BoardsResponse>('/api/org/crm/boards').then(setCrm).catch(() => {}), []);
  // El embudo trae el total real de cada etapa y sus tarjetas más recientes (el resto, con «Ver más»).
  const loadConversations = useCallback((quiet = false) => {
    if (!quiet) { setLoading(true); setError(null); }
    return apiGet<{ conversations: Conversation[]; counts: Record<string, number> }>('/api/org/crm/funnel')
      .then((data) => { setConversations(data.conversations); setCounts(data.counts); })
      .catch((err) => { if (!quiet) setError(err instanceof ApiError ? err.message : 'No se pudo cargar el tablero'); })
      .finally(() => setLoading(false));
  }, []);
  const countsTimer = useRef<number | undefined>(undefined);
  const refreshCounts = useCallback(() => {
    window.clearTimeout(countsTimer.current);
    countsTimer.current = window.setTimeout(() => {
      apiGet<{ counts: Record<string, number> }>('/api/org/crm/funnel/counts').then((data) => setCounts(data.counts)).catch(() => {});
    }, 700);
  }, []);
  useEffect(() => () => window.clearTimeout(countsTimer.current), []);

  useEffect(() => { loadBoards(); loadConversations(); }, [loadBoards, loadConversations]);

  useEffect(() => {
    const socket = getSocket();
    const onNew = ({ conversation }: { conversation: Conversation }) => { upsertConversation(conversation); refreshCounts(); };
    const onUpdated = ({ conversation }: { conversation: Conversation }) => { upsertConversation(conversation); refreshCounts(); };
    // Otro usuario movió, limpió o restauró: se actualizan los contadores y, si fue en el embudo, sus tarjetas.
    let timer: number | undefined;
    const onCard = (event: { boardId: string; cardId: string | null }) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(loadBoards, 400);
      if (!event.cardId && event.boardId === funnelId.current) loadConversations(true);
    };
    socket.on('conversation:new', onNew);
    socket.on('conversation:updated', onUpdated);
    socket.on('crm:card', onCard);
    return () => {
      window.clearTimeout(timer);
      socket.off('conversation:new', onNew);
      socket.off('conversation:updated', onUpdated);
      socket.off('crm:card', onCard);
    };
  }, [upsertConversation, loadBoards, loadConversations, refreshCounts]);

  // Las conversaciones archivadas con «Limpiar tablero» no se dibujan (siguen intactas en la bandeja).
  const visible = useMemo(() => conversations.filter((c) => !c.crmArchivedAt), [conversations]);

  const funnelStages = useMemo(() => {
    const server = CRM_STAGES.map((item) => funnel?.stages.find((stage) => stage.systemKey === item.key)).filter(Boolean) as BoardStage[];
    return server.length === CRM_STAGES.length ? server : FALLBACK_STAGES;
  }, [funnel]);

  const columns = useMemo(() => {
    const byStage = new Map<CrmStage, Conversation[]>(CRM_STAGES.map((s) => [s.key, []]));
    for (const c of visible) {
      byStage.get(deriveStage(c))!.push(c);
    }
    for (const list of byStage.values()) {
      list.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
    }
    return byStage;
  }, [visible]);

  const activeConversation = visible.find((c) => c.id === activeId) || null;

  async function moveToStage(conversation: Conversation, stage: CrmStage) {
    if (deriveStage(conversation) === stage) return; // misma columna: no se guarda ni se avisa
    setMoving(conversation.id);
    const nextTags = tagsForStage(conversation.tags, stage);
    const nextStatus = statusForStage(stage);
    // Pasar a "Cerradas" pide cómo terminó (venta, perdida, cotización…): la tarjeta no se mueve hasta confirmarlo.
    const closing = Boolean(nextStatus && ['RESOLVED', 'CLOSED'].includes(nextStatus) && !['RESOLVED', 'CLOSED'].includes(conversation.status));
    if (!closing) upsertConversation({ ...conversation, tags: nextTags, status: nextStatus || conversation.status });
    try {
      // crmMoveId identifica este gesto: el servidor guarda primero y recién después encola el aviso de la etapa (una sola vez).
      const res = await patchConversation(conversation, { tags: nextTags, ...(nextStatus ? { status: nextStatus } : {}), crmMoveId: newMoveId() }) as PatchResult;
      if (res) {
        upsertConversation(res.conversation);
        const outcome = describeNotification(res.crmNotification);
        if (outcome) notify(outcome.message, { tone: outcome.tone });
      }
    } catch (err) {
      if (!closing) upsertConversation(conversation);
      notify(err instanceof ApiError ? err.message : MOVE_FAILED, { tone: 'error' });
    } finally {
      setMoving(null);
      refreshCounts();
    }
  }

  // «Ver más» de una columna: trae la página siguiente de esa etapa (sin repetir las que ya están).
  async function loadMore(stage: CrmStage) {
    setLoadingMore(stage);
    try {
      const have = columns.get(stage)?.length || 0;
      const data = await apiGet<{ conversations: Conversation[] }>(`/api/org/crm/funnel/${stage}?skip=${have}`);
      setConversations((prev) => { const known = new Set(prev.map((c) => c.id)); return [...prev, ...data.conversations.filter((c) => !known.has(c.id))]; });
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudieron cargar más tarjetas', { tone: 'error' });
    } finally {
      setLoadingMore(null);
    }
  }
  // Total de una columna: el del servidor, nunca menor que lo que ya se ve (un movimiento recién hecho).
  const totalOf = (stage: CrmStage) => Math.max(counts?.[stage] ?? 0, columns.get(stage)?.length || 0);
  const funnelTotal = CRM_STAGES.reduce((sum, stage) => sum + totalOf(stage.key), 0);

  function handleDragStart(e: DragStartEvent) {
    setActiveId(String(e.active.id));
  }

  function handleDragEnd(e: DragEndEvent) {
    setActiveId(null);
    const { active, over } = e;
    if (!over) return;
    const conversation = visible.find((c) => c.id === active.id);
    const stage = CRM_STAGES.find((s) => s.key === over.id)?.key;
    if (!conversation || !stage) return;
    moveToStage(conversation, stage);
  }

  const close = () => setDialog(null);
  const refresh = () => {
    setRefreshKey((key) => key + 1);
    loadBoards();
    if (isFunnel) loadConversations(true);
  };
  // En el embudo las tarjetas son conversaciones: la cantidad por etapa sale de lo que se ve en pantalla.
  const boardForDialogs = board && isFunnel
    ? { ...board, stages: board.stages.map((stage) => ({ ...stage, cards: totalOf(stage.systemKey as CrmStage) })) }
    : board;
  const state = board && setup ? notifyState(board, setup) : null;
  const notifying = Boolean(setup?.enabled && funnel?.notifyEnabled);
  const stageOf = (conversation: Conversation) => funnelStages.find((stage) => stage.systemKey === deriveStage(conversation));
  const flagOf = (conversation: Conversation) => {
    const flag = flags.get(flagKey(null, conversation.id));
    return flag && flag.stageId === stageOf(conversation)?.id ? flag : undefined;
  };

  return (
    <div className="crm-board-wrap">
      <div className="crm-board-header">
        <PageHeader tone="violet" hero={{ eyebrow: isFunnel ? 'Embudo de ventas' : 'Tablero del CRM', title: isFunnel ? 'Llevá cada oportunidad hasta el cierre.' : `Seguí cada tarjeta de «${board!.name}» etapa por etapa.`, compact: true }}
          icon={<IconLayers />}
          title={isFunnel ? 'Embudo de ventas (CRM)' : board!.name}
          subtitle={isFunnel
            ? 'Arrastrá las tarjetas para cambiar la etapa del cliente. Hacé clic en un contacto para ver notas y detalles.'
            : 'Arrastrá las tarjetas para cambiar de etapa. Si la etapa tiene su aviso activado, el contacto recibe el mensaje.'}
          actions={isFunnel ? !loading && <Pill tone="primary">{funnelTotal.toLocaleString('es-PY')} oportunidades</Pill> : <Pill tone="primary">{board!.stages.reduce((sum, stage) => sum + stage.cards, 0)} tarjetas</Pill>}
        />
      </div>

      {crm && board && (
        <div className="crm-board-bar">
          <div className="crm-board-tabs" role="tablist" aria-label="Tableros del CRM">
            {crm.boards.map((item) => (
              <button key={item.id} type="button" role="tab" aria-selected={item.id === board.id} className={`crm-board-tab ${item.id === board.id ? 'on' : ''}`} onClick={() => selectBoard(item.id)}>
                <Ui name={item.kind === 'funnel' ? 'flow' : 'clipboard'} size={15} /> <span className="crm-board-tab-name">{item.name}</span>
                <span className="crm-board-tab-count">{item.kind === 'funnel' ? funnelTotal : item.stages.reduce((sum, stage) => sum + stage.cards, 0)}</span>
              </button>
            ))}
            {canManage && <button type="button" className="crm-board-tab add" onClick={() => setDialog({ kind: 'new' })}><Ui name="plus" size={15} /> Nuevo tablero</button>}
          </div>
          <div className="crm-board-tools">
            {state && (canManage
              ? <button type="button" className={`crm-notify-chip ${state.tone}`} title={state.hint} onClick={() => setDialog({ kind: 'settings' })}><Ui name="bell" size={14} /> {state.label}</button>
              : <span className={`crm-notify-chip ${state.tone}`} title={state.hint}><Ui name="bell" size={14} /> {state.label}</span>)}
            {!isFunnel && <button type="button" className="btn small" onClick={() => setDialog({ kind: 'add' })}><Ui name="plus" size={14} /> Nueva tarjeta</button>}
            {canManage && (
              <>
                <button type="button" className="btn secondary small" onClick={() => setDialog({ kind: 'settings' })}><Ui name="settings" size={14} /> Ajustes</button>
                <button type="button" className="btn secondary small" onClick={() => setDialog({ kind: 'clean' })}>Limpiar tablero</button>
                <button type="button" className="btn secondary small" onClick={() => setDialog({ kind: 'archived' })}>Archivadas{board.archivedCards ? ` (${board.archivedCards})` : ''}</button>
              </>
            )}
          </div>
        </div>
      )}

      {isFunnel && loading && <p className="crm-board-message">Cargando tablero...</p>}
      {isFunnel && !loading && error && <p className="crm-board-message danger">{error}</p>}

      {isFunnel && !loading && !error && (
        <DndContext sensors={sensors} onDragStart={handleDragStart} onDragEnd={handleDragEnd} onDragCancel={() => setActiveId(null)}>
          <div className="crm-board-columns">
            {funnelStages.map((stage) => (
              <BoardColumn
                key={stage.id}
                stage={stage}
                conversations={columns.get(stage.systemKey as CrmStage) || []}
                total={totalOf(stage.systemKey as CrmStage)}
                loadingMore={loadingMore === stage.systemKey}
                onLoadMore={() => loadMore(stage.systemKey as CrmStage)}
                movingId={moving}
                notifying={notifying && stage.notifyEnabled}
                canManage={canManage}
                flagOf={flagOf}
                onEdit={() => setDialog({ kind: 'stage', stage })}
                onSelectConversation={setSelectedForDetail}
              />
            ))}
          </div>

          <DragOverlay>
            {activeConversation && <div className="crm-board-card dragging"><ConversationCardBody conversation={activeConversation} flag={flagOf(activeConversation)} /></div>}
          </DragOverlay>
        </DndContext>
      )}

      {!isFunnel && board && setup && (
        <CustomBoard key={board.id} board={board} setup={setup} canManage={canManage} refreshKey={refreshKey} onChanged={loadBoards}
          onEditStage={(stage) => setDialog({ kind: 'stage', stage })} onBulkMove={(stage) => setDialog({ kind: 'bulk', stage })} onAddCard={() => setDialog({ kind: 'add' })} />
      )}

      {/* Contact Details & Notes Modal */}
      {selectedForDetail && (
        <ContactDetailModal
          conversation={selectedForDetail}
          stages={funnelStages}
          showHistory={Boolean(crm)}
          onClose={() => setSelectedForDetail(null)}
          onConversationChange={upsertConversation}
          onOpenChat={() => {
            navigate(`/inbox?conversation=${selectedForDetail.id}`);
          }}
        />
      )}

      {dialog?.kind === 'new' && (
        <NewBoardModal onClose={close} onCreated={(created) => {
          close(); selectBoard(created.id); loadBoards();
          notify(`Tablero «${created.name}» creado: empieza vacío. Tu embudo y los demás tableros siguen igual, en sus pestañas.`, { tone: 'success' });
        }} />
      )}
      {boardForDialogs && setup && dialog?.kind === 'settings' && (
        <BoardSettingsModal board={boardForDialogs} setup={setup} onClose={close} onChanged={loadBoards}
          onDeleted={() => { close(); if (funnel) selectBoard(funnel.id); loadBoards(); notify('Tablero eliminado.', { tone: 'success' }); }}
          onEditStage={(stage) => setDialog({ kind: 'stage', stage })} />
      )}
      {board && setup && dialog?.kind === 'stage' && (
        <StageSettingsModal board={board} stage={dialog.stage} setup={setup} onClose={close} onChanged={loadBoards} onSaved={() => { close(); loadBoards(); notify('Etapa guardada.', { tone: 'success' }); }} />
      )}
      {boardForDialogs && dialog?.kind === 'clean' && (
        <CleanBoardModal board={boardForDialogs} onClose={close} onDone={(archived) => {
          close(); refresh();
          notify(`Se archiv${archived === 1 ? 'ó 1 tarjeta' : `aron ${archived} tarjetas`}. No se envió ninguna notificación.`, { tone: 'success' });
        }} />
      )}
      {board && dialog?.kind === 'archived' && <ArchivedModal board={board} onClose={close} onRestored={refresh} />}
      {board && !isFunnel && dialog?.kind === 'add' && (
        <AddCardModal board={board} onClose={close} onCreated={(_card, notification) => {
          close(); refresh();
          const outcome = describeNotification(notification);
          notify(outcome ? outcome.message : 'Tarjeta creada.', { tone: outcome ? outcome.tone : 'success' });
        }} />
      )}
      {board && !isFunnel && dialog?.kind === 'bulk' && (
        <BulkMoveModal board={board} fromStage={dialog.stage} onClose={close} onDone={(moved, notifications) => {
          close(); refresh();
          notify(`Se movi${moved === 1 ? 'ó 1 tarjeta' : `eron ${moved} tarjetas`}. ${notifications ? `Avisos en cola: ${notifications}.` : 'No se envió ninguna notificación.'}`, { tone: 'success' });
        }} />
      )}
    </div>
  );
}

function BoardColumn({
  stage,
  conversations,
  total,
  loadingMore,
  onLoadMore,
  movingId,
  notifying,
  canManage,
  flagOf,
  onEdit,
  onSelectConversation
}: {
  stage: BoardStage;
  conversations: Conversation[];
  total: number;
  loadingMore: boolean;
  onLoadMore: () => void;
  movingId: string | null;
  notifying: boolean;
  canManage: boolean;
  flagOf: (c: Conversation) => NotificationFlag | undefined;
  onEdit: () => void;
  onSelectConversation?: (c: Conversation) => void;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: stage.systemKey || stage.id });

  return (
    <div className={`crm-board-column ${isOver ? 'drag-over' : ''}`} ref={setNodeRef}>
      <StageHeader stage={stage} count={total} notifying={notifying} canManage={canManage} onEdit={onEdit} />
      <div className="crm-board-column-body">
        {conversations.length === 0 && <p className="crm-board-empty">Sin conversaciones</p>}
        {conversations.map((c) => (
          <BoardCard
            key={c.id}
            conversation={c}
            flag={flagOf(c)}
            moving={movingId === c.id}
            onClick={() => onSelectConversation?.(c)}
          />
        ))}
        {total > conversations.length && (
          <button type="button" className="crm-board-more" onClick={onLoadMore} disabled={loadingMore}>
            {loadingMore ? 'Cargando…' : `Ver más (${(total - conversations.length).toLocaleString('es-PY')} más)`}
          </button>
        )}
      </div>
    </div>
  );
}

function BoardCard({
  conversation,
  flag,
  moving,
  onClick
}: {
  conversation: Conversation;
  flag?: NotificationFlag;
  moving?: boolean;
  onClick?: () => void;
}) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({ id: conversation.id });
  const style = transform
    ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` }
    : undefined;

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...listeners}
      {...attributes}
      onClick={() => {
        // Prevent click if we were dragging
        if (!transform) {
          onClick?.();
        }
      }}
      className={`crm-board-card ${moving ? 'moving' : ''} ${isDragging ? 'ghost' : ''}`}
    >
      <ConversationCardBody conversation={conversation} flag={flag} />
    </div>
  );
}

function ConversationCardBody({ conversation, flag }: { conversation: Conversation; flag?: NotificationFlag }) {
  const extraTags = conversation.tags.filter((t) => !CRM_STAGES.some((s) => s.tag === t));
  const contact = conversation.contact;
  const label = contactLabel(contact);

  return (
    <>
      <div className="crm-board-card-top">
        <div
          className="crm-conv-avatar"
          style={{
            width: 32,
            height: 32,
            fontSize: 12,
            borderRadius: '50%',
            overflow: 'hidden',
            flexShrink: 0
          }}
        >
          {contact.avatarUrl ? (
            <img src={contact.avatarUrl} alt={label} style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
          ) : (
            initials(label)
          )}
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="crm-board-card-name" style={{ fontWeight: 700, fontSize: 13 }}>
            {label}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 1 }}>
            {contact.phone ? (
              <span style={{ fontSize: 11, color: 'var(--primary-glow)', fontWeight: 600 }}>
                <Ui name="phone" size={14} /> {formatPhone(contact.phone)}
              </span>
            ) : (
              <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>Sin teléfono</span>
            )}
            <span className="crm-board-card-time">{formatTime(conversation.updatedAt)}</span>
          </div>
        </div>
      </div>

      <div className="crm-board-card-subject" style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
        {conversation.subject || 'Sin asunto'}
      </div>

      {(extraTags.length > 0 || conversation.assignedTo || conversation.department || flag) && (
        <div className="crm-board-card-tags" style={{ marginTop: 6, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {conversation.assignedTo && (
            <span className="crm-board-card-chip agent" style={{ fontSize: 10.5, padding: '2px 6px' }}>
              <Ui name="user" size={14} /> {conversation.assignedTo.name}
            </span>
          )}
          {conversation.department && (
            <span className="crm-board-card-chip" style={{ fontSize: 10.5, padding: '2px 6px', background: 'var(--bg-surface-2)' }}>
              <Ui name="building" size={14} /> {conversation.department.name}
            </span>
          )}
          {extraTags.map((t) => (
            <span key={t} className="crm-board-card-chip" style={{ fontSize: 10.5, padding: '2px 6px' }}>
              {t}
            </span>
          ))}
          <FlagChip flag={flag} />
        </div>
      )}
    </>
  );
}

/* =========================================================
   CONTACT DETAIL & NOTES MODAL
   ========================================================= */
function ContactDetailModal({
  conversation,
  stages,
  showHistory,
  onClose,
  onConversationChange,
  onOpenChat
}: {
  conversation: Conversation;
  stages: BoardStage[];
  showHistory: boolean;
  onClose: () => void;
  onConversationChange: (c: Conversation) => void;
  onOpenChat: () => void;
}) {
  const [agents, setAgents] = useState<OrgUser[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [notes, setNotes] = useState<Message[]>([]);
  const [newNote, setNewNote] = useState('');
  const [savingNote, setSavingNote] = useState(false);
  const [updating, setUpdating] = useState(false);
  const { patchConversation } = useOutcome();
  const { notify } = useAlerts();

  const contact = conversation.contact;
  const currentStage = deriveStage(conversation);

  useEffect(() => {
    apiGet<{ users: OrgUser[] }>('/api/org/users').then((d) => setAgents(d.users)).catch(() => {});
    apiGet<{ departments: Department[] }>('/api/org/departments').then((d) => setDepartments(d.departments)).catch(() => {});
    apiGet<{ messages: Message[] }>(`/api/org/conversations/${conversation.id}/messages`)
      .then((d) => {
        setNotes(d.messages.filter((m) => m.direction === 'NOTE'));
      })
      .catch(() => {});
  }, [conversation.id]);

  async function handleAddNote(e: FormEvent) {
    e.preventDefault();
    if (!newNote.trim() || savingNote) return;
    setSavingNote(true);
    try {
      const res = await apiPost<{ message: Message }>(`/api/org/conversations/${conversation.id}/messages`, {
        content: newNote.trim(),
        type: 'note'
      });
      setNotes((prev) => [...prev, res.message]);
      setNewNote('');
    } catch (err) {
      console.error(err);
    } finally {
      setSavingNote(false);
    }
  }

  async function handleStageChange(stage: CrmStage) {
    setUpdating(true);
    const nextTags = tagsForStage(conversation.tags, stage);
    const nextStatus = statusForStage(stage);
    try {
      // Cambiar la etapa desde la ficha equivale a arrastrar la tarjeta: mismo aviso, con las mismas reglas.
      const res = await patchConversation(conversation, { tags: nextTags, ...(nextStatus ? { status: nextStatus } : {}), crmMoveId: newMoveId() }) as PatchResult;
      if (res) {
        onConversationChange(res.conversation);
        const outcome = describeNotification(res.crmNotification);
        if (outcome) notify(outcome.message, { tone: outcome.tone });
      }
    } catch (err) {
      notify(err instanceof ApiError ? err.message : MOVE_FAILED, { tone: 'error' });
    } finally {
      setUpdating(false);
    }
  }

  async function handleAssignAgent(agentId: string) {
    setUpdating(true);
    try {
      const res = await apiPatch<{ conversation: Conversation }>(`/api/org/conversations/${conversation.id}`, {
        assignedToId: agentId || null
      });
      onConversationChange(res.conversation);
    } catch (err) {
      console.error(err);
    } finally {
      setUpdating(false);
    }
  }

  async function handleAssignDept(deptId: string) {
    setUpdating(true);
    try {
      const res = await apiPatch<{ conversation: Conversation }>(`/api/org/conversations/${conversation.id}`, {
        departmentId: deptId || null
      });
      onConversationChange(res.conversation);
    } catch (err) {
      console.error(err);
    } finally {
      setUpdating(false);
    }
  }

  const cleanPhone = isUsablePhone(contact.phone) ? phoneDigits(contact.phone) : null;

  return (
    <Modal title={`Ficha de Contacto: ${contactLabel(contact)}`} onClose={onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {/* Contact Info Header */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            padding: 14,
            background: 'var(--bg-surface-2)',
            borderRadius: 12,
            border: '1px solid var(--border-color)'
          }}
        >
          <div
            style={{
              width: 52,
              height: 52,
              borderRadius: '50%',
              background: 'linear-gradient(135deg, var(--primary) 0%, var(--accent) 100%)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: '#fff',
              fontSize: 20,
              fontWeight: 800,
              flexShrink: 0
            }}
          >
            {contact.avatarUrl ? (
              <img
                src={contact.avatarUrl}
                alt={contactLabel(contact)}
                style={{ width: '100%', height: '100%', borderRadius: '50%', objectFit: 'cover' }}
              />
            ) : (
              initials(contactLabel(contact))
            )}
          </div>

          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 16, fontWeight: 800, color: 'var(--text-main)' }}>
              {contactLabel(contact)}
            </div>
            {contact.phone && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 3 }}>
                <span style={{ fontSize: 13, color: 'var(--primary-glow)', fontWeight: 600 }}>
                  <Ui name="phone" size={14} /> {formatPhone(contact.phone)}
                </span>
                {cleanPhone && (
                  <a
                    href={`https://wa.me/${cleanPhone}`}
                    target="_blank"
                    rel="noreferrer"
                    style={{
                      fontSize: 11,
                      background: 'rgba(37, 211, 102, 0.15)',
                      color: '#25d366',
                      padding: '2px 8px',
                      borderRadius: 10,
                      textDecoration: 'none',
                      fontWeight: 700
                    }}
                  >
                    Abrir en WhatsApp <Ui name="external" size={14} />
                  </a>
                )}
              </div>
            )}
            {contact.email && (
              <div style={{ fontSize: 12, color: 'var(--text-dim)', marginTop: 2 }}>
                <Ui name="mail" size={14} /> {contact.email}
              </div>
            )}
          </div>
        </div>

        {/* Action Controls (Stage, Agent, Dept) */}
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 12 }}>
          <div className="field">
            <label style={{ fontSize: 12 }}>Etapa CRM</label>
            <select
              className="input"
              value={currentStage}
              disabled={updating}
              onChange={(e) => handleStageChange(e.target.value as CrmStage)}
            >
              {stages.map((s) => (
                <option key={s.id} value={s.systemKey || s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>

          <div className="field">
            <label style={{ fontSize: 12 }}>Agente Asignado</label>
            <select
              className="input"
              value={conversation.assignedTo?.id || ''}
              disabled={updating}
              onChange={(e) => handleAssignAgent(e.target.value)}
            >
              <option value="">Sin asignar</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.role})
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="field">
          <label style={{ fontSize: 12 }}>Departamento</label>
          <select
            className="input"
            value={conversation.department?.id || ''}
            disabled={updating}
            onChange={(e) => handleAssignDept(e.target.value)}
          >
            <option value="">Sin departamento</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </div>

        {/* Internal Notes Section */}
        <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: 14 }}>
          <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-main)', marginBottom: 8 }}>
            <Ui name="note" size={16} /> Notas Internas del Cliente ({notes.length})
          </div>

          <div
            style={{
              maxHeight: 140,
              overflowY: 'auto',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              marginBottom: 10
            }}
          >
            {notes.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-dim)', fontStyle: 'italic' }}>
                No hay notas registradas para este contacto.
              </div>
            ) : (
              notes.map((n) => (
                <div
                  key={n.id}
                  style={{
                    fontSize: 12,
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-surface-2)',
                    border: '1px solid var(--border-subtle)'
                  }}
                >
                  <div style={{ color: 'var(--text-main)' }}>{n.content}</div>
                  <div style={{ fontSize: 10, color: 'var(--text-dim)', marginTop: 4 }}>
                    {n.sender?.name || 'Agente'} · {formatTime(n.createdAt)}
                  </div>
                </div>
              ))
            )}
          </div>

          <form onSubmit={handleAddNote} style={{ display: 'flex', gap: 8 }}>
            <input
              className="input"
              style={{ flex: 1, fontSize: 12.5 }}
              placeholder="Escribe una nota interna..."
              value={newNote}
              onChange={(e) => setNewNote(e.target.value)}
            />
            <button type="submit" className="btn small" disabled={savingNote || !newNote.trim()}>
              {savingNote ? 'Guardando...' : 'Guardar Nota'}
            </button>
          </form>
        </div>

        {showHistory && (
          <div style={{ borderTop: '1px solid var(--border-color)', paddingTop: 14 }}>
            <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-main)', marginBottom: 8 }}>
              <Ui name="bell" size={16} /> Avisos por cambio de etapa
            </div>
            <NotificationHistory conversationId={conversation.id} />
          </div>
        )}

        {/* Direct Action Button */}
        <div style={{ display: 'flex', gap: 10, marginTop: 6, borderTop: '1px solid var(--border-color)', paddingTop: 14 }}>
          <button
            type="button"
            className="btn"
            style={{ flex: 1, justifyContent: 'center' }}
            onClick={() => {
              onClose();
              onOpenChat();
            }}
          >
            <Ui name="chat" size={16} /> Abrir Conversación en Chat <Ui name="arrow-right" size={14} />
          </button>
          <button type="button" className="btn secondary" onClick={onClose}>
            Cerrar
          </button>
        </div>
      </div>
    </Modal>
  );
}
