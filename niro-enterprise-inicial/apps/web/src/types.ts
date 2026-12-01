export type UserRole = 'SUPERADMIN' | 'OWNER' | 'ADMIN' | 'SUPERVISOR' | 'AGENT';

export const ORG_ROLES: UserRole[] = ['OWNER', 'ADMIN', 'SUPERVISOR', 'AGENT'];

export interface CurrentUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  organizationId: string | null;
  mustChangePassword: boolean;
  /** Foto de perfil (propia, o la de WhatsApp si es el propietario). null → iniciales. */
  avatarUrl?: string | null;
  /** Titular de una solicitud de socio aprobada: estrella «Socio verificado» junto al avatar. */
  partnerVerified?: boolean;
  permissions?: Record<string, boolean>;
  /** services: módulos habilitados por el superadmin (WhatsApp, Facebook/Instagram o ambos). */
  organization: { id: string; name: string; slug: string; services?: { whatsapp: boolean; facebook: boolean; affiliate?: boolean } } | null;
  /** Sesión de soporte: superadmin que entró como este usuario desde el panel. */
  impersonatedBy?: { id: string; name: string; email: string } | null;
}

export interface OrgUser {
  id: string;
  name: string;
  email: string;
  phone?: string | null;
  role: UserRole;
  active: boolean;
  mustChangePassword: boolean;
  avatarUrl?: string | null;
  /** Tiene foto subida (no solo la de WhatsApp de la empresa). */
  hasOwnAvatar?: boolean;
  /** Titular de una solicitud de socio aprobada: estrella «Socio verificado» junto al avatar. */
  partnerVerified?: boolean;
  autoChat?: boolean;
  /** Multicanal: líneas de WhatsApp que atiende el agente (vacío = todas). */
  lineIds?: string[];
  createdAt: string;
  permissions?: Record<string, boolean>;
  departments?: { id: string; name: string }[];
  whatsapp?: {
    name: string | null;
    phone: string | null;
    avatarUrl: string | null;
  } | null;
}

export interface Department {
  id: string;
  name: string;
  description: string | null;
  members: { id: string; name: string; email: string }[];
}

export interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  active: boolean;
  planTier: string;
  maxUsers: number;
  createdAt: string;
  userCount?: number;
  settings: { welcomeMessage: string; aiEnabled: boolean } | null;
}

export interface MenuOption {
  key: string;
  label: string;
  departmentId: string;
}

export type BotNodeType = 'start' | 'message' | 'menu' | 'keyword' | 'condition' | 'ai' | 'crm' | 'agent' | 'end';

export interface BotFlowNode {
  id: string;
  type: BotNodeType;
  title: string;
  description: string;
  position: { x: number; y: number };
  data: Record<string, unknown>;
}

export interface BotFlowEdge {
  id: string;
  from: string;
  to: string;
  label: string;
}

export interface BotFlow {
  version: number;
  name: string;
  enabled: boolean;
  published: boolean;
  // Números (WhatsappLine.id) donde el bot está ENCENDIDO (independiente por número). Vacío = apagado en todos.
  enabledLineIds?: string[];
  // Legacy: se conserva para migrar flujos viejos.
  lineIds?: string[];
  // Uso de cada número: 'personal' (agenda/gestión por el chat propio) o 'business' (flujo con clientes).
  lineModes?: Record<string, 'personal' | 'business'>;
  // Números de uso personal con el asistente (agenda/gestión) apagado.
  assistantOffLineIds?: string[];
  nodes: BotFlowNode[];
  edges: BotFlowEdge[];
}

export interface OrgSettings {
  welcomeMessage: string;
  systemPrompt: string;
  aiEnabled: boolean;
  autoTranscribeAudio?: boolean;
  /** Interruptor general de los avisos por cambio de etapa del CRM. Apagado por defecto. */
  crmNotificationsEnabled?: boolean;
  /** Recibir aplicaciones Android (.apk) por WhatsApp. Apagado por defecto. */
  allowInboundApps?: boolean;
  /** Tope en MB para comprimidos y aplicaciones recibidos por WhatsApp. */
  inboundFileMaxMb?: number;
  niroAiConfigured?: boolean;
  menuOptions: MenuOption[];
  botFlow?: BotFlow | null;
  businessHours?: BusinessHours;
}

export interface BusinessHoursRange { from: string; to: string }
/** Horario de atención. days: 0 = domingo … 6 = sábado. */
export interface BusinessHours { enabled: boolean; timezone: string; days: Record<string, BusinessHoursRange[]>; message: string; pauseBot: boolean }

export interface OwnOrganization {
  id: string;
  name: string;
  slug: string;
  planTier: string;
  maxUsers: number;
  userCount: number;
  settings: OrgSettings | null;
}

export type ConversationStatus = 'OPEN' | 'PENDING' | 'RESOLVED' | 'CLOSED';
export type ConversationPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
export type MessageDirection = 'INBOUND' | 'OUTBOUND' | 'NOTE';

export const CONVERSATION_STATUSES: ConversationStatus[] = ['OPEN', 'PENDING', 'RESOLVED', 'CLOSED'];
export const CONVERSATION_PRIORITIES: ConversationPriority[] = ['LOW', 'NORMAL', 'HIGH', 'URGENT'];

export interface Contact {
  id: string;
  name: string | null;
  phone: string | null;
  email: string | null;
  externalId?: string | null;
  avatarUrl?: string | null;
  tags: string[];
  /** Etiquetas de sus conversaciones que NO son etapas (Bot, Derivado…). */
  crmTags?: string[];
  /** Etapas del CRM en las que está hoy (ver components/crm/segments.ts). */
  crmSegments?: string[];
  callConsentStatus?: string | null;
  callConsentAt?: string | null;
  callOptedOutAt?: string | null;
  createdAt?: string;
}

export interface Conversation {
  id: string;
  subject: string | null;
  status: ConversationStatus;
  priority: ConversationPriority;
  channel: string;
  /** Línea de WhatsApp del chat (multicanal). null = línea por defecto de la organización. */
  lineId?: string | null;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  contact: Contact;
  department: { id: string; name: string } | null;
  assignedTo: { id: string; name: string; email: string } | null;
  unreadCount?: number;
  lastMessage?: { content: string; direction: string; contentType: string; at: string } | null;
  /** Archivada del tablero del CRM con «Limpiar tablero» (sigue en la bandeja). */
  crmArchivedAt?: string | null;
}

export interface MessageAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  size: number;
}

export interface MessageReaction {
  emoji: string;
  from: 'agent' | 'customer';
  at: string;
}

export interface Message {
  id: string;
  conversationId: string;
  direction: MessageDirection;
  content: string;
  contentType: string;
  deliveryStatus: string;
  senderKind?: string | null;
  viaCampaign?: boolean;
  viaApi?: boolean;
  waMessageId: string | null;
  quotedMessageId: string | null;
  quotedPreview: string | null;
  quotedSender: string | null;
  reactions: MessageReaction[];
  createdAt: string;
  sender: { id: string; name: string } | null;
  attachment: MessageAttachment | null;
  transcription: string | null;
  /** Nota interna que solo ve la administración (no los agentes). */
  staffOnly?: boolean;
  /** Vino del historial del teléfono al vincular (sus adjuntos no se descargan). */
  imported?: boolean;
}

export type OrderStatus = 'RECEIVED' | 'CONFIRMED' | 'PREPARING' | 'DISPATCHED' | 'DELIVERED' | 'CANCELLED';

export const ORDER_STATUSES: OrderStatus[] = ['RECEIVED', 'CONFIRMED', 'PREPARING', 'DISPATCHED', 'DELIVERED', 'CANCELLED'];

export interface OrderItem {
  id?: string;
  name: string;
  quantity: number;
  unitPrice: number | null;
}

export interface Order {
  id: string;
  status: OrderStatus;
  notes: string | null;
  conversationId: string | null;
  createdAt: string;
  updatedAt: string;
  contact: Contact;
  assignedTo: { id: string; name: string; email: string } | null;
  items: OrderItem[];
  total: number;
}

export type AgentPresenceStatus = 'available' | 'busy' | 'pending' | 'break' | 'rest' | 'away' | 'offline';

export interface AgentPresence {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  status: AgentPresenceStatus;
  online: boolean;
  lastSeen?: string;
  avatarUrl?: string | null;
}

export interface DashboardStats {
  kpis: {
    messages: {
      total: number;
      today: number;
      inbound: number;
      outbound: number;
      notes: number;
      bot: number;
      responseRate: number | null;
      avgFirstResponseMinutes: number | null;
    };
    conversations: {
      total: number;
      open: number;
      pending: number;
      resolved: number;
      closed: number;
      unassigned: number;
      activeClients: number;
      pendingClients: number;
      followingClients: number;
      resolvedClients: number;
    };
    orders: {
      total: number;
      received: number;
      confirmed: number;
      preparing: number;
      dispatched: number;
      delivered: number;
      cancelled: number;
      pending: number;
      revenueTotal: number;
      revenueToday: number;
    };
    bot: {
      active: boolean;
      welcomeMessage: string;
      systemPrompt: string;
      menuCount: number;
    };
    agents: {
      total: number;
      onlineCount: number;
      availableCount: number;
      busyCount: number;
      awayCount: number;
      offlineCount: number;
      list: {
        id: string;
        name: string;
        email: string;
        role: UserRole;
        online: boolean;
        status: AgentPresenceStatus;
      }[];
    };
  };
  recentUnassigned: {
    id: string;
    subject: string | null;
    channel: string;
    status: ConversationStatus;
    priority: ConversationPriority;
    updatedAt: string;
    contact: Contact;
    department: { id: string; name: string } | null;
    lastMessage: string | null;
  }[];
  dailyActivity: {
    date: string;
    dayName: string;
    inbound: number;
    outbound: number;
    total: number;
  }[];
  departments: {
    id: string;
    name: string;
    description: string | null;
    conversationsCount: number;
    membersCount: number;
  }[];
  channels: {
    channel: string;
    count: number;
  }[];
}

export type CampaignStatus = 'DRAFT' | 'SCHEDULED' | 'SENDING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';
export type CampaignRecipientStatus = 'PENDING' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';

export interface CampaignCounts {
  total: number;
  pending: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  replies: number;
}

export type CampaignSpeedProfile = 'CONSERVATIVE' | 'BALANCED' | 'PERFORMANCE' | 'HIGH_PERFORMANCE';
export type CampaignType = 'DIRECT' | 'SCHEDULED';

export interface Campaign {
  id: string;
  name: string;
  message: string;
  attachment: MessageAttachment | null;
  tagFilter: string[];
  sendLine: string | null;
  campaignType: CampaignType;
  speedProfile: CampaignSpeedProfile;
  messagesPerHour: number;
  ratePerMinute: number;
  status: CampaignStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  createdBy: { id: string; name: string } | null;
  createdAt: string;
  updatedAt: string;
  counts: CampaignCounts | null;
}

export interface CampaignRecipientInfo {
  id: string;
  status: CampaignRecipientStatus;
  errorMessage: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  readAt: string | null;
  waMessageId: string | null;
  contact: { id: string; name: string | null; phone: string | null; avatarUrl: string | null; isGroup?: boolean };
}

export interface WhatsAppSession {
  id: string;
  label: string;
  phone: string | null;
  status: 'disconnected' | 'connecting' | 'qr' | 'connected';
  hasQr: boolean;
}

export type CallCampaignStatus = 'DRAFT' | 'SCHEDULED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED';
export type CallRecipientStatus = 'PENDING' | 'QUEUED' | 'STARTING' | 'RINGING' | 'CONNECTED' | 'PLAYING' | 'COMPLETED' | 'NO_ANSWER' | 'FAILED' | 'CANCELLED' | 'RETRY_PENDING';

export interface CallProviderInfo {
  mode: string;
  available: boolean;
  label: string;
  production: boolean;
  reason?: string;
}

export interface CallAccount {
  id: string;
  name: string;
  phoneNumber: string | null;
  status: string;
  lastError: string | null;
  qr?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface CallAudio {
  id: string;
  name: string;
  description: string | null;
  mimeType: string;
  size: number;
  durationSeconds: number | null;
  processingStatus: string;
  source?: 'UPLOAD' | 'AI' | string;
  provider?: string | null;
  voice?: string | null;
  language?: string | null;
  fileUrl: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface CallTtsInfo {
  configured: boolean;
  provider: string | null;
  label: string;
  reason: string | null;
  voices: string[];
}

export interface CallCampaignCounts {
  total: number;
  pending: number;
  queued: number;
  inProgress: number;
  connected: number;
  completed: number;
  noAnswer: number;
  failed: number;
  cancelled: number;
  retryPending: number;
  attempts: number;
  surveyPending: number;
  surveyResponses: number;
}

export interface CallCampaign {
  id: string;
  name: string;
  description: string | null;
  campaignType: string;
  status: CallCampaignStatus;
  scheduledAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
  timezone: string;
  maxConcurrent: number;
  pauseBetweenSeconds: number;
  maxAttempts: number;
  answerTimeoutSeconds: number;
  retryDelaySeconds: number;
  allowedFrom: string | null;
  allowedTo: string | null;
  surveyEnabled: boolean;
  surveyQuestion: string | null;
  surveyResponseMethod: string;
  surveyExpiresAt: string | null;
  account: CallAccount | null;
  audio: CallAudio | null;
  createdBy: { id: string; name: string } | null;
  counts: CallCampaignCounts;
  createdAt: string;
  updatedAt: string;
}

export interface CallDashboardStats {
  scheduled: number;
  queued: number;
  inProgress: number;
  connected: number;
  completed: number;
  noAnswer: number;
  failed: number;
  pendingSurvey: number;
  surveyResponses: number;
  totalCalls: number;
  totalMinutes: number;
  attendedCalls: number;
  directCalls: number;
}

export type AiAgentCategory = 'CHAT' | 'CODING' | 'RESEARCH';

export interface AiAgent {
  id: string;
  name: string;
  category: AiAgentCategory;
  description?: string | null;
  systemPrompt: string;
  knowledge: string;
  /** Largo total del prompt que se envía a Niro IA (instrucciones + información). */
  promptChars: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface AiStatus {
  configured: boolean;
  aiEnabled: boolean;
  systemPrompt: string;
  defaultPersona: string;
  limits?: { systemPrompt: number; knowledge: number };
  /** Estado real del bot de WhatsApp según el flujo (/bot). */
  bot?: { published: boolean; activeLines: number; aiNodes: number; generalAiNodes: number; agentIds: string[] };
}

export interface AiChatTurn {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface AiUsageByKind {
  kind: string;
  label: string;
  calls: number;
  /** Guaraníes informados por Niro IA; null si ninguna llamada de este tipo informó costo. */
  cost: number | null;
  callsWithoutCost: number;
  avgCost: number | null;
}

export interface AiUsageByAgent {
  agentId: string;
  name: string;
  deleted: boolean;
  calls: number;
  cost: number | null;
  avgCost: number | null;
}

export interface AiUsageSummary {
  days: number;
  currency: 'PYG';
  totalCalls: number;
  totalCost: number;
  callsWithoutCost: number;
  byKind: AiUsageByKind[];
  byAgent: AiUsageByAgent[];
  dailyLimit: number | null;
  usedLast24h: number;
}

export type EventCategory = 'MEETING' | 'MEDICATION' | 'TASK' | 'OTHER';
export type EventStatus = 'SCHEDULED' | 'DONE' | 'CANCELLED';

export interface EventReminder {
  id: string;
  fireAt: string;
  offsetMinutes: number;
  channel: 'WHATSAPP' | 'PUSH' | 'BOTH';
  status: 'PENDING' | 'SENT' | 'FAILED';
  sentAt: string | null;
}

export interface CalendarEvent {
  id: string;
  title: string;
  description: string | null;
  category: EventCategory;
  startAt: string;
  endAt: string | null;
  allDay: boolean;
  location: string | null;
  status: EventStatus;
  source: 'ASSISTANT' | 'WEB';
  createdAt: string;
  updatedAt: string;
  reminders: EventReminder[];
}

export type FinanceType = 'EXPENSE' | 'INCOME' | 'EXPENSE_PENDING' | 'INCOME_PENDING' | 'LENT' | 'BORROWED' | 'TRANSFER';
export type FinanceStatus = 'CONFIRMED' | 'PENDING' | 'SETTLED' | 'CANCELLED';

export interface FinanceMovement {
  id: string;
  type: FinanceType;
  amount: number;
  currency: string;
  description: string | null;
  counterparty: string | null;
  category: string | null;
  occurredAt: string;
  dueAt: string | null;
  installments: number | null;
  status: FinanceStatus;
  source: string;
  receiptAttachmentId: string | null;
  reference: string | null;
  bank: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface FinanceBalance {
  ingresos: number;
  gastos: number;
  saldoNeto: number;
  porCobrar: number;
  porPagar: number;
  meDeben: number;
  debo: number;
}
