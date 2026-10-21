import { ChangeEvent, ClipboardEvent, DragEvent, FormEvent, KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PartnerBadge } from './partner/PartnerBadge';
import { apiGet, apiPost, apiUpload, ApiError } from '../lib/api';
import { getSocket } from '../lib/socket';
import { formatFileSize, formatTime, initials } from '../lib/format';
import { PRESENCE_COLOR, PRESENCE_LABEL } from '../lib/presence';
import { useAuth } from '../context/AuthContext';
import { useAlerts } from '../context/AlertContext';
import { Ui } from './Ui';
import { RichText } from './RichText';
import { EmojiPicker } from './EmojiPicker';
import { PlyrVideo, WaveAudio } from './MediaPlayers';
import { DocumentIcon } from './DocumentIcon';
import { Modal } from './Modal';
import { can } from '../lib/permissions';
import type { AgentPresence, AgentPresenceStatus } from '../types';
import '../styles/internal-chat.css';

// Chat interno entre usuarios de la empresa (pestaña "Internas" del Inbox): texto, emojis, fotos, videos, audios,
// documentos, notas de voz, reacciones, tildes como WhatsApp y transferencias (a un compañero o a un área).
// Mismo aspecto que el chat con clientes.

export type InternalAttachment = { id: string; fileName: string; mimeType: string; size: number };
export type InternalReaction = { userId: string; emoji: string };
export type InternalPerson = { id: string; name: string };
export type InternalTransfer = {
  id: string;
  status: 'pending' | 'accepted' | 'rejected' | 'cancelled';
  note: string | null;
  from: InternalPerson;
  requester: InternalPerson;
  to: InternalPerson | null;
  acceptedBy: InternalPerson | null;
  department: InternalPerson | null;
  sourceThreadId: string;
  targetThreadId: string | null;
  createdAt: string;
  respondedAt: string | null;
};
export type InternalMessage = {
  id: string;
  threadId: string;
  senderUserId: string;
  /** message = escrito por alguien; event = aviso del sistema; transfer = tarjeta de una conversación transferida. */
  kind?: 'message' | 'event' | 'transfer';
  transfer?: InternalTransfer | null;
  content: string;
  voice: boolean;
  reactions: InternalReaction[];
  attachment: InternalAttachment | null;
  createdAt: string;
};
export type InternalReceipt = { userId: string; deliveredAt: string | null; readAt: string | null };
export type InternalColleague = {
  user: { id: string; name: string; role: string; active: boolean; avatarUrl?: string | null; partnerVerified?: boolean; departments?: string[] };
  threadId: string | null;
  lastMessage: InternalMessage | null;
  unread: number;
  receipt: InternalReceipt | null;
};
type InternalEvent = { message: InternalMessage; sender: { id: string; name: string; role: string }; recipientId?: string; peerId?: string | null; receipt?: InternalReceipt | null };
type TransferEvent = { transfer: InternalTransfer; action: 'created' | 'accepted' | 'rejected' | 'cancelled' };
export type InternalDepartment = { id: string; name: string };

/** Con quién es ese chat para mí (los avisos los firma alguien que puede no ser parte del chat). */
function peerOf(event: InternalEvent, meId: string | undefined) {
  if (event.peerId) return event.peerId;
  return event.sender.id === meId ? event.recipientId || null : event.sender.id;
}
type ReceiptEvent = { threadId: string; userId: string; deliveredAt: string | null; readAt: string | null };

const ROLE_LABEL: Record<string, string> = { OWNER: 'Propietario', ADMIN: 'Administrador', SUPERVISOR: 'Supervisor', AGENT: 'Agente' };
const QUICK_REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const FILE_ACCEPT = 'image/*,audio/*,video/*,.pdf,.doc,.docx,.xls,.xlsx,.txt';
const MAX_FILE_BYTES = 15 * 1024 * 1024;

export const internalAttachmentUrl = (id: string) => `/api/org/internal-chat/attachments/${id}`;

function attachmentLabel(message: InternalMessage) {
  if (message.kind === 'transfer') return `🔄 ${message.transfer?.from.name || 'Alguien'} te pasó esta conversación`;
  if (message.kind === 'event') return message.content;
  const a = message.attachment;
  if (!a) return message.content;
  const kind = message.voice ? '🎤 Nota de voz' : a.mimeType.startsWith('image/') ? '📷 Foto' : a.mimeType.startsWith('video/') ? '🎬 Video' : a.mimeType.startsWith('audio/') ? '🎵 Audio' : `📄 ${a.fileName}`;
  return message.content ? `${kind} · ${message.content}` : kind;
}

type TickStatus = 'sent' | 'delivered' | 'read';
function tickStatus(message: InternalMessage, receipt: InternalReceipt | null | undefined): TickStatus {
  const at = new Date(message.createdAt).getTime();
  if (receipt?.readAt && new Date(receipt.readAt).getTime() >= at) return 'read';
  if (receipt?.deliveredAt && new Date(receipt.deliveredAt).getTime() >= at) return 'delivered';
  return 'sent';
}

// Igual que WhatsApp: ✓ enviado, ✓✓ gris entregado, ✓✓ azul visto.
function Ticks({ status }: { status: TickStatus }) {
  const title = { sent: 'Enviado', delivered: 'Entregado', read: 'Visto' }[status];
  return <span className={`chat-msg-ticks ${status}`} title={title} aria-label={title}>{status === 'sent' ? '✓' : '✓✓'}</span>;
}

/** Lista de compañeros, presencia, no leídos y tildes; al día por socket aunque no esté abierta la pestaña. */
export function useInternalChat(activeUserId: string | null) {
  const { user: me } = useAuth();
  const [colleagues, setColleagues] = useState<InternalColleague[]>([]);
  const [departments, setDepartments] = useState<InternalDepartment[]>([]);
  const [pending, setPending] = useState<InternalTransfer[]>([]);
  const [presence, setPresence] = useState<AgentPresence[]>([]);
  const [loading, setLoading] = useState(true);
  const activeRef = useRef(activeUserId);
  activeRef.current = activeUserId;

  const reload = useCallback(async () => {
    try {
      const data = await apiGet<{ colleagues: InternalColleague[]; departments: InternalDepartment[] }>('/api/org/internal-chat');
      setColleagues(data.colleagues);
      setDepartments(data.departments || []);
    } catch {
      /* sin conexión: queda la lista anterior */
    } finally {
      setLoading(false);
    }
  }, []);

  // Transferencias que me esperan (a mí o a un área mía).
  const reloadPending = useCallback(async () => {
    try {
      setPending((await apiGet<{ transfers: InternalTransfer[] }>('/api/org/internal-chat/transfers/pending')).transfers);
    } catch { /* sin conexión */ }
  }, []);

  useEffect(() => {
    void reload();
    void reloadPending();
    apiGet<{ presence: AgentPresence[] }>('/api/org/presence').then((d) => setPresence(d.presence)).catch(() => {});
    const socket = getSocket();
    const onPresence = ({ presence: list }: { presence: AgentPresence[] }) => setPresence(list);
    const onMessage = (event: InternalEvent) => {
      const { message, sender, receipt } = event;
      const otherId = peerOf(event, me?.id);
      if (!otherId) return;
      setColleagues((prev) => {
        const current = prev.find((c) => c.user.id === otherId);
        if (!current) { void reload(); return prev; }
        const incoming = sender.id !== me?.id && activeRef.current !== otherId;
        const updated: InternalColleague = {
          ...current,
          threadId: message.threadId,
          lastMessage: message,
          unread: incoming ? current.unread + 1 : current.unread,
          receipt: sender.id === me?.id && receipt ? receipt : current.receipt
        };
        return [updated, ...prev.filter((c) => c.user.id !== otherId)];
      });
    };
    const onUpdated = ({ message }: { message: InternalMessage }) => setColleagues((prev) => prev.map((c) => (c.lastMessage?.id === message.id ? { ...c, lastMessage: message } : c)));
    const onReceipt = ({ userId, deliveredAt, readAt }: ReceiptEvent) => setColleagues((prev) => prev.map((c) => (c.user.id === userId ? { ...c, receipt: { userId, deliveredAt, readAt } } : c)));
    const onRead = ({ userId }: { userId: string }) => setColleagues((prev) => prev.map((c) => (c.user.id === userId ? { ...c, unread: 0 } : c)));
    const onTransfer = () => { void reloadPending(); };
    socket.on('agent:presence_list', onPresence);
    socket.on('internal:transfer', onTransfer);
    socket.on('internal:message', onMessage);
    socket.on('internal:updated', onUpdated);
    socket.on('internal:receipt', onReceipt);
    socket.on('internal:read', onRead);
    return () => {
      socket.off('agent:presence_list', onPresence);
      socket.off('internal:transfer', onTransfer);
      socket.off('internal:message', onMessage);
      socket.off('internal:updated', onUpdated);
      socket.off('internal:receipt', onReceipt);
      socket.off('internal:read', onRead);
    };
  }, [me?.id, reload, reloadPending]);

  const markRead = useCallback((userId: string) => {
    setColleagues((prev) => prev.map((c) => (c.user.id === userId ? { ...c, unread: 0 } : c)));
    apiPost(`/api/org/internal-chat/${userId}/read`, {}).catch(() => {});
  }, []);

  const presenceOf = useCallback((userId: string): AgentPresenceStatus => {
    const p = presence.find((item) => item.userId === userId);
    return p && p.online ? p.status : 'offline';
  }, [presence]);

  const unreadTotal = colleagues.reduce((sum, c) => sum + c.unread, 0);
  return { colleagues, departments, pending, loading, presenceOf, unreadTotal, markRead, reload, reloadPending };
}

export function ColleagueAvatar({ name, status, size, avatarUrl, verified }: { name: string; status?: AgentPresenceStatus; size?: number; avatarUrl?: string | null; /** Estrella «Socio verificado». */ verified?: boolean }) {
  return (
    <span className="internal-avatar" aria-hidden="true" style={size ? { width: size, height: size, fontSize: Math.round(size / 3) } : undefined}>
      {avatarUrl ? <img src={avatarUrl} alt="" loading="lazy" /> : initials(name)}
      {status && <i className="internal-presence-dot" style={{ background: PRESENCE_COLOR[status] }} />}
      {verified && <PartnerBadge overlay size={10} />}
    </span>
  );
}

export function InternalChatList({
  colleagues,
  loading,
  search,
  selectedId,
  presenceOf,
  onSelect
}: {
  colleagues: InternalColleague[];
  loading: boolean;
  search: string;
  selectedId: string | null;
  presenceOf: (userId: string) => AgentPresenceStatus;
  onSelect: (userId: string) => void;
}) {
  const { user: me } = useAuth();
  const q = search.trim().toLowerCase();
  const list = q ? colleagues.filter((c) => c.user.name.toLowerCase().includes(q)) : colleagues;
  if (loading) return <p style={{ padding: 16, color: 'var(--text-dim)', fontSize: 13 }}>Cargando...</p>;
  if (list.length === 0) {
    return <p style={{ padding: 16, color: 'var(--text-dim)', fontSize: 13 }}>{q ? 'Nadie del equipo coincide con la búsqueda.' : 'Todavía no hay otras personas en tu equipo. Sumalas desde Usuarios.'}</p>;
  }
  return (
    <>
      {list.map((c) => {
        const status = presenceOf(c.user.id);
        const last = c.lastMessage;
        const mine = last && last.senderUserId === me?.id;
        return (
          <div
            key={c.user.id}
            className={`crm-conv-item ${selectedId === c.user.id ? 'active' : ''} ${c.unread > 0 ? 'unread' : ''}`}
            onClick={() => onSelect(c.user.id)}
            role="button"
            tabIndex={0}
            aria-label={`Chat interno con ${c.user.name}`}
            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(c.user.id); } }}
          >
            <div className="crm-conv-avatar-box"><ColleagueAvatar name={c.user.name} status={status} avatarUrl={c.user.avatarUrl} verified={c.user.partnerVerified} /></div>
            <div className="crm-conv-content">
              <div className="crm-conv-name-row">
                <span className="crm-conv-name">{c.user.name}</span>
                {last && <span className="crm-conv-time">{formatTime(last.createdAt)}</span>}
              </div>
              <div className="crm-conv-preview">
                <span className="crm-conv-lastmsg">
                  {last && mine ? <Ticks status={tickStatus(last, c.receipt)} /> : null} {last ?`${mine ? 'Tú: ' : ''}${attachmentLabel(last)}` : `${PRESENCE_LABEL[status]} · sin mensajes todavía`}
                </span>
              </div>
              <div style={{ marginTop: 4, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                <span style={{ fontSize: 10.5, color: 'var(--text-dim)' }}>{c.user.active ? (ROLE_LABEL[c.user.role] || c.user.role) : 'Desactivado'}</span>
                {c.unread > 0 && <span className="crm-unread-pill" title={`${c.unread} mensaje(s) sin leer`}>{c.unread > 99 ? '99+' : c.unread}</span>}
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}

function dayLabel(iso: string) {
  const date = new Date(iso);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return 'Hoy';
  if (date.toDateString() === yesterday.toDateString()) return 'Ayer';
  return date.toLocaleDateString('es-PY', { weekday: 'long', day: 'numeric', month: 'long' });
}

function AttachmentView({ message, outbound, onOpenImage }: { message: InternalMessage; outbound: boolean; onOpenImage: (url: string, fileName: string) => void }) {
  const a = message.attachment;
  if (!a) return null;
  const url = internalAttachmentUrl(a.id);
  if (a.mimeType.startsWith('image/')) {
    return (
      <div className="crm-msg-media-wrap">
        <img src={url} alt={a.fileName} className="crm-msg-image" loading="lazy" onClick={() => onOpenImage(url, a.fileName)} title="Clic para ampliar"
          style={{ cursor: 'pointer', borderRadius: 8, maxWidth: '100%', maxHeight: 280, display: 'block' }} />
        <a href={url} download={a.fileName} className="crm-msg-download-btn" title="Descargar"><Ui name="download" size={16} /></a>
      </div>
    );
  }
  if (a.mimeType.startsWith('video/')) {
    return (
      <div className="crm-msg-media-wrap">
        <PlyrVideo src={url} />
        <a href={url} download={a.fileName} className="crm-msg-download-btn" title="Descargar"><Ui name="download" size={16} /></a>
      </div>
    );
  }
  if (a.mimeType.startsWith('audio/')) return <WaveAudio src={url} outbound={outbound} />;
  return (
    <a href={url} target="_blank" rel="noreferrer" className="crm-msg-document">
      <DocumentIcon mimeType={a.mimeType} fileName={a.fileName} />
      <span>{a.fileName}<small style={{ display: 'block', opacity: 0.7 }}>{formatFileSize(a.size)}</small></span>
      <Ui name="download" size={14} className="crm-msg-document-download" />
    </a>
  );
}

export function InternalChatPane({
  colleague,
  status,
  onBack,
  onRead,
  onOpenImage,
  onToggleInfo,
  colleagues,
  departments,
  presenceOf
}: {
  colleague: InternalColleague;
  status: AgentPresenceStatus;
  onBack: () => void;
  onRead: (userId: string) => void;
  onOpenImage: (url: string, fileName: string) => void;
  onToggleInfo: () => void;
  colleagues: InternalColleague[];
  departments: InternalDepartment[];
  presenceOf: (userId: string) => AgentPresenceStatus;
}) {
  const { user: me } = useAuth();
  const { notify } = useAlerts();
  const [showTransfer, setShowTransfer] = useState(false);
  const [historyOf, setHistoryOf] = useState<InternalTransfer | null>(null);
  const otherId = colleague.user.id;
  const firstName = colleague.user.name.split(' ')[0];
  const [messages, setMessages] = useState<InternalMessage[]>([]);
  const [receipt, setReceipt] = useState<InternalReceipt | null>(colleague.receipt);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [content, setContent] = useState('');
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [showEmoji, setShowEmoji] = useState(false);
  const [pickerFor, setPickerFor] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const discardRecording = useRef(false);
  const stickToBottom = useRef(true);

  const upsert = useCallback((message: InternalMessage) => {
    setMessages((prev) => (prev.some((m) => m.id === message.id) ? prev.map((m) => (m.id === message.id ? message : m)) : [...prev, message]));
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setMessages([]);
    stickToBottom.current = true;
    apiGet<{ messages: InternalMessage[]; hasMore: boolean; receipt: InternalReceipt | null }>(`/api/org/internal-chat/${otherId}/messages`)
      .then((data) => { if (alive) { setMessages(data.messages); setHasMore(data.hasMore); setReceipt(data.receipt); } })
      .catch(() => { if (alive) notify('No se pudo cargar el chat interno', { tone: 'error' }); })
      .finally(() => { if (alive) setLoading(false); });
    onRead(otherId);
    inputRef.current?.focus();
    return () => { alive = false; };
  }, [otherId, onRead, notify]);

  // Volver a la pestaña con el chat abierto lo marca visto.
  useEffect(() => {
    const onFocus = () => onRead(otherId);
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [otherId, onRead]);

  useEffect(() => {
    const socket = getSocket();
    const onMessage = (event: InternalEvent) => {
      const { message, sender, receipt: r } = event;
      if (peerOf(event, me?.id) !== otherId) return;
      stickToBottom.current = true;
      upsert(message);
      if (sender.id === me?.id && r) setReceipt(r);
      if (sender.id === otherId && document.hasFocus() && !document.hidden) onRead(otherId);
    };
    const onUpdated = ({ message }: { message: InternalMessage }) => setMessages((prev) => prev.map((m) => (m.id === message.id ? message : m)));
    const onReceipt = ({ userId, deliveredAt, readAt }: ReceiptEvent) => { if (userId === otherId) setReceipt({ userId, deliveredAt, readAt }); };
    // Cambió el estado de una transferencia (aceptada, rechazada, cancelada): se actualizan sus avisos y tarjetas.
    const onTransfer = ({ transfer }: TransferEvent) => setMessages((prev) => prev.map((m) => (m.transfer?.id === transfer.id ? { ...m, transfer } : m)));
    socket.on('internal:transfer', onTransfer);
    socket.on('internal:message', onMessage);
    socket.on('internal:updated', onUpdated);
    socket.on('internal:receipt', onReceipt);
    return () => {
      socket.off('internal:message', onMessage);
      socket.off('internal:updated', onUpdated);
      socket.off('internal:receipt', onReceipt);
      socket.off('internal:transfer', onTransfer);
    };
  }, [otherId, me?.id, upsert, onRead]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages, loading]);

  // Fotos y videos terminan de cargar después: si estabas abajo, se sigue viendo el último mensaje.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const stick = () => { if (stickToBottom.current) el.scrollTop = el.scrollHeight; };
    el.addEventListener('load', stick, true);
    el.addEventListener('loadedmetadata', stick, true);
    return () => { el.removeEventListener('load', stick, true); el.removeEventListener('loadedmetadata', stick, true); };
  }, [otherId]);

  useEffect(() => {
    if (!recording) return;
    setRecordingSeconds(0);
    const timer = window.setInterval(() => setRecordingSeconds((s) => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, [recording]);

  // Si se cierra el chat grabando, se corta el micrófono sin enviar.
  useEffect(() => () => { discardRecording.current = true; recorderRef.current?.stop(); }, [otherId]);

  async function loadOlder() {
    if (!messages.length) return;
    setLoadingOlder(true);
    const el = scrollRef.current;
    const previousHeight = el?.scrollHeight || 0;
    try {
      const data = await apiGet<{ messages: InternalMessage[]; hasMore: boolean }>(`/api/org/internal-chat/${otherId}/messages?before=${encodeURIComponent(messages[0].createdAt)}`);
      stickToBottom.current = false;
      setMessages((prev) => [...data.messages, ...prev]);
      setHasMore(data.hasMore);
      requestAnimationFrame(() => { if (el) el.scrollTop = el.scrollHeight - previousHeight; });
    } catch {
      notify('No se pudieron cargar los mensajes anteriores', { tone: 'error' });
    } finally {
      setLoadingOlder(false);
    }
  }

  function applySent(res: InternalEvent) {
    stickToBottom.current = true;
    upsert(res.message);
    if (res.receipt) setReceipt(res.receipt);
  }

  async function send(event?: FormEvent) {
    event?.preventDefault();
    const text = content.trim();
    if (!text || sending) return;
    setSending(true);
    try {
      applySent(await apiPost<InternalEvent>(`/api/org/internal-chat/${otherId}/messages`, { content: text }));
      setContent('');
      setShowEmoji(false);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo enviar el mensaje', { tone: 'error' });
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  }

  // El texto escrito viaja como pie del archivo (como en WhatsApp).
  async function uploadFile(file: Blob, fileName: string, { ptt = false } = {}) {
    if (file.size > MAX_FILE_BYTES) {
      notify(`El archivo supera ${formatFileSize(MAX_FILE_BYTES)}.`, { tone: 'error' });
      return;
    }
    setUploading(true);
    try {
      const form = new FormData();
      form.append('file', file, fileName);
      const caption = ptt ? '' : content.trim();
      if (caption) form.append('content', caption);
      if (ptt) form.append('ptt', 'true');
      applySent(await apiUpload<InternalEvent>(`/api/org/internal-chat/${otherId}/attachments`, form));
      if (caption) setContent('');
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo enviar el archivo', { tone: 'error' });
    } finally {
      setUploading(false);
    }
  }

  async function sendFiles(files: FileList | File[]) {
    for (const file of Array.from(files)) await uploadFile(file, file.name);
  }

  function onFileChosen(event: ChangeEvent<HTMLInputElement>) {
    const files = event.target.files;
    if (files?.length) void sendFiles(files);
    event.target.value = '';
  }

  function onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const files = Array.from(event.clipboardData.files || []);
    if (!files.length) return;
    event.preventDefault();
    void sendFiles(files);
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    if (event.dataTransfer.files?.length) void sendFiles(event.dataTransfer.files);
  }

  async function toggleRecording() {
    if (recording) {
      discardRecording.current = false;
      recorderRef.current?.stop();
      return;
    }
    let activeStream: MediaStream | null = null;
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('Este navegador no admite grabación de audio');
      const stream = activeStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      const types = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
      const preferred = typeof MediaRecorder.isTypeSupported === 'function' ? types.find((type) => MediaRecorder.isTypeSupported(type)) : undefined;
      const recorder = preferred ? new MediaRecorder(stream, { mimeType: preferred }) : new MediaRecorder(stream);
      chunksRef.current = [];
      discardRecording.current = false;
      recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
      recorder.onstop = () => {
        stream.getTracks().forEach((t) => t.stop());
        setRecording(false);
        recorderRef.current = null;
        if (discardRecording.current) return;
        const mimeType = recorder.mimeType || preferred || 'audio/webm';
        const extension = mimeType.includes('ogg') ? 'ogg' : mimeType.includes('mp4') ? 'm4a' : 'webm';
        const blob = new Blob(chunksRef.current, { type: mimeType.split(';')[0] });
        if (!blob.size) { notify('La grabación quedó vacía. Probá nuevamente.', { tone: 'error' }); return; }
        void uploadFile(blob, `nota-de-voz-${Date.now()}.${extension}`, { ptt: true });
      };
      recorderRef.current = recorder;
      recorder.start(250);
      setRecording(true);
    } catch (err) {
      activeStream?.getTracks().forEach((track) => track.stop());
      notify(err instanceof Error && err.message.includes('no admite') ? err.message : 'No se pudo acceder al micrófono. Revisá los permisos del navegador.', { tone: 'error' });
    }
  }

  function cancelRecording() {
    discardRecording.current = true;
    recorderRef.current?.stop();
  }

  async function cancelTransfer(transfer: InternalTransfer) {
    try {
      await apiPost(`/api/org/internal-chat/transfers/${transfer.id}/cancel`, {});
      notify('Transferencia cancelada', { tone: 'success' });
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo cancelar la transferencia', { tone: 'error' });
    }
  }

  async function react(message: InternalMessage, emoji: string | null) {
    setPickerFor(null);
    try {
      const res = await apiPost<{ message: InternalMessage }>(`/api/org/internal-chat/messages/${message.id}/reactions`, { emoji });
      upsert(res.message);
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo reaccionar', { tone: 'error' });
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  }

  const rows = useMemo(() => {
    const out: Array<{ day: string } | { message: InternalMessage }> = [];
    let lastDay = '';
    for (const message of messages) {
      const day = new Date(message.createdAt).toDateString();
      if (day !== lastDay) { out.push({ day: message.createdAt }); lastDay = day; }
      out.push({ message });
    }
    return out;
  }, [messages]);

  const nameOf = (userId: string) => (userId === me?.id ? 'Vos' : colleague.user.name);

  return (
    <div className="internal-pane" onDragOver={(e) => { if (colleague.user.active && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }} onDragLeave={(e) => { if (e.currentTarget === e.target) setDragging(false); }} onDrop={onDrop}>
      <div className="crm-chat-header">
        <div className="crm-chat-user-header">
          <button type="button" className="composer-action-btn internal-back-btn" onClick={onBack} title="Volver a la lista" aria-label="Volver a la lista">
            <Ui name="chevron-left" size={16} />
          </button>
          <div className="crm-conv-avatar-box"><ColleagueAvatar name={colleague.user.name} status={status} avatarUrl={colleague.user.avatarUrl} verified={colleague.user.partnerVerified} /></div>
          <div>
            <span style={{ fontSize: 15, fontWeight: 800, color: 'var(--text-main)' }}>{colleague.user.name}</span>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 11.5, marginTop: 1, color: 'var(--text-dim)', fontWeight: 600 }}>
              <span>{ROLE_LABEL[colleague.user.role] || colleague.user.role}</span>
              <span style={{ color: PRESENCE_COLOR[status] }}>● {PRESENCE_LABEL[status]}</span>
              <span><Ui name="lock" size={12} /> Chat interno del equipo</span>
            </div>
          </div>
        </div>
        <div className="crm-chat-header-actions">
          {can(me, 'transferChats') && (
            <button type="button" className="btn secondary small" onClick={() => setShowTransfer(true)} disabled={!messages.length}
              title={messages.length ? `Pasarle esta conversación con ${firstName} a otra persona o a un área` : 'Primero tiene que haber mensajes para transferir'}>
              <Ui name="transfer" size={15} /> Transferir
            </button>
          )}
          <button type="button" className="composer-action-btn" onClick={onToggleInfo} title="Información y archivos compartidos" aria-label="Información y archivos compartidos">
            <Ui name="user" size={18} />
          </button>
        </div>
      </div>

      <div className="crm-chat-messages-body" ref={scrollRef} onScroll={() => {
        const el = scrollRef.current;
        if (el) stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
      }}>
        {hasMore && !loading && (
          <button type="button" className="btn secondary small internal-older-btn" onClick={() => { void loadOlder(); }} disabled={loadingOlder}>
            {loadingOlder ? 'Cargando…' : 'Ver mensajes anteriores'}
          </button>
        )}
        {loading && <p style={{ color: 'var(--text-dim)', textAlign: 'center' }}>Cargando chat…</p>}
        {!loading && messages.length === 0 && (
          <p style={{ color: 'var(--text-dim)', textAlign: 'center' }}>Escribile a {firstName}. Lo ven ustedes dos (y la administración, en el Historial).</p>
        )}
        {rows.map((row) => {
          if ('day' in row) return <div key={`day-${row.day}`} className="internal-day-sep"><span>{dayLabel(row.day)}</span></div>;
          const m = row.message;
          if (m.kind === 'event') {
            const t = m.transfer;
            return (
              <div key={m.id} className="internal-event">
                <span><Ui name="transfer" size={13} /> {m.content} · {formatTime(m.createdAt)}</span>
                {t && t.status === 'pending' && t.from.id === me?.id && (
                  <button type="button" className="link-btn" onClick={() => { void cancelTransfer(t); }}>Cancelar transferencia</button>
                )}
              </div>
            );
          }
          if (m.kind === 'transfer' && m.transfer) {
            const t = m.transfer;
            return (
              <div key={m.id} className="internal-transfer-card">
                <div className="internal-transfer-head"><Ui name="transfer" size={16} /> Conversación transferida</div>
                <p><strong>{t.from.name}</strong> le pasó a <strong>{t.acceptedBy?.name || t.to?.name || 'esta conversación'}</strong> la conversación con <strong>{t.requester.name}</strong>{t.department ? ` (área ${t.department.name})` : ''}.</p>
                {t.note && <p className="internal-transfer-note">“{t.note}”</p>}
                <div className="internal-transfer-foot">
                  <span>{formatTime(m.createdAt)}</span>
                  <button type="button" className="btn secondary small" onClick={() => setHistoryOf(t)}><Ui name="clock" size={14} /> Ver lo que hablaron antes</button>
                </div>
              </div>
            );
          }
          const outbound = m.senderUserId === me?.id;
          const direction = outbound ? 'outbound' : 'inbound';
          const mine = m.reactions.find((r) => r.userId === me?.id)?.emoji || null;
          const groups = new Map<string, { count: number; mine: boolean; names: string[] }>();
          for (const r of m.reactions) {
            const g = groups.get(r.emoji) || { count: 0, mine: false, names: [] };
            g.count += 1;
            g.mine = g.mine || r.userId === me?.id;
            g.names.push(nameOf(r.userId));
            groups.set(r.emoji, g);
          }
          return (
            <div key={m.id} className={`chat-bubble-container ${direction}${m.reactions.length ? ' has-reactions' : ''}`}>
              <div className="crm-msg-actions">
                <div className="crm-wa-reaction-bar" onClick={(e) => e.stopPropagation()}>
                  {QUICK_REACTIONS.map((e) => (
                    <button key={e} type="button" className="crm-wa-reaction-btn" title={`Reaccionar con ${e}`} onClick={() => { void react(m, mine === e ? null : e); }}
                      style={mine === e ? { background: 'var(--primary-soft)', transform: 'scale(1.18)' } : undefined}>{e}</button>
                  ))}
                  <button type="button" className="crm-wa-reaction-btn more-btn" title="Más emojis..." onClick={() => setPickerFor(m.id)}><Ui name="plus" size={16} /></button>
                </div>
              </div>
              {pickerFor === m.id && (
                <div className="internal-reaction-picker">
                  <EmojiPicker onPick={(emoji: string) => { void react(m, emoji); }} onClose={() => setPickerFor(null)} />
                </div>
              )}
              <div className={`chat-bubble ${direction}`}>
                <AttachmentView message={m} outbound={outbound} onOpenImage={onOpenImage} />
                {m.content && <RichText text={m.content} />}
              </div>
              {groups.size > 0 && (
                <div className="crm-reaction-row" role="group" aria-label="Reacciones">
                  {[...groups.entries()].map(([emoji, g]) => (
                    <button key={emoji} type="button" className={`crm-reaction-chip${g.mine ? ' mine' : ''}`} title={g.mine ? 'Tu reacción (clic para quitar)' : g.names.join(', ')}
                      aria-label={`${emoji} ${g.names.join(', ')}`} disabled={!g.mine} onClick={() => { if (g.mine) void react(m, null); }}>
                      <span className="crm-reaction-emoji">{emoji}</span>
                      {g.count > 1 && <span className="crm-reaction-count">{g.count}</span>}
                    </button>
                  ))}
                </div>
              )}
              <div className="chat-bubble-meta" style={outbound ? { alignSelf: 'flex-end' } : {}}>
                {outbound ? 'Tú' : firstName} · {formatTime(m.createdAt)}
                {outbound && <Ticks status={tickStatus(m, receipt)} />}
              </div>
            </div>
          );
        })}
        {uploading && <p className="internal-uploading"><span className="audio-transcript-dots"><i /><i /><i /></span> Enviando archivo…</p>}
      </div>

      {dragging && <div className="internal-drop-hint"><Ui name="paperclip" size={22} /> Soltá el archivo para mandárselo a {firstName}</div>}

      {colleague.user.active ? (
        <form className="crm-chat-composer" onSubmit={(event) => { void send(event); }}>
          {recording ? (
            <>
              <button type="button" className="composer-action-btn" onClick={cancelRecording} title="Descartar grabación" aria-label="Descartar grabación"><Ui name="trash" /></button>
              <div className="internal-recording"><span className="internal-rec-dot" /> Grabando nota de voz… {String(Math.floor(recordingSeconds / 60)).padStart(2, '0')}:{String(recordingSeconds % 60).padStart(2, '0')}</div>
              <button type="button" className="btn-send-message" onClick={() => { void toggleRecording(); }} title="Enviar nota de voz" aria-label="Enviar nota de voz"><Ui name="send" /></button>
            </>
          ) : (
            <>
              <div style={{ position: 'relative' }}>
                <button type="button" className="composer-action-btn" onClick={() => setShowEmoji((v) => !v)} title="Emojis" aria-label="Emojis"><Ui name="smile" /></button>
                {showEmoji && (
                  <EmojiPicker keepOpen onPick={(emoji: string) => { setContent((value) => value + emoji); inputRef.current?.focus(); }} onClose={() => setShowEmoji(false)} />
                )}
              </div>
              <input ref={fileInputRef} type="file" multiple accept={FILE_ACCEPT} style={{ display: 'none' }} onChange={onFileChosen} />
              <button type="button" className="composer-action-btn" onClick={() => fileInputRef.current?.click()} disabled={uploading} title="Adjuntar foto, video, audio o documento" aria-label="Adjuntar archivo">
                <Ui name="paperclip" />
              </button>
              <textarea
                ref={inputRef}
                className="crm-chat-textarea"
                rows={1}
                placeholder={`Mensaje para ${firstName}…`}
                value={content}
                maxLength={4000}
                onChange={(e) => setContent(e.target.value)}
                onKeyDown={onKeyDown}
                onPaste={onPaste}
              />
              {content.trim() ? (
                <button className="btn-send-message" aria-label="Enviar mensaje" type="submit" disabled={sending}><Ui name="send" /></button>
              ) : (
                <button type="button" className="btn-send-message" onClick={() => { void toggleRecording(); }} disabled={uploading} title="Grabar nota de voz" aria-label="Grabar nota de voz"><Ui name="mic" /></button>
              )}
            </>
          )}
        </form>
      ) : (
        <div className="crm-chat-composer" style={{ justifyContent: 'center', color: 'var(--text-dim)', fontSize: 13 }}>
          {colleague.user.name} está desactivado: podés leer el historial pero no enviarle mensajes.
        </div>
      )}

      {showTransfer && (
        <InternalTransferModal
          requester={colleague}
          colleagues={colleagues}
          departments={departments}
          presenceOf={presenceOf}
          onClose={() => setShowTransfer(false)}
          onDone={() => { setShowTransfer(false); notify(`Transferencia enviada. ${firstName} sigue viendo este chat hasta que la acepten.`, { tone: 'success' }); }}
        />
      )}
      {historyOf && <TransferHistoryModal transfer={historyOf} onClose={() => setHistoryOf(null)} onOpenImage={onOpenImage} />}
    </div>
  );
}

/** Elegir a quién (o a qué área) pasarle la conversación con `requester`, con una nota opcional. */
function InternalTransferModal({
  requester,
  colleagues,
  departments,
  presenceOf,
  onClose,
  onDone
}: {
  requester: InternalColleague;
  colleagues: InternalColleague[];
  departments: InternalDepartment[];
  presenceOf: (userId: string) => AgentPresenceStatus;
  onClose: () => void;
  onDone: () => void;
}) {
  const { notify } = useAlerts();
  const [mode, setMode] = useState<'person' | 'department'>('person');
  const [target, setTarget] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const people = colleagues
    .filter((c) => c.user.active && c.user.id !== requester.user.id)
    .map((c) => ({ ...c, status: presenceOf(c.user.id) }))
    .sort((a, b) => Number(b.status !== 'offline') - Number(a.status !== 'offline') || a.user.name.localeCompare(b.user.name));

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!target) return;
    setSending(true);
    try {
      await apiPost(`/api/org/internal-chat/${requester.user.id}/transfer`, { ...(mode === 'person' ? { toUserId: target } : { departmentId: target }), ...(note.trim() ? { note: note.trim() } : {}) });
      onDone();
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo transferir', { tone: 'error' });
    } finally {
      setSending(false);
    }
  }

  return (
    <Modal title={`Transferir la conversación con ${requester.user.name}`} onClose={onClose}>
      <form onSubmit={submit}>
        <p style={{ marginTop: 0, color: 'var(--text-dim)', fontSize: 13 }}>
          Quien la acepte sigue la conversación con {requester.user.name.split(' ')[0]} y ve todo lo que hablaron antes.
        </p>
        <div className="internal-segmented">
          <button type="button" className={mode === 'person' ? 'active' : ''} onClick={() => { setMode('person'); setTarget(null); }}><Ui name="user" size={14} /> A una persona</button>
          <button type="button" className={mode === 'department' ? 'active' : ''} onClick={() => { setMode('department'); setTarget(null); }} disabled={!departments.length}><Ui name="users" size={14} /> A un área</button>
        </div>
        <div className="internal-target-list">
          {mode === 'person' ? (
            people.length ? people.map((c) => (
              <label key={c.user.id} className={`internal-target ${target === c.user.id ? 'selected' : ''}`}>
                <input type="radio" name="target" checked={target === c.user.id} onChange={() => setTarget(c.user.id)} />
                <ColleagueAvatar name={c.user.name} status={c.status} avatarUrl={c.user.avatarUrl} size={34} />
                <span className="grow"><strong>{c.user.name}</strong><small style={{ color: PRESENCE_COLOR[c.status] }}>● {PRESENCE_LABEL[c.status]}{c.user.departments?.length ? ` · ${c.user.departments.join(', ')}` : ''}</small></span>
              </label>
            )) : <p className="internal-muted">No hay otras personas activas en el equipo.</p>
          ) : (
            departments.map((d) => (
              <label key={d.id} className={`internal-target ${target === d.id ? 'selected' : ''}`}>
                <input type="radio" name="target" checked={target === d.id} onChange={() => setTarget(d.id)} />
                <span className="internal-target-icon"><Ui name="users" size={16} /></span>
                <span className="grow"><strong>{d.name}</strong><small>La toma la primera persona del área que la acepte</small></span>
              </label>
            ))
          )}
        </div>
        <div className="field">
          <label htmlFor="internal-transfer-note">Nota (opcional)</label>
          <textarea id="internal-transfer-note" className="input" rows={2} maxLength={500} placeholder="Ej: Ella maneja los precios por mayor" value={note} onChange={(e) => setNote(e.target.value)} />
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
          <button type="submit" className="btn" disabled={!target || sending}><Ui name="transfer" size={15} /> {sending ? 'Transfiriendo…' : 'Transferir'}</button>
        </div>
      </form>
    </Modal>
  );
}

/** Lo que se habló antes de una transferencia (solo lectura). */
export function TransferHistoryModal({ transfer, onClose, onOpenImage }: { transfer: InternalTransfer; onClose: () => void; onOpenImage: (url: string, fileName: string) => void }) {
  const [messages, setMessages] = useState<InternalMessage[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    apiGet<{ messages: InternalMessage[] }>(`/api/org/internal-chat/transfers/${transfer.id}/history`)
      .then((d) => setMessages(d.messages))
      .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudo cargar la conversación'));
  }, [transfer.id]);
  const names = new Map([[transfer.from.id, transfer.from.name], [transfer.requester.id, transfer.requester.name]]);
  return (
    <Modal title={`Conversación entre ${transfer.requester.name} y ${transfer.from.name}`} onClose={onClose} className="internal-history-modal">
      {transfer.note && <p className="internal-transfer-note" style={{ marginTop: 0 }}>Nota de {transfer.from.name}: “{transfer.note}”</p>}
      {error && <div className="alert error">{error}</div>}
      {!messages && !error && <p className="internal-muted">Cargando…</p>}
      {messages && <ReadOnlyThread messages={messages} names={names} highlightId={transfer.requester.id} onOpenImage={onOpenImage} />}
    </Modal>
  );
}

/** Conversación de solo lectura (historial transferido e Historial de chats internos). */
export function ReadOnlyThread({ messages, names, highlightId, onOpenImage }: { messages: InternalMessage[]; names: Map<string, string>; highlightId: string; onOpenImage: (url: string, fileName: string) => void }) {
  if (!messages.length) return <p className="internal-muted">Sin mensajes.</p>;
  return (
    <div className="internal-readonly">
      {messages.map((m) => {
        if (m.kind === 'event') return <div key={m.id} className="internal-event"><span><Ui name="transfer" size={13} /> {m.content} · {new Date(m.createdAt).toLocaleString('es-PY')}</span></div>;
        if (m.kind === 'transfer' && m.transfer) {
          return <div key={m.id} className="internal-event"><span><Ui name="transfer" size={13} /> {m.transfer.from.name} transfirió acá la conversación con {m.transfer.requester.name}{m.transfer.note ? ` — “${m.transfer.note}”` : ''}</span></div>;
        }
        const direction = m.senderUserId === highlightId ? 'inbound' : 'outbound';
        return (
          <div key={m.id} className={`chat-bubble-container ${direction}`}>
            <div className={`chat-bubble ${direction}`}>
              <AttachmentView message={m} outbound={direction === 'outbound'} onOpenImage={onOpenImage} />
              {m.content && <RichText text={m.content} />}
            </div>
            {m.reactions.length > 0 && <div className="crm-reaction-row">{m.reactions.map((r) => <span key={r.userId} className="crm-reaction-chip" title={names.get(r.userId) || ''}><span className="crm-reaction-emoji">{r.emoji}</span></span>)}</div>}
            <div className="chat-bubble-meta" style={direction === 'outbound' ? { alignSelf: 'flex-end' } : {}}>
              {names.get(m.senderUserId) || 'Equipo'} · {new Date(m.createdAt).toLocaleString('es-PY')}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Transferencias que me esperan (a mí o a un área mía): aceptar, rechazar o mirar antes la conversación. */
export function PendingTransfers({ transfers, onAccepted, onOpenImage }: { transfers: InternalTransfer[]; onAccepted: (peerId: string) => void; onOpenImage: (url: string, fileName: string) => void }) {
  const { notify } = useAlerts();
  const [busy, setBusy] = useState<string | null>(null);
  const [viewing, setViewing] = useState<InternalTransfer | null>(null);
  if (!transfers.length) return null;

  async function respond(t: InternalTransfer, action: 'accept' | 'reject') {
    setBusy(t.id);
    try {
      const res = await apiPost<{ peerId?: string }>(`/api/org/internal-chat/transfers/${t.id}/${action}`, {});
      if (action === 'accept' && res.peerId) { notify(`Ahora seguís vos la conversación con ${t.requester.name}`, { tone: 'success' }); onAccepted(res.peerId); }
      if (action === 'reject') notify('Transferencia rechazada', { tone: 'info' });
    } catch (err) {
      notify(err instanceof ApiError ? err.message : 'No se pudo responder la transferencia', { tone: 'error' });
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="internal-pending">
      <div className="internal-pending-title"><Ui name="transfer" size={14} /> Transferencias para vos ({transfers.length})</div>
      {transfers.map((t) => (
        <div key={t.id} className="internal-pending-item">
          <p><strong>{t.from.name}</strong> te pasa su conversación con <strong>{t.requester.name}</strong>{t.department && !t.to ? <> (área {t.department.name})</> : null}</p>
          {t.note && <p className="internal-transfer-note">“{t.note}”</p>}
          <div className="internal-pending-actions">
            <button type="button" className="btn small" disabled={busy === t.id} onClick={() => { void respond(t, 'accept'); }}>{t.to ? 'Aceptar' : 'Tomar'}</button>
            {t.to && <button type="button" className="btn secondary small" disabled={busy === t.id} onClick={() => { void respond(t, 'reject'); }}>Rechazar</button>}
            <button type="button" className="btn ghost small" onClick={() => setViewing(t)}>Ver conversación</button>
          </div>
        </div>
      ))}
      {viewing && <TransferHistoryModal transfer={viewing} onClose={() => setViewing(null)} onOpenImage={onOpenImage} />}
    </div>
  );
}

type MediaItem = InternalAttachment & { messageId: string; senderUserId: string; voice: boolean; createdAt: string };

/** Columna derecha: datos del compañero y todo lo que se pasaron (fotos, videos, audios y documentos). */
export function InternalInfoPanel({
  colleague,
  status,
  onClose,
  onOpenImage
}: {
  colleague: InternalColleague;
  status: AgentPresenceStatus;
  onClose: () => void;
  onOpenImage: (url: string, fileName: string) => void;
}) {
  const otherId = colleague.user.id;
  const [items, setItems] = useState<MediaItem[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    apiGet<{ items: MediaItem[] }>(`/api/org/internal-chat/${otherId}/media`)
      .then((d) => setItems(d.items))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [otherId]);

  useEffect(() => {
    setLoading(true);
    load();
    const socket = getSocket();
    const onMessage = ({ message, sender, recipientId }: InternalEvent) => {
      if (message.attachment && (sender.id === otherId || recipientId === otherId)) load();
    };
    socket.on('internal:message', onMessage);
    return () => { socket.off('internal:message', onMessage); };
  }, [otherId, load]);

  const visual = items.filter((i) => i.mimeType.startsWith('image/') || i.mimeType.startsWith('video/'));
  const others = items.filter((i) => !i.mimeType.startsWith('image/') && !i.mimeType.startsWith('video/'));

  return (
    <div className="crm-info-column">
      <div className="crm-info-header">
        <h3 style={{ margin: 0, fontSize: 15, fontWeight: 800, color: 'var(--text-main)' }}>Información del compañero</h3>
        <div className="crm-info-header-actions">
          <button type="button" className="crm-info-close-btn" onClick={onClose} title="Cerrar" aria-label="Cerrar información"><Ui name="x" size={16} /></button>
        </div>
      </div>

      <div className="crm-info-profile-card">
        <div style={{ display: 'flex', justifyContent: 'center', width: '100%' }}><ColleagueAvatar name={colleague.user.name} status={status} size={72} avatarUrl={colleague.user.avatarUrl} /></div>
        <div className="crm-info-name">{colleague.user.name}</div>
        <div style={{ fontSize: 12.5, color: 'var(--text-dim)', textAlign: 'center' }}>
          {ROLE_LABEL[colleague.user.role] || colleague.user.role} · <span style={{ color: PRESENCE_COLOR[status], fontWeight: 700 }}>{PRESENCE_LABEL[status]}</span>
        </div>
        {!!colleague.user.departments?.length && (
          <div className="internal-chips">{colleague.user.departments.map((d) => <span key={d} className="internal-chip">{d}</span>)}</div>
        )}
      </div>

      <section className="internal-media-section">
        <h4>Fotos y videos <small>{visual.length || ''}</small></h4>
        {loading ? <p className="internal-muted">Cargando…</p> : visual.length === 0 ? <p className="internal-muted">Todavía no se pasaron fotos ni videos.</p> : (
          <div className="internal-media-grid">
            {visual.map((item) => {
              const url = internalAttachmentUrl(item.id);
              return item.mimeType.startsWith('image/')
                ? <button type="button" key={item.id} className="internal-media-thumb" onClick={() => onOpenImage(url, item.fileName)} title={item.fileName}><img src={url} alt={item.fileName} loading="lazy" /></button>
                : <a key={item.id} className="internal-media-thumb video" href={url} target="_blank" rel="noreferrer" title={item.fileName}><Ui name="play" size={20} /></a>;
            })}
          </div>
        )}
      </section>

      <section className="internal-media-section">
        <h4>Documentos y audios <small>{others.length || ''}</small></h4>
        {loading ? null : others.length === 0 ? <p className="internal-muted">Todavía no se pasaron documentos ni audios.</p> : (
          <div className="internal-file-list">
            {others.map((item) => (
              <a key={item.id} href={internalAttachmentUrl(item.id)} target="_blank" rel="noreferrer" className="internal-file-row">
                {item.mimeType.startsWith('audio/') ? <span className="internal-file-icon"><Ui name="mic" size={16} /></span> : <DocumentIcon mimeType={item.mimeType} fileName={item.fileName} size={30} />}
                <span className="internal-file-name">{item.voice ? 'Nota de voz' : item.fileName}<small>{formatFileSize(item.size)} · {new Date(item.createdAt).toLocaleDateString('es-PY')}</small></span>
              </a>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
