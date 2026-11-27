import http from "node:http";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import "dotenv/config";
import { chromium } from "playwright";
import { AsyncLocalStorage } from "node:async_hooks";
import { PgStore } from "./db.mjs";
import { contentKey, createAiReplies } from "./ai-replies.mjs";
import { createGroupsExplorer, GROUP_STATUSES } from "./groups-explorer.mjs";
import { createInstagram } from "./instagram.mjs";
import { shouldRetry, retryDelayMs, MAX_JOB_ATTEMPTS } from "./schedule-retry.mjs";
import { alreadyOnTarget as isAlreadyOnTarget, remotePageInfo, regionFrom, proxyFor, zonedToUtc, parseSessionCookies } from "./navigation.mjs";
import { createCrm } from "./crm.mjs";

// Facebook frena al perfil por un tiempo (protección contra spam): no acepta la publicación y lo dice en el mismo cuadro.
const RATE_LIMIT_TEXT = /limitamos la frecuencia con la que puedes|proteger a la comunidad (frente al|del|contra el) spam|we limit how often you can|to protect the community from spam|te bloqueamos temporalmente|bloqueo temporal|temporarily blocked|temporarily restricted/i;
// Aviso de Facebook cuando un grupo revisa las publicaciones antes de mostrarlas.
const PENDING_REVIEW_TEXT = /pendiente de aprobaci[oó]n|pendientes de aprobaci[oó]n|un administrador (debe )?(la )?(revis|aprob)|los administradores (la )?(revis|aprob)|se envi[oó] a (los )?administradores|enviada para (su )?aprobaci[oó]n|administradores del grupo para su aprobaci[oó]n|your post is pending|pending (admin )?approval|submitted (it )?for (admin )?(review|approval)|sent to (the )?(group )?admins|admins? (will )?review/i;
// Facebook frena la publicación hasta que la persona confirme su identidad en el teléfono ("Detectamos actividad
// inusual"). Business Suite lo muestra DESPUÉS del clic, ya fuera del editor: sin esto se daba por publicada.
const IDENTITY_CHECK_TEXT = /detectamos (una )?actividad inusual|confirma tu identidad para poder publicar|confirm your identity to (be able to )?post|we detected unusual activity/i;
const IDENTITY_CHECK_ERROR = "Facebook pidió confirmar tu identidad antes de publicar (\"Detectamos actividad inusual\"). Abrí la app de Facebook en tu teléfono, seguí las instrucciones y después reintentá: la publicación NO salió.";

// Texto comparable entre lo que se publicó y lo que muestra Facebook: sin tildes, emojis, signos ni saltos de línea.
function normalizeForMatch(value) {
  return String(value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
}

// Estados de un trabajo de la cola que ya terminaron (no se vuelven a publicar solos).
const JOB_DONE = ["published", "unconfirmed", "pending_review", "cancelled"];

const ROOT = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(ROOT, "public");
// NIRO_DATA_DIR: una carpeta por cliente cuando corre bajo supervisor.mjs (un panel por organización).
const DATA_DIR = resolve(process.env.NIRO_DATA_DIR || join(ROOT, "data"));
const MEDIA_DIR = join(DATA_DIR, "uploads");
const IMAGE_DIR = join(DATA_DIR, "images");
const STORE_PATH = resolve(process.env.NIRO_DATABASE || join(DATA_DIR, "niro.json"));
const PROFILE_PATH = resolve(process.env.NIRO_BROWSER_PROFILE || join(DATA_DIR, "browser-profile"));
const PORT = Number(process.env.NIRO_PORT || 8787);
const HOST = process.env.NIRO_HOST || "127.0.0.1";
// Permite que el panel viva bajo una ruta del sitio principal (ej. niro.com.py/facebook) en vez de
// un subdominio propio: el proxy no reescribe nada, esta única línea le quita el prefijo antes de
// que el resto del router (~150 comparaciones de url.pathname) lo vea, así ese código no cambia.
const BASE_PATH = String(process.env.NIRO_BASE_PATH || "").replace(/\/+$/, "");
// En un servidor (Docker) no hay pantalla: Chrome siempre corre en segundo plano y la persona lo
// maneja desde el panel con la "ventana remota" (/api/browser/screen + /api/browser/input).
const REMOTE_VIEW = /^(1|true)$/i.test(process.env.NIRO_REMOTE_VIEW || "");
const POLL_SECONDS = Math.max(15, Number(process.env.NIRO_POLL_SECONDS || 60));
const SCHEDULE_SECONDS = Math.max(5, Number(process.env.NIRO_SCHEDULE_SECONDS || 15));
const SCHEDULER_AUTOSTART = /^(1|true|yes)$/i.test(process.env.NIRO_SCHEDULER_AUTOSTART || "false");
const DRAFT_WEBHOOK = process.env.NIRO_DRAFT_WEBHOOK || "";
const HEADLESS_DEFAULT = !/^(0|false|no)$/i.test(process.env.NIRO_HEADLESS || "true");
const DATABASE_URL = process.env.NIRO_DATABASE_URL || process.env.DATABASE_URL || "";
const MAX_POST_SCROLLS = Math.max(1, Math.min(60, Number(process.env.NIRO_POST_SCROLLS || 12)));
const MAX_MEDIA_BYTES = 100 * 1024 * 1024;
const MAX_CHATS = Math.max(1, Math.min(1_000, Number(process.env.NIRO_MAX_CHATS || 500)));
const MAX_CHAT_HISTORY_PAGES = Math.max(1, Math.min(100, Number(process.env.NIRO_CHAT_HISTORY_PAGES || 30)));
const MAX_CHAT_MESSAGES = Math.max(100, Math.min(100_000, Number(process.env.NIRO_MAX_CHAT_MESSAGES || 5_000)));
const SYSTEM_BROWSER_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
];
const BROWSER_EXECUTABLE = process.env.NIRO_BROWSER_EXECUTABLE || SYSTEM_BROWSER_CANDIDATES.find((path) => existsSync(path));
const PRESENCE_LABEL = /^(activ[oa]|active|en l[ií]nea|online)(\s+(ahora|now|hace\s+.+|\d+\s*\S+(\s+ago)?))?$/i;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

let store = {
  events: [],
  drafts: [],
  groups: [],
  pages: [],
  schedules: [],
  media: [],
  chats: [],
  messages: [],
  publications: [],
  posts: [],
  aiInteractions: [],
  aiPrompts: [],
  leads: [],
  aiAudit: [],
  socialAccounts: [],
  groupSegments: [],
  discoveredGroups: [],
  groupJoinTasks: [],
  ...Object.fromEntries(CRM_COLLECTIONS().map((name) => [name, []])),
  profile: null,
  meta: { lastScanAt: null, lastInventoryAt: null, lastChatSyncAt: null, lastPostSyncAt: null },
};
let pgStore = null;
let scanInProgress = false;
let monitorTimer = null;
let schedulerTimer = null;
let scheduleRunInProgress = false;
let actionInProgress = false;
const mediaStore = new Map();
const monitorState = { enabled: false, lastError: null };
const schedulerState = { enabled: false, lastError: null, lastRunAt: null };

function now() {
  return new Date().toISOString();
}

// Colecciones del CRM (tableros, columnas, contactos, tarjetas, actividades…).
function CRM_COLLECTIONS() {
  return ["crmBoards", "crmStages", "crmContacts", "crmIdentities", "crmOpportunities", "crmActivities", "crmTasks", "crmStageHistory", "campaignSources", "crmCampaigns", "campaignRecipients"];
}

function normalizeStore(parsed = {}) {
  return {
    events: Array.isArray(parsed.events) ? parsed.events : [],
    drafts: Array.isArray(parsed.drafts) ? parsed.drafts : [],
    groups: Array.isArray(parsed.groups) ? parsed.groups : [],
    pages: Array.isArray(parsed.pages) ? parsed.pages : [],
    schedules: Array.isArray(parsed.schedules) ? parsed.schedules : [],
    media: Array.isArray(parsed.media) ? parsed.media : [],
    chats: Array.isArray(parsed.chats) ? parsed.chats : [],
    messages: Array.isArray(parsed.messages) ? parsed.messages : [],
    publications: Array.isArray(parsed.publications) ? parsed.publications : [],
    posts: Array.isArray(parsed.posts) ? parsed.posts : [],
    aiInteractions: Array.isArray(parsed.aiInteractions) ? parsed.aiInteractions : [],
    aiPrompts: Array.isArray(parsed.aiPrompts) ? parsed.aiPrompts : [],
    leads: Array.isArray(parsed.leads) ? parsed.leads : [],
    aiAudit: Array.isArray(parsed.aiAudit) ? parsed.aiAudit : [],
    socialAccounts: Array.isArray(parsed.socialAccounts) ? parsed.socialAccounts : [],
    groupSegments: Array.isArray(parsed.groupSegments) ? parsed.groupSegments : [],
    discoveredGroups: Array.isArray(parsed.discoveredGroups) ? parsed.discoveredGroups : [],
    groupJoinTasks: Array.isArray(parsed.groupJoinTasks) ? parsed.groupJoinTasks : [],
    ...Object.fromEntries(CRM_COLLECTIONS().map((name) => [name, Array.isArray(parsed[name]) ? parsed[name] : []])),
    profile: parsed.profile && typeof parsed.profile === "object" ? parsed.profile : null,
    meta: { lastScanAt: null, lastInventoryAt: null, lastChatSyncAt: null, lastPostSyncAt: null, ...(parsed.meta || {}) },
  };
}

async function readJsonStore() {
  if (!existsSync(STORE_PATH)) return null;
  try {
    return JSON.parse(await readFile(STORE_PATH, "utf8"));
  } catch (error) {
    console.warn(`No se pudo leer ${STORE_PATH}; se inicia una bandeja nueva.`, error.message);
    return null;
  }
}

async function loadStore() {
  await mkdir(DATA_DIR, { recursive: true });
  if (DATABASE_URL) {
    pgStore = new PgStore(DATABASE_URL);
    await pgStore.init();
    if (await pgStore.isEmpty()) {
      const legacy = await readJsonStore();
      store = normalizeStore(legacy || {});
      if (legacy) console.log(`[db] primera ejecución: importando ${STORE_PATH} a PostgreSQL`);
    } else {
      store = normalizeStore(await pgStore.load());
      const savedAt = await pgStore.metaUpdatedAt();
      if (existsSync(STORE_PATH) && savedAt && statSync(STORE_PATH).mtime > savedAt) {
        console.warn(`[db] ${STORE_PATH} es más reciente que PostgreSQL. Si otra versión del panel siguió usando el JSON, detené el panel y ejecutá "npm run db:import".`);
      }
    }
  } else {
    const parsed = await readJsonStore();
    if (parsed) store = normalizeStore(parsed);
  }
  for (const media of store.media) {
    if (!media?.id || !media?.path) continue;
    // Tras mover el sistema a otro equipo la ruta absoluta guardada ya no existe:
    // se busca el mismo archivo en data/uploads de esta instalación.
    if (!existsSync(media.path)) {
      const local = join(MEDIA_DIR, String(media.path).split(/[\\/]/).pop());
      if (existsSync(local)) media.path = local;
    }
    if (existsSync(media.path)) mediaStore.set(media.id, media);
  }
  for (const event of store.events) if (!event.kind) event.kind = classifyEvent(event);
  for (const schedule of store.schedules) ensureScheduleJobs(schedule);
  if (pgStore) await pgStore.save(store);
}

async function writeJsonStore() {
  await mkdir(dirname(STORE_PATH), { recursive: true });
  await writeFile(STORE_PATH, JSON.stringify(store, null, 2), "utf8");
}

async function persist() {
  if (!pgStore) return writeJsonStore();
  try {
    await pgStore.save(store);
  } catch (error) {
    // Si PostgreSQL falla no se pierde nada: queda una copia JSON de emergencia.
    console.error("[db] no se pudo guardar en PostgreSQL; se escribe copia JSON", error.message);
    await writeJsonStore();
  }
}

function classifyEvent(input) {
  if (input.source === "messenger") return "message";
  let type = "";
  try { type = new URL(input.url || "").searchParams.get("notif_t") || ""; } catch { type = ""; }
  if (/reaction|like/.test(type)) return "reaction";
  if (/mention/.test(type)) return "mention";
  if (/comment|reply/.test(type)) return "comment";
  if (/marketplace|^ma$/.test(type)) return "marketplace";
  if (/login|approval|security|checkpoint/.test(type) || /\/afad\//.test(input.url || "")) return "security";
  const text = String(input.text || "").toLowerCase();
  if (/le gusta tu|les gusta tu|reaccion(ó|aron)|reacted to your/.test(text)) return "reaction";
  if (/inicio de sesión|iniciar sesión|contraseña|login|password|código de seguridad|security/.test(text)) return "security";
  if (/marketplace/.test(text)) return "marketplace";
  if (/coment(ó|o|aron|ario)|respondi(ó|o)|commented|replied|reply/.test(text)) return "comment";
  if (/mencion|etiquet|mentioned|tagged/.test(text)) return "mention";
  if (/reaccion|le gusta|les gusta|reacted|likes? your/.test(text)) return "reaction";
  if (/compart|shared/.test(text)) return "share";
  if (/solicitud de amistad|friend request|aceptó tu solicitud|accepted your/.test(text)) return "friend";
  if (/cumplea|birthday/.test(text)) return "birthday";
  if (/grupo|group/.test(text)) return "group";
  if (/en vivo|live video|transmisi/.test(text)) return "live";
  return "other";
}

const streamClients = new Set();

function broadcast(type, payload = {}) {
  const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of streamClients) {
    try { client.write(frame); } catch { streamClients.delete(client); }
  }
}

// Guarda la configuración "Responder interacciones con Niro" de una publicación.
async function publicationAi(input, text) {
  if (!input || typeof input !== "object") return { mode: "inherit", campaign: null, contentKey: contentKey(text), crm: null };
  const key = contentKey(text);
  const mode = ["inherit", "off", "custom"].includes(input.mode) ? input.mode : "inherit";
  const campaign = input.campaign ? String(input.campaign).trim().slice(0, 120) : null;
  if (mode === "custom" && key) {
    await ai.savePrompt({ scope: "publication", scopeId: key, scopeName: cleanText(text, 70), fields: input.fields || {}, mode: input.replyMode || "inherit" });
  }
  // "Enviar interesados al tablero": viaja con la publicación, sus programaciones y envíos masivos.
  return { mode, campaign, contentKey: key, crm: crm.sanitizeRouting(input.crm) };
}

// Mensaje de error legible: sin el registro técnico de Playwright ni códigos de color.
function readableError(error) {
  if (!error) return null;
  return cleanText(String(error).split(/\n\s*Call log:/)[0].replace(/\u001b\[[0-9;]*m/g, ""), 300);
}

function recordPublication({ target, text, media = [], origin = "manual", status = "published", error = null, url = null, scheduleId = null, jobId = null, aiConfig = null }) {
  const publication = {
    id: randomUUID(),
    target: target ? { type: target.type, id: target.id, name: target.name || target.id } : { type: "profile", id: "profile", name: "Tu perfil" },
    text: String(text || "").slice(0, 5_000),
    media: (media || []).map((item) => typeof item === "string" ? item : item?.id).filter(Boolean),
    origin,
    status,
    error: readableError(error),
    url,
    scheduleId,
    jobId,
    ai: aiConfig,
    createdAt: now(),
  };
  store.publications.unshift(publication);
  if (store.publications.length > 5_000) store.publications.length = 5_000;
  if (status === "published") crm.registerPublication(publication);
  // Una publicación que salió en Facebook demuestra que ya no hay freno de identidad pendiente.
  if (status === "published" && target && !String(target.type || "").startsWith("wa_") && store.meta.identityCheck) delete store.meta.identityCheck;
  broadcast("publication", { publication });
  return publication;
}

function templateDraftFor(event, extra = "") {
  return [
    "BORRADOR PARA REVISIÓN HUMANA",
    "No se envía automáticamente.",
    "",
    `Origen: ${event.source}`,
    `Contexto detectado: ${event.text.slice(0, 500)}`,
    "",
    extra || "[Conectar aquí el generador de Niro antes de usar este borrador.]",
  ].join("\n");
}

async function draftFor(event) {
  if (!DRAFT_WEBHOOK) return templateDraftFor(event);
  try {
    const response = await fetch(DRAFT_WEBHOOK, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: event.source, text: event.text, url: event.url, externalId: event.externalId }),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (typeof payload.draft !== "string" || !payload.draft.trim()) throw new Error("respuesta sin campo draft");
    return payload.draft.trim().slice(0, 20_000);
  } catch (error) {
    return templateDraftFor(event, `No se pudo consultar el generador configurado: ${error.message}`);
  }
}

// Vista previa de un chat de Messenger SIN lo que cambia solo con el tiempo ("· 23 h", "· 1 día",
// "· 3 sem", "· ¿Responder?", "Activo ahora", "Mensaje no leído:", el nombre del contacto, avisos del
// sistema). Antes esos textos formaban parte del identificador del aviso: cada hora el mismo mensaje
// volvía a aparecer como aviso nuevo y sin leer.
const VOLATILE_TAIL = /\s*·\s*(\d+\s*(s|seg|min|h|hs|d|día|días|dia|dias|sem|semana|semanas|m|mes|meses|a|año|años)\.?|ayer|ahora|justo ahora|¿?responder\??|\d+\s*no leídos?)\s*$/i;
// "Tú: ..." = el último mensaje del chat lo mandaste vos: no es una novedad para avisar.
const OWN_PREFIX = /^(tú|tu|you)\s*:\s*/i;
function isOwnMessengerPreview(text, name = "") {
  let value = String(text || "").replace(/\s+/g, " ").trim();
  const cleanName = String(name || "").replace(/\s+/g, " ").trim();
  if (cleanName && value.toLowerCase().startsWith(cleanName.toLowerCase())) value = value.slice(cleanName.length).trim();
  return OWN_PREFIX.test(value.replace(/^(mensaje no leído|unread message)\s*:\s*/i, ""));
}
const SYSTEM_PREVIEW = /^(no se restauró el mensaje|los mensajes y las llamadas están protegidos|messages and calls are secured|este mensaje se eliminó|you (sent|unsent)|enviaste|anulaste)/i;
function stableMessengerPreview(text, name = "") {
  let value = String(text || "").replace(/\s+/g, " ").trim();
  for (let i = 0; i < 6 && VOLATILE_TAIL.test(value); i += 1) value = value.replace(VOLATILE_TAIL, "").trim();
  const cleanName = String(name || "").replace(/\s+/g, " ").trim();
  if (cleanName && value.toLowerCase().startsWith(cleanName.toLowerCase())) value = value.slice(cleanName.length).trim();
  value = value.replace(/^(mensaje no leído|unread message)\s*:\s*/i, "").trim();
  value = value.replace(OWN_PREFIX, "").trim();
  // "Activo ahora Nombre": es el estado de la persona, no un mensaje. Avisos del sistema tampoco.
  if (/^(activo|activa|active)\b/i.test(value) || SYSTEM_PREVIEW.test(value)) return "";
  return value.slice(0, 240);
}

// Id del chat a partir del aviso (los viejos traían la URL del chat en vez del id).
function messengerChatId(event) {
  if (event.chatId) return String(event.chatId);
  const raw = String(event.externalId || "");
  const fromUrl = raw.match(/messenger\.com\/(?:e2ee\/)?t\/(\d+)/);
  return fromUrl ? fromUrl[1] : raw.split(":")[0];
}

function messengerEventKey(chatId, preview, name = "") {
  return `messenger:${chatId}:${stableMessengerPreview(preview, name)}`;
}

// Avisos visibles (los reemplazados quedan guardados pero ocultos: el CRM y la IA pueden seguir
// apuntando a su id).
function visibleEvents() {
  return store.events.filter((event) => !event.duplicateOf);
}

// Messenger funciona por chat: se ve UN aviso por chat, el más reciente. Los anteriores quedan
// ocultos. Si alguna copia del mismo mensaje ya se había abierto, el aviso queda leído.
function dedupeMessengerEvents() {
  const chats = new Map();
  for (const event of store.events) {
    if (event.source !== "messenger" || event.duplicateOf) continue;
    const chatId = messengerChatId(event);
    if (!chats.has(chatId)) chats.set(chatId, []);
    chats.get(chatId).push(event);
  }
  let merged = 0;
  for (const [chatId, list] of chats) {
    list.sort((a, b) => String(b.firstSeenAt || "").localeCompare(String(a.firstSeenAt || "")));
    const [keeper, ...copies] = list;
    const name = String(keeper.text || "").split(" · ")[0];
    const preview = String(keeper.externalId || "").startsWith(`${chatId}:`) ? String(keeper.externalId).slice(chatId.length + 1) : "";
    keeper.chatId = chatId;
    keeper.key = messengerEventKey(chatId, preview, name);
    const keeperMessage = stableMessengerPreview(preview, name);
    if (isOwnMessengerPreview(preview, name)) keeper.read = true;
    for (const copy of copies) {
      const copyPreview = String(copy.externalId || "").startsWith(`${chatId}:`) ? String(copy.externalId).slice(chatId.length + 1) : "";
      if (copy.read === true && stableMessengerPreview(copyPreview, name) === keeperMessage) keeper.read = true;
      copy.duplicateOf = keeper.id;
      copy.read = true;
      copy.key = `${keeper.key}#dup:${copy.id}`;
      merged += 1;
    }
  }
  const hidden = new Set(store.events.filter((event) => event.duplicateOf).map((event) => event.id));
  const before = store.drafts.length;
  store.drafts = store.drafts.filter((draft) => !(hidden.has(draft.eventId) && draft.status === "review"));
  return { merged, draftsRemoved: before - store.drafts.length };
}

/* ---------------------------------------------------------------- Detalle de avisos */
// Qué dijo o con qué reaccionó la persona. El aviso de Facebook solo trae el título ("te mencionó en un comentario"):
// para comentarios y menciones se abre el enlace y se lee el comentario; la reacción sale del texto del aviso.
// Avisos que en realidad son chats (Messenger, y los mensajes de compradores de Marketplace): se responden directo.
const CHAT_URL = /facebook\.com\/messages\/|messenger\.com\//;
function isChatEvent(event) {
  return event?.source === "messenger" || CHAT_URL.test(String(event?.url || ""));
}
function chatUrlOf(url) {
  const m = String(url || "").match(/(?:messenger\.com|facebook\.com\/messages)\/((?:e2ee\/)?t\/[^/?#]+)/);
  return m ? `https://www.facebook.com/messages/${m[1]}/` : url;
}
const DETAIL_KINDS = new Set(["comment", "mention", "reaction", "share"]);
const REACTIONS = [
  [/\ble encanta|\bles encanta|\bloves?\b/i, "❤️", "Me encanta"],
  [/\ble importa|\bles importa|\bcares?\b/i, "🥰", "Me importa"],
  [/\ble divierte|\bles divierte|\bhaha\b/i, "😆", "Me divierte"],
  [/\ble asombra|\bles asombra|\bwow\b/i, "😮", "Me asombra"],
  [/\ble entristece|\bles entristece|\bsad\b/i, "😢", "Me entristece"],
  [/\ble enoja|\bles enoja|\bangry\b/i, "😡", "Me enoja"],
  [/\ble gusta|\bles gusta|\blikes?\b/i, "👍", "Me gusta"],
];
function reactionFromText(text) {
  const value = String(text || "");
  const hit = REACTIONS.find(([pattern]) => pattern.test(value));
  return hit ? { emoji: hit[1], label: hit[2] } : /reaccion|reacted/i.test(value) ? { emoji: "✨", label: "Reaccionó (Facebook no indica cuál en el aviso)" } : null;
}
// Nombre de quien hizo la acción: "A Dani Galeano le gusta…", "Enrique Romero te mencionó…", "X y 3 personas más…".
function actorFromText(text) {
  const value = String(text || "").replace(/^(no leída|unread)\s*/i, "").trim();
  const m = value.match(/^(?:A\s+)?(.+?)(?:\s+y\s+(\d+)\s+personas?\s+más|\s+and\s+(\d+)\s+others?)?\s+(?:te\s|le\s|les\s|comentó|respondió|reaccionó|compartió|publicó|mentioned|commented|replied|reacted|shared|likes?|loves?|envi)/i);
  return m ? { name: m[1].trim().slice(0, 120), others: Number(m[2] || m[3] || 0) } : null;
}
// Fragmento citado en el aviso: …tu publicación: "Mas Info: 5959…".
function quotedFromText(text) {
  const m = String(text || "").match(/[:：]\s*[“"«](.+?)[”"»]\.?\s*$/);
  return m ? m[1].slice(0, 300) : null;
}
function commentIdOf(url) {
  try { const params = new URL(url).searchParams; return params.get("reply_comment_id") || params.get("comment_id") || null; } catch { return null; }
}
function quickDetail(event) {
  const actor = actorFromText(event.text);
  return {
    status: event.kind === "reaction" ? "partial" : "pending",
    author: actor?.name || null,
    others: actor?.others || 0,
    reaction: event.kind === "reaction" ? reactionFromText(event.text) : null,
    postSnippet: quotedFromText(event.text),
    text: null, media: [], post: null, thread: [], fetchedAt: null, error: null,
  };
}

const detailQueue = [];
let detailRunning = false;
function queueEventDetail(event) {
  const wanted = DETAIL_KINDS.has(event?.kind) || (event?.source !== "messenger" && isChatEvent(event));
  if (!event?.url || !wanted || detailQueue.includes(event.id)) return;
  detailQueue.push(event.id);
  pumpEventDetails().catch(() => {});
}
async function pumpEventDetails() {
  if (detailRunning) return;
  detailRunning = true;
  try {
    while (detailQueue.length && !shuttingDown) {
      const event = store.events.find((item) => item.id === detailQueue.shift());
      if (!event || event.detail?.status === "ok") continue;
      await fetchEventDetail(event).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 4_000)); // de a uno y con pausa: no parecer un robot
    }
  } finally {
    detailRunning = false;
  }
}
async function fetchEventDetail(event) {
  if (isChatEvent(event)) {
    try {
      const author = actorFromText(event.text)?.name || String(event.text || "").split(" · ")[0].trim() || null;
      const chat = (await runWithTimeout(() => facebook.readChatThread(event.url), 60_000, "Messenger tardó demasiado en mostrar el chat."))
        .map((m) => (m.sender || m.fromMe ? m : { ...m, sender: author || "" }));
      event.detail = { status: "ok", chat, author, fetchedAt: now(), error: null };
    } catch (error) {
      event.detail = { ...(event.detail || {}), status: "error", error: error.message, fetchedAt: now() };
    }
    await persist();
    broadcast("event-detail", { id: event.id, detail: event.detail });
    return event;
  }
  const base = { ...quickDetail(event), ...(event.detail || {}) };
  try {
    const data = await runWithTimeout(() => facebook.readEventDetail(event.url, commentIdOf(event.url), base.author), 70_000, "Facebook tardó demasiado en mostrar el comentario.");
    // Un anuncio que Facebook mete en la página no es la publicación del aviso.
    if (data.sponsored) data.post = null;
    if (event.kind === "reaction" && base.postSnippet) data.post = null;
    const target = data.target;
    const media = [];
    for (const [index, item] of (target?.media || []).entries()) {
      const cached = item.url ? await facebook.cacheImage(item.url, `detail-${event.id}-${index}`) : null;
      media.push({ type: item.type, url: cached || null, alt: item.alt || "" });
    }
    const avatar = target?.avatar ? await facebook.cacheImage(target.avatar, `detail-avatar-${event.id}`) : null;
    event.detail = {
      ...base,
      status: target || event.kind === "reaction" || event.kind === "share" ? "ok" : "not_found",
      author: target?.author || base.author,
      avatar: avatar || null,
      text: target?.text || null,
      media,
      post: data.post?.text ? { text: data.post.text, owner: String(data.post.owner || "").replace(/[\u200b]/g, "").trim() || null } : null,
      // "reaccionó a tu comentario: …" → la cita es tu comentario, no la publicación.
      quoteIsComment: /a tu comentario|to your comment/i.test(event.text || ""),
      thread: (data.thread || []).filter((item) => item.text).slice(0, 8),
      fetchedAt: now(),
      error: null,
    };
  } catch (error) {
    event.detail = { ...base, status: "error", error: error.message, fetchedAt: now() };
  }
  await persist();
  // Tipo propio: el puente de Niro reenvía los "event" como avisos nuevos y no hay que duplicarlos.
  broadcast("event-detail", { id: event.id, detail: event.detail });
  return event;
}

async function upsertEvent(input) {
  const key = input.source === "messenger" && input.chatId
    ? messengerEventKey(input.chatId, String(input.externalId || "").slice(String(input.chatId).length + 1), String(input.text || "").split(" · ")[0])
    : `${input.source}:${input.externalId}`;
  let existing = store.events.find((event) => event.key === key);
  // Vista previa sin mensaje (solo "Activo ahora" o un aviso del sistema): no es novedad. Si el chat
  // ya tiene su aviso, solo se actualiza la fecha; si no, se guarda ya leído.
  const statusOnly = input.source === "messenger" && input.chatId && key.endsWith(":");
  const ownMessage = input.source === "messenger" && input.chatId
    && isOwnMessengerPreview(String(input.externalId || "").slice(String(input.chatId).length + 1), String(input.text || "").split(" · ")[0]);
  if (!existing && statusOnly) {
    existing = store.events.find((event) => event.source === "messenger" && !event.duplicateOf && messengerChatId(event) === String(input.chatId));
    if (existing) {
      existing.lastSeenAt = now();
      return { event: existing, isNew: false };
    }
  }
  if (existing) {
    existing.lastSeenAt = now();
    existing.text = input.text;
    existing.url = input.url;
    existing.kind = classifyEvent(existing);
    if (input.avatarUrl) existing.avatarUrl = input.avatarUrl;
    if (input.timeLabel) existing.timeLabel = input.timeLabel;
    if (input.icons?.length) existing.icons = input.icons;
    return { event: existing, isNew: false };
  }

  const event = {
    id: randomUUID(),
    key,
    source: input.source,
    kind: classifyEvent(input),
    externalId: input.externalId,
    chatId: input.chatId || null,
    text: input.text,
    url: input.url,
    avatarUrl: input.avatarUrl || null,
    timeLabel: input.timeLabel || null,
    ...(input.icons?.length ? { icons: input.icons } : {}),
    read: statusOnly || ownMessage,
    firstSeenAt: now(),
    lastSeenAt: now(),
  };
  // Mensaje nuevo en un chat: reemplaza al aviso anterior de ese chat (queda uno por chat, como en
  // Messenger; al abrirlo se ve toda la conversación).
  if (event.source === "messenger" && event.chatId) {
    for (const older of store.events) {
      if (older.source !== "messenger" || older.duplicateOf || messengerChatId(older) !== String(event.chatId)) continue;
      older.read = true;
      older.duplicateOf = event.id;
      older.key = `${older.key}#dup:${older.id}`;
    }
  }
  store.events.unshift(event);
  if (!statusOnly && !ownMessage) {
    store.drafts.unshift({
      id: randomUUID(),
      eventId: event.id,
      body: await draftFor(event),
      status: "review",
      createdAt: now(),
    });
  }
  // Solo estado ("Activo ahora") o mensaje propio ("Tú: ..."): se guarda para tener el chat al día,
  // pero no avisa ni pasa a la IA/CRM.
  if (statusOnly || ownMessage) return { event, isNew: false };
  if (DETAIL_KINDS.has(event.kind)) { event.detail = quickDetail(event); queueEventDetail(event); }
  else if (event.source !== "messenger" && isChatEvent(event)) queueEventDetail(event);
  broadcast("event", { event });
  ai.captureEvent(event).catch((error) => console.error("[ai] captura falló", error.message));
  crm.captureEvent(event).catch((error) => console.error("[crm] captura falló", error.message));
  return { event, isNew: true };
}

function absoluteUrl(value, base) {
  try {
    return new URL(value, base).href;
  } catch {
    return base;
  }
}

function cleanText(value, max = 4_000) {
  return String(value || "").replace(/\s+/g, " ").trim().slice(0, max);
}

function normalizedLink(value, base, allowedHosts = ["facebook.com", "www.facebook.com"]) {
  try {
    const target = new URL(value, base);
    if (!allowedHosts.some((host) => target.hostname === host || target.hostname.endsWith(`.${host}`))) return null;
    target.search = "";
    target.hash = "";
    target.pathname = target.pathname.replace(/\/{2,}/g, "/").replace(/\/$/, "") || "/";
    return target.href;
  } catch {
    return null;
  }
}

function chatIdFromUrl(value) {
  try {
    const target = new URL(value);
    const match = target.pathname.match(/(?:^|\/)t\/([^/]+)/i);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

const MONTHS = { enero: 0, febrero: 1, marzo: 2, abril: 3, mayo: 4, junio: 5, julio: 6, agosto: 7, septiembre: 8, setiembre: 8, octubre: 9, noviembre: 10, diciembre: 11,
  ene: 0, feb: 1, mar: 2, abr: 3, may: 4, jun: 5, jul: 6, ago: 7, sep: 8, sept: 8, oct: 9, nov: 10, dic: 11,
  january: 0, february: 1, march: 2, april: 3, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };

function parseMessengerDate(label) {
  const text = String(label || "").toLowerCase();
  const time = text.match(/(\d{1,2}):(\d{2})\s*([ap])?\.?\s?m?/);
  const spanish = text.match(/(\d{1,2})\s+(?:de\s+)?([a-záéíóú]+)\.?\s+(?:de\s+)?(\d{4})/);
  const english = text.match(/([a-z]+)\s+(\d{1,2}),\s+(\d{4})/);
  const day = spanish ? Number(spanish[1]) : english ? Number(english[2]) : null;
  const month = spanish ? MONTHS[spanish[2]] : english ? MONTHS[english[1]] : undefined;
  const year = spanish ? Number(spanish[3]) : english ? Number(english[3]) : null;
  if (!day || month === undefined || !year || !time) return null;
  let hours = Number(time[1]);
  if (time[3] === "p" && hours < 12) hours += 12;
  if (time[3] === "a" && hours === 12) hours = 0;
  // Facebook muestra la hora en la zona del navegador del servidor (UTC, salvo que tenga la región de la persona).
  return zonedToUtc(year, month, day, hours, Number(time[2]), facebook?.launchedRegion?.timezone || store.meta.browser?.region?.timezone || "UTC");
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`);
}

function csvCell(value) {
  let text = String(value ?? "").replace(/\r?\n/g, " ");
  // Evita que Excel ejecute fórmulas escritas por terceros (nombres, comentarios,
  // formularios). Un teléfono como +595 981 123456 queda igual.
  if (/^[=@\t\r]/.test(text) || /^[+-](?![\d\s().-]*$)/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function recordsAsCsv(records) {
  if (!records.length) return "";
  const keys = [...new Set(records.flatMap((record) => Object.keys(record)))];
  return [keys.map(csvCell).join(","), ...records.map((record) => keys.map((key) => csvCell(record[key])).join(","))].join("\n");
}

function mergeById(items, incoming, idKey = "id") {
  const index = new Map(items.map((item) => [item?.[idKey], item]));
  for (const item of incoming || []) {
    if (!item?.[idKey]) continue;
    index.set(item[idKey], { ...index.get(item[idKey]), ...item });
  }
  return [...index.values()];
}

// Pestaña de trabajo: la sincronización corre en SU pestaña (withSyncPage) y todo lo demás (publicar,
// responder, ventana remota) en la principal, así se puede usar el panel mientras sincroniza.
const workTab = new AsyncLocalStorage();

function extractThreadKey(u) {
  try {
    const parsed = typeof u === "string" ? new URL(u) : u;
    const m = parsed.pathname.match(/(?:messages\/)?(?:e2ee\/)?t\/([^/?#]+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

class FacebookAgent {
  constructor() {
    this.context = null;
    this.homePage = null;
    this.lastUrl = null;
    this.openPromise = null;
    this.preparedPost = null;
    // La persona puede detener una sincronización larga; los bucles lo revisan.
    this.cancelRequested = false;
  }

  get isOpen() {
    return Boolean(this.context);
  }

  // Pestaña a usar: la de la sincronización si se está dentro de una, si no la principal.
  get page() {
    return workTab.getStore()?.page || this.homePage;
  }

  async open() {
    if (this.context) {
      // La pestaña principal pudo cerrarse sola (crash del renderer): se abre otra en el mismo perfil.
      if (!this.homePage || this.homePage.isClosed()) {
        this.homePage = this.context.pages().find((page) => !page.isClosed()) || await this.context.newPage();
      }
      await this.homePage.bringToFront().catch(() => {});
      return;
    }
    if (this.openPromise) return this.openPromise;
    this.openPromise = this._open();
    try {
      await this.openPromise;
    } finally {
      this.openPromise = null;
    }
  }

  // true = sin ventana (segundo plano). Se guarda en la base y se puede cambiar desde el panel.
  get headless() {
    if (REMOTE_VIEW) return true;
    const saved = store.meta.browser?.headless;
    return typeof saved === "boolean" ? saved : HEADLESS_DEFAULT;
  }

  async _open() {
    await mkdir(PROFILE_PATH, { recursive: true });
    const headless = this.headless;
    // Hora e idioma de quien usa esta cuenta (y su proxy de país, si hay): ver "Región del navegador" en navigation.mjs.
    const region = store.meta.browser?.region || null;
    const proxy = proxyFor(region?.country);
    const launchOptions = {
      headless,
      viewport: { width: 1440, height: 1000 },
      locale: region?.locale || "es-419",
      ...(region?.timezone ? { timezoneId: region.timezone } : {}),
      ...(proxy ? { proxy } : {}),
      args: [
        "--disable-notifications",
        "--disable-quic",
        "--disable-blink-features=AutomationControlled",
        "--disable-gpu",
        "--disable-dev-shm-usage",
        "--disable-software-rasterizer",
        "--mute-audio",
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-background-timer-throttling",
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
      ],
    };
    // Chrome sin ventana se identifica como "HeadlessChrome": se usa el mismo
    // agente de usuario que el Chrome normal para no llamar la atención.
    if (headless && store.meta.browser?.userAgent) launchOptions.userAgent = store.meta.browser.userAgent;
    if (BROWSER_EXECUTABLE) launchOptions.executablePath = BROWSER_EXECUTABLE;
    console.log(`[browser] iniciando ${BROWSER_EXECUTABLE || "Chromium de Playwright"} ${headless ? "en segundo plano (sin ventana)" : "con ventana"} · hora ${region?.timezone || "del servidor (UTC)"} · ${launchOptions.locale}${proxy ? ` · por proxy de ${region?.country || "uso general"}` : ""}`);
    // Con qué región quedó abierto: las horas que muestra Facebook están en esta zona (ver parseMessengerDate).
    this.launchedRegion = { timezone: region?.timezone || "UTC", locale: launchOptions.locale, country: region?.country || null, proxy: proxy ? proxy.server.replace(/\/\/.*@/, "//") : null };
    try {
      this.context = await chromium.launchPersistentContext(PROFILE_PATH, launchOptions);
      // Bloquear streaming de video/audio en segundo plano para no saturar CPU ni memoria
      await this.context.route("**/*", (route) => {
        if (route.request().resourceType() === "media") return route.abort();
        return route.continue();
      });
      if (headless && !launchOptions.userAgent) {
        const probe = this.context.pages()[0] || await this.context.newPage();
        const agent = await probe.evaluate(() => navigator.userAgent).catch(() => "");
        if (/HeadlessChrome/.test(agent)) {
          store.meta.browser = { ...(store.meta.browser || {}), userAgent: agent.replace("HeadlessChrome", "Chrome") };
          await persist();
          await this.context.close();
          launchOptions.userAgent = store.meta.browser.userAgent;
          this.context = await chromium.launchPersistentContext(PROFILE_PATH, launchOptions);
          await this.context.route("**/*", (route) => {
            if (route.request().resourceType() === "media") return route.abort();
            return route.continue();
          });
        }
      }
      // El servidor no tiene huella, cámara ni llave de seguridad: si Facebook cree que hay "llaves de
      // acceso" (WebAuthn) muestra "Creá/Usá una llave de acceso" y la ruedita queda girando para siempre.
      // Sin PublicKeyCredential, Facebook ofrece directo código por WhatsApp/SMS o aprobación en el celular.
      await this.context.addInitScript(() => {
        try { Object.defineProperty(window, "PublicKeyCredential", { value: undefined, configurable: true }); } catch {}
        try {
          const refuse = () => Promise.reject(new DOMException("Sin llaves de acceso en este equipo", "NotAllowedError"));
          if (navigator.credentials) { navigator.credentials.create = refuse; navigator.credentials.get = refuse; }
        } catch {}
      });
      this.mode = headless ? "headless" : "visible";
      // Si Chrome se cae (memoria, crash) se olvida el contexto muerto: la próxima tarea lo vuelve a abrir.
      // Antes quedaba apuntando a un navegador cerrado y TODAS las publicaciones siguientes fallaban
      // al instante con "Target page, context or browser has been closed".
      const context = this.context;
      context.on("close", () => {
        if (this.context !== context) return;
        console.warn("[browser] Chrome se cerró; se vuelve a abrir en la próxima tarea");
        this.context = null;
        this.homePage = null;
        this.remotePage = null;
        this.preparedPost = null;
        this.mode = null;
      });
      this.homePage = this.context.pages()[0] || await this.context.newPage();
      this.homePage.on("dialog", (dialog) => (dialog.type() === "beforeunload" ? dialog.accept() : dialog.dismiss()).catch(() => {}));
      try {
        await this.homePage.goto("https://www.facebook.com/", {
          waitUntil: "domcontentloaded",
          timeout: 30_000,
        });
      } catch (error) {
        if (!/ERR_QUIC_PROTOCOL_ERROR|ERR_HTTP2_PROTOCOL_ERROR/i.test(error.message)) throw error;
        await this.homePage.goto("https://www.facebook.com/", { waitUntil: "commit", timeout: 30_000 });
      }
      this.lastUrl = this.homePage.url();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  // Pestaña de la ventana remota (login, PIN de chats, vincular Instagram): separada de la principal,
  // así un clic de la persona nunca cae sobre una publicación o sincronización en curso.
  async getRemotePage() {
    await this.open();
    if (!this.remotePage || this.remotePage.isClosed()) {
      this.remotePage = await this.context.newPage();
      this.remotePage.on("dialog", (dialog) => dialog.dismiss().catch(() => {}));
      // Del tamaño de la pantalla de quien la está mirando (ver "viewport" en /api/browser/input).
      if (this.remoteViewport) await this.remotePage.setViewportSize(this.remoteViewport).catch(() => {});
      await this.remotePage.goto("https://www.facebook.com/", { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
    }
    return this.remotePage;
  }

  // "Conectar con mi sesión": carga en el perfil del servidor las cookies que la persona exportó desde SU navegador
  // (ya validadas y traducidas al formato de Playwright por parseSessionCookies). Primero limpia las cookies viejas de
  // Facebook para que no se mezcle una sesión cerrada con la nueva, luego abre Facebook y confirma que quedó activa.
  // NUNCA registra ni devuelve los valores de las cookies: solo cuántas entraron y si la sesión quedó iniciada.
  async importSessionCookies(cookies) {
    await this.open();
    // clearCookies admite filtro por dominio desde Playwright 1.43; si la versión no lo soporta, se ignora el filtro.
    for (const domain of ["facebook.com", "messenger.com"]) {
      await this.context.clearCookies({ domain }).catch(() => {});
    }
    await this.context.addCookies(cookies);
    return this.confirmSessionActive();
  }

  // Recarga Facebook y revisa si la sesión quedó iniciada (actualiza sessionCheck, igual que isLoggedOut). Devuelve el
  // nombre del perfil cuando pudo leerlo, para mostrar "Conectado como <nombre>". Sin valores de cookies.
  async confirmSessionActive() {
    await this.openUrl("https://www.facebook.com/", { fresh: true });
    await this.waitForFacebookReady(this.homePage, 20_000).catch(() => {});
    const loggedOut = await this.isLoggedOut(this.homePage);
    return { loggedIn: !loggedOut };
  }

  // Antes de cada publicación: Chrome abierto y respondiendo. Si no responde en 8 s, se reabre.
  async ensureAlive() {
    await this.open();
    const alive = await Promise.race([
      this.homePage.evaluate(() => 1).then(() => true).catch(() => false),
      new Promise((resolve) => setTimeout(() => resolve(false), 8_000)),
    ]);
    if (alive) return;
    console.warn("[browser] Chrome no responde; se reinicia antes de publicar");
    await this.close().catch(() => {});
    this.context = null;
    await this.open();
  }

  async close() {
    if (this.context) await this.context.close().catch(() => {});
    this.context = null;
    this.homePage = null;
    this.preparedPost = null;
    this.mode = null;
  }

  // Responder como página cambia la identidad de TODA la sesión. Esto vuelve al
  // perfil personal con "Cambiar a <nombre>" del menú de cuenta.
  async ensurePersonalProfile() {
    const personal = store.profile?.name;
    if (!personal || !this.isOpen) return { restored: false, reason: "sin perfil" };
    await this.openUrl("https://www.facebook.com/");
    await this.waitForFacebookReady(this.homePage).catch(() => {});
    const account = this.homePage.getByRole("button", { name: /^(Tu perfil|Your profile)$/i }).first();
    if (!(await account.isVisible().catch(() => false))) return { restored: false, reason: "no encontré el menú de cuenta" };
    await account.click();
    const switchBack = this.homePage.getByRole("button", { name: new RegExp(`^(Cambiar a|Switch to) ${escapeRegExp(personal)}$`, "i") }).first();
    if (!(await switchBack.waitFor({ state: "visible", timeout: 5_000 }).then(() => true).catch(() => false))) {
      await this.homePage.keyboard.press("Escape").catch(() => {});
      this.identitySwitched = false;
      return { restored: false, reason: "ya estaba como perfil personal" };
    }
    await switchBack.click();
    await this.homePage.waitForTimeout(4_000);
    await this.waitForFacebookReady(this.homePage).catch(() => {});
    this.identitySwitched = false;
    console.log(`[browser] identidad restaurada a ${personal}`);
    return { restored: true };
  }

  // Cambia entre ventana visible y segundo plano reabriendo el mismo perfil.
  async setHeadless(headless) {
    if (REMOTE_VIEW) {
      // Sin pantalla no hay "ventana visible": se abre (o se deja) en segundo plano y se usa la ventana remota.
      if (!headless) await this.open();
      return;
    }
    store.meta.browser = { ...(store.meta.browser || {}), headless };
    await persist();
    const wasOpen = this.isOpen;
    await this.close();
    if (wasOpen || !headless) await this.open();
  }

  // fresh: navega siempre, aunque la pestaña ya esté en esa dirección (un editor tiene que arrancar limpio).
  async openUrl(targetUrl, { fresh = false } = {}) {
    const target = new URL(targetUrl);
    const allowedHosts = ["facebook.com", "www.facebook.com", "business.facebook.com", "messenger.com", "www.messenger.com"];
    if (!allowedHosts.includes(target.hostname)) throw new Error("Solo se pueden abrir enlaces de Facebook o Messenger.");
    await this.open();
    const current = new URL(this.page.url());
    const currentThread = extractThreadKey(current);
    const targetThread = extractThreadKey(target);
    const sameThread = Boolean(targetThread && currentThread && targetThread === currentThread);
    // Ver navigation.mjs: compara sitio, ruta y parámetros (todas las páginas comparten la ruta del editor).
    const alreadyOnTarget = isAlreadyOnTarget(current.href, target.href, { fresh, sameThread });
    if (!alreadyOnTarget) {
      try {
        await this.page.goto(target.href, { waitUntil: "domcontentloaded", timeout: 30_000 });
      } catch (error) {
        if (!/ERR_ABORTED/i.test(error.message)) throw error;
        await this.page.waitForTimeout(1_000);
      }
    }
    await this.page.bringToFront();
    this.lastUrl = this.page.url();
  }

  async clickVisibleButton(pattern, { markFinal = false } = {}) {
    const buttons = await this.homePage.getByRole("button", { name: pattern }).all();
    for (const button of buttons.reverse()) {
      if (await button.isVisible()) {
        if (markFinal) this.finalClickAttempted = true;
        await button.click();
        return true;
      }
    }
    return false;
  }

  // dialogOnly: para publicaciones solo vale el editor del diálogo "Crear
  // publicación". Nunca se usa un cuadro de comentario, respuesta o mensaje:
  // escribir ahí y "publicar" comentaría en una publicación ajena.
  async visibleEditor({ dialogOnly = false, attempts = 5 } = {}) {
    const base = "[contenteditable='true'][role='textbox'], [contenteditable='true'], textarea";
    const selector = dialogOnly ? base.split(", ").map((part) => `[role='dialog'] ${part}`).join(", ") : base;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const editors = await this.homePage.locator(selector).all();
      for (const editor of editors.reverse()) {
        try {
          if (!(await editor.isVisible())) continue;
          const info = await editor.evaluate((element) => ({
            label: [element.getAttribute("aria-label"), element.getAttribute("aria-placeholder"), element.getAttribute("placeholder"), element.closest("[aria-label]:not([role='dialog'])")?.getAttribute("aria-label")].filter(Boolean).join(" "),
            dialog: (element.closest("[role='dialog']")?.innerText || "").slice(0, 400),
          }));
          if (/coment|comment|respond|reply|mensaje|message|buscar|search/i.test(info.label)) continue;
          if (dialogOnly && !/crear publicación|create post|publicar en|post to|qué estás pensando|what.?s on your mind/i.test(info.dialog)) continue;
          return editor;
        } catch { /* Facebook puede reemplazar el editor durante la animación. */ }
      }
      await this.homePage.waitForTimeout(750);
    }
    return null;
  }

  async attachMedia(media, kind = "profile") {
    if (!media.length) return;
    // Business Suite (páginas): hay varios selectores de archivo en la página (el último abre el editor de reels).
    // Se usa el botón "Agregar foto/video" del editor de la publicación.
    if (kind === "page") {
      const button = this.homePage.getByRole("button", { name: /Agregar foto\/video|Agregar foto o video|Add photo\/video|Add photo or video/i });
      if (await button.count()) {
        let chooser = this.homePage.waitForEvent("filechooser", { timeout: 6_000 }).catch(() => null);
        await button.first().click();
        let picked = await chooser;
        if (!picked) {
          // Algunas versiones abren un menú: "Subir desde la computadora".
          const item = this.homePage.getByRole("menuitem", { name: /Subir desde|Upload from|computadora|ordenador|dispositivo|computer|device/i }).first();
          if (await item.isVisible().catch(() => false)) {
            chooser = this.homePage.waitForEvent("filechooser", { timeout: 6_000 }).catch(() => null);
            await item.click();
            picked = await chooser;
          }
        }
        if (picked) {
          await picked.setFiles(media.map((item) => item.path));
          await this.homePage.waitForTimeout(3_000);
          return;
        }
      }
    }
    // Se usa el selector de archivos del PROPIO cuadro de publicación. El último de la página puede ser de otra
    // cosa: en el perfil es el del creador de reels (la publicación salía sin la foto o el video) y en grupos abría
    // un segundo cuadro con el campo de texto vacío.
    const own = kind === "page" ? [] : await this.homePage.locator("[role='dialog'] input[type='file']").all();
    const inputs = own.length ? own : await this.homePage.locator("input[type='file']").all();
    if (inputs.length) {
      await inputs[inputs.length - 1].setInputFiles(media.map((item) => item.path));
      await this.homePage.waitForTimeout(1_500);
      if (kind !== "page") {
        // Comprobación: el cuadro tiene que mostrar el archivo. Si no aparece queda la captura para revisar (no se
        // frena el envío: Facebook cambia seguido estas pantallas y un falso negativo trabaría todo).
        let shown = false;
        for (let wait = 0; wait < 8 && !shown; wait += 1) {
          shown = await this.homePage.evaluate(() => Array.from(document.querySelectorAll("[role='dialog']")).some((dialog) => dialog.querySelector("[contenteditable='true']")
            && dialog.querySelector("video, img[src^='blob:'], [aria-label*='Eliminar'], [aria-label*='Remove'], [aria-label='Editar'], [aria-label='Edit']"))).catch(() => false);
          if (!shown) await this.homePage.waitForTimeout(1_000);
        }
        if (!shown) {
          console.warn(`[publish] ${kind}: no se ve el archivo adjunto en el cuadro (${this.homePage.url()})`);
          await this.debugShot(`adjunto-no-detectado-${kind}`);
        }
      }
      return;
    }
    const mediaButton = this.homePage.getByRole("button", { name: /Foto|video|Photo|Video|archivo|document|file|Agregar a tu publicación|Add to your post/i });
    if (await mediaButton.count()) {
      const fileChooser = this.homePage.waitForEvent("filechooser", { timeout: 5_000 });
      await mediaButton.last().click();
      const chooser = await fileChooser;
      await chooser.setFiles(media.map((item) => item.path));
      await this.homePage.waitForTimeout(1_500);
      return;
    }
    throw new Error("Facebook no mostró el selector para adjuntar archivos.");
  }

  // opener: función opcional que abre el editor correcto (página, historia) en lugar
  // de navegar a destinationUrl y buscar el cuadro "¿Qué estás pensando?".
  async prepareComposer(text, media = [], destinationUrl = "https://www.facebook.com/", kind = "profile", destinationId = null, opener = null) {
    if (!text || text.trim().length < 3) throw new Error("Escribí un texto de al menos 3 caracteres.");
    if (text.length > 5_000) throw new Error("El texto no puede superar 5.000 caracteres.");
    const mediaIds = media.map((item) => typeof item === "string" ? item : item?.id).filter(Boolean);
    const attachments = mediaIds.map((id) => mediaStore.get(id)).filter(Boolean);
    if (attachments.length !== mediaIds.length) throw new Error("Uno de los archivos adjuntos ya no está disponible. Volvé a seleccionarlo.");
    await this.open();
    const currentUrl = this.homePage.url();
    // El cuadro del perfil se abre desde el INICIO de Facebook. Antes alcanzaba con estar en cualquier dirección de
    // Facebook: si la pestaña había quedado en un grupo o en Business Suite, el texto "del perfil" se escribía ahí.
    const here = (() => { try { return new URL(currentUrl); } catch { return null; } })();
    const atHome = Boolean(here && /^(www\.)?facebook\.com$/.test(here.hostname) && here.pathname === "/");
    const sameDestination = currentUrl === destinationUrl || (destinationUrl === "https://www.facebook.com/" && atHome);
    if (!opener && !sameDestination && destinationUrl) await this.homePage.goto(destinationUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await this.homePage.bringToFront();
    if (await this.isLoggedOut(this.homePage)) throw new Error("El perfil conectado no tiene una sesión activa.");
    const samePost = this.preparedPost
      && this.preparedPost.kind === kind
      && this.preparedPost.destinationId === destinationId
      && this.preparedPost.text === text
      && JSON.stringify(this.preparedPost.mediaIds) === JSON.stringify(mediaIds);
    if (samePost) return { prepared: true, url: this.homePage.url(), media: attachments.map(({ id, name, mimeType, size }) => ({ id, name, mimeType, size })) };
    // Con opener (páginas, historias) la navegación la hace el opener: la pestaña
    // puede estar en blanco tras un envío anterior y no hay que esperar su carga.
    if (!opener) {
      await this.waitForFacebookReady(this.homePage);
      if (await this.isLoggedOut(this.homePage)) throw new Error("El perfil conectado no tiene una sesión activa.");
    }
    let editor = opener ? await opener() : await this.visibleEditor({ dialogOnly: true, attempts: 2 });
    if (!editor && !opener) {
      const composerPattern = /¿?Qué estás pensando(?:,?\s+[^?]+)?|What.?s on your mind|What are you thinking|Crear publicación|Create post|Crear historia|Create story|Escribe algo|Write something/i;
      // Los grupos grandes cargan el cuadro "Escribe algo..." varios segundos
      // después del resto de la página: se reintenta hasta ~15 s.
      for (let round = 0; round < 3 && !editor; round += 1) {
        let clicked = false;
        for (let wait = 0; wait < 10 && !clicked; wait += 1) {
          if (kind === "group" && await this.groupBlocker()) break;
          const candidates = [...await this.homePage.getByRole("button", { name: composerPattern }).all(), ...await this.homePage.getByText(composerPattern).all()];
          for (const candidate of candidates) {
            try {
              if (await candidate.isVisible()) {
                await candidate.click();
                clicked = true;
                break;
              }
            } catch { /* el árbol de Facebook puede cambiar mientras abre el diálogo. */ }
          }
          if (!clicked) await this.homePage.waitForTimeout(1_000);
        }
        if (!clicked) break;
        editor = await this.visibleEditor({ dialogOnly: true, attempts: 8 });
        if (!editor) await this.homePage.keyboard.press("Escape").catch(() => {});
      }
    }
    if (!editor) {
      const blocker = kind === "group" ? await this.groupBlocker() : null;
      throw new Error(blocker || "Facebook no mostró el campo para escribir la publicación.");
    }
    if (kind === "page" || !attachments.length) {
      await editor.fill(text);
      await this.attachMedia(attachments, kind);
    } else {
      // Perfil y grupos: al adjuntar, Facebook arma el cuadro con la foto o el video y un campo de texto NUEVO. Lo
      // escrito antes queda en el campo anterior, oculto, y la publicación salía sin texto. Por eso primero va el
      // archivo y después el texto, en el campo que quedó a la vista.
      await this.attachMedia(attachments, kind);
      await this.homePage.waitForTimeout(2_500);
      editor = await this.visibleEditor({ dialogOnly: true, attempts: 8 }) || editor;
      await editor.fill(text);
      // Se comprueba que el texto quedó en el campo visible; si no, se reintenta una vez antes de dar por preparada.
      const snippet = (text.replace(/\s+/g, " ").match(/[\p{L}\p{N}][\p{L}\p{N} ]{5,23}/u) || [""])[0].trim();
      const typed = async () => String(await editor.evaluate((element) => element.innerText || element.value || "").catch(() => "")).replace(/[\s\u00a0\u200b]+/g, " ");
      if (snippet && !(await typed()).includes(snippet)) {
        await this.homePage.waitForTimeout(1_500);
        editor = await this.visibleEditor({ dialogOnly: true, attempts: 4 }) || editor;
        await editor.fill(text);
        if (!(await typed()).includes(snippet)) throw new Error("Facebook no mostró el campo para escribir el texto junto al archivo adjunto.");
      }
    }
    await this.clickVisibleButton(/Siguiente|Next/i);
    await this.homePage.waitForTimeout(1_000);
    this.preparedPost = { text, mediaIds, kind, destinationId, destinationUrl };
    return { prepared: true, url: this.homePage.url(), media: attachments.map(({ id, name, mimeType, size }) => ({ id, name, mimeType, size })) };
  }

  async preparePost(text, media = []) {
    if (this.identitySwitched) await this.ensurePersonalProfile();
    return this.prepareComposer(text, media, "https://www.facebook.com/", "profile", null);
  }

  // Motivo por el que el grupo no permite publicar, leído del propio grupo.
  async groupBlocker() {
    const body = await this.homePage.evaluate(() => (document.querySelector("[role='main']") || document.body)?.innerText?.slice(0, 6000) || "").catch(() => "");
    const rules = [
      [/est[aá] en pausa|paused this group|group is paused/i, "El grupo está en pausa: un administrador desactivó las publicaciones."],
      [/tu solicitud est[aá] pendiente|your request is pending|cancelar solicitud|cancel request/i, "Tu solicitud para unirte todavía está pendiente: no podés publicar hasta que te aprueben."],
      [/solo los administradores (y moderadores )?pueden publicar|only admins (and moderators )?can post/i, "En este grupo solo los administradores pueden publicar."],
      [/^\s*(unirte al grupo|join group)\s*$/im, "La cuenta no es miembro del grupo: primero hay que unirse."],
      [/este contenido no est[aá] disponible|this content isn.t available|no se encontr[oó]/i, "El grupo ya no está disponible o fue eliminado."],
    ];
    return rules.find(([pattern]) => pattern.test(body))?.[1] || null;
  }

  async prepareGroupPost(group, text, media = []) {
    if (this.identitySwitched) await this.ensurePersonalProfile();
    if (!group?.url) throw new Error("El grupo seleccionado no tiene un enlace válido.");
    return this.prepareComposer(text, media, group.url, "group", group.id);
  }

  // Nombres de los botones visibles (para diagnosticar cuando Facebook cambia un rótulo).
  async visibleButtonLabels(limit = 40) {
    const labels = [];
    for (const button of await this.homePage.getByRole("button").all()) {
      if (labels.length >= limit) break;
      if (!(await button.isVisible().catch(() => false))) continue;
      const name = ((await button.getAttribute("aria-label").catch(() => "")) || (await button.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
      if (name && name.length < 40 && !labels.includes(name)) labels.push(name);
    }
    return labels;
  }

  // Botón final de cada editor. Business Suite (páginas) usa "Publicar", "Publish" o "Publicar ahora" según el
  // idioma y la versión, y Facebook mete caracteres invisibles (U+200B y parecidos) en los nombres: se toleran.
  finalButtonPattern(kind) {
    const Z = "[\\s\\u200b\\u200c\\u200d\\u2060\\ufeff]*";
    if (kind === "story") return /Compartir en historia|Share to story/i;
    // Con un video, Business Suite pasa al editor de reels y el botón final es "Compartir".
    if (kind === "página") return new RegExp(`^${Z}(Publicar|Publish|Post|Publicar ahora|Publish now|Compartir|Share|Compartir ahora|Share now)${Z}$`, "i");
    return new RegExp(`^${Z}(Publicar|Post)${Z}$`, "i");
  }

  async clickLowestButton(pattern, { markFinal = false } = {}) {
    let best = null;
    let bestY = -1;
    for (const button of await this.homePage.getByRole("button", { name: pattern }).all()) {
      if (!(await button.isVisible().catch(() => false))) continue;
      const box = await button.boundingBox().catch(() => null);
      if (box && box.y > bestY) { best = button; bestY = box.y; }
    }
    if (!best) return false;
    if (markFinal) this.finalClickAttempted = true;
    await best.click();
    return true;
  }

  async countVisibleButtons(pattern) {
    let count = 0;
    for (const button of await this.homePage.getByRole("button", { name: pattern }).all()) if (await button.isVisible().catch(() => false)) count += 1;
    return count;
  }

  // Captura de lo que ve el Chrome del servidor (para diagnosticar publicaciones que fallan). Guarda la última de cada tipo.
  async debugShot(name) {
    try {
      await mkdir(join(DATA_DIR, "debug"), { recursive: true });
      await this.homePage.screenshot({ path: join(DATA_DIR, "debug", `${name}.jpg`), type: "jpeg", quality: 60, timeout: 10_000 });
    } catch { /* sin captura no pasa nada */ }
  }

  // ¿Sigue abierto el cuadro "Crear publicación" con nuestro texto adentro? Facebook lo cierra cuando acepta la
  // publicación; si sigue ahí con el texto, NO salió (video todavía subiendo, o Facebook mostró un error).
  async composerStillOpen(snippet) {
    return this.homePage.evaluate((needle) => Array.from(document.querySelectorAll("[role='dialog']")).some((dialog) => {
      const box = dialog.getBoundingClientRect();
      if (box.width < 80 || box.height < 80) return false;
      // Es el cuadro para publicar: tiene el botón Publicar y un campo de texto (con nuestro texto, si se conoce).
      const hasButton = Array.from(dialog.querySelectorAll("[role='button'], button")).some((button) => /^[\s\u200b]*(Publicar|Post)[\s\u200b]*$/i.test(button.innerText || button.getAttribute("aria-label") || ""));
      if (!hasButton) return false;
      const clean = (value) => String(value || "").replace(/[\s\u00a0\u200b]+/g, " ");
      return Array.from(dialog.querySelectorAll("[contenteditable='true']")).some((editor) => !needle || clean(editor.innerText).includes(needle));
    }), snippet).catch(() => false);
  }

  // Avisos visibles (alertas, cuadros, estado) y el comienzo de la página: ahí Facebook dice si quedó pendiente o falló.
  async publishNotices() {
    return this.homePage.evaluate(() => {
      const parts = [...document.querySelectorAll("[role='alert'], [role='dialog'], [role='status']")].map((el) => el.innerText || "");
      parts.push(((document.querySelector("[role='main']") || document.body)?.innerText || "").slice(0, 4000));
      return parts.join("\n");
    }).catch(() => "");
  }

  async publishPrepared(kind = "profile") {
    const finalButton = this.finalButtonPattern(kind);
    const prepared = this.preparedPost;
    const hasVideo = (prepared?.mediaIds || []).some((id) => mediaStore.get(id)?.mimeType?.startsWith("video/"));
    // Un tramo de solo letras y números del texto (los emojis y enlaces Facebook los dibuja distinto), para
    // reconocer nuestro cuadro de publicación entre otros cuadros.
    const snippet = (String(prepared?.text || "").replace(/\s+/g, " ").match(/[\p{L}\p{N}][\p{L}\p{N} ]{5,23}/u) || [""])[0].trim();
    // Facebook y Business Suite deshabilitan el botón final mientras suben la foto o el video. Se espera a que esté
    // visible y habilitado antes de apretarlo (hasta 2 min): apretarlo antes no publica nada.
    if (kind !== "story") {
      const started = Date.now();
      const deadline = started + 120_000;
      while (Date.now() < deadline) {
        let ready = false;
        let seen = false;
        for (const button of await this.homePage.getByRole("button", { name: finalButton }).all()) {
          if (!(await button.isVisible().catch(() => false))) continue;
          seen = true;
          const disabled = (await button.getAttribute("aria-disabled").catch(() => null)) === "true" || !(await button.isEnabled().catch(() => true));
          if (!disabled) { ready = true; break; }
        }
        if (ready) break;
        // Sin botón final a la vista no hay nada que esperar: lo resuelve el paso "Siguiente" de más abajo.
        if (!seen && Date.now() - started > 12_000) break;
        await this.homePage.waitForTimeout(1_500);
      }
    }
    // Páginas: "Compartir" aparece también como pestaña del asistente (arriba). Se aprieta el botón que está más abajo
    // en la pantalla, que es el botón final de la barra inferior.
    // markFinal: desde el clic la publicación pudo haber salido; un error posterior NO se reintenta solo (se duplicaría).
    let published = kind === "página" ? await this.clickLowestButton(finalButton, { markFinal: true }) : await this.clickVisibleButton(finalButton, { markFinal: true });
    if (!published) {
      await this.clickVisibleButton(/Siguiente|Next/i);
      await this.homePage.waitForTimeout(1_000);
      published = await this.clickVisibleButton(finalButton, { markFinal: true });
    }
    if (!published) {
      const labels = await this.visibleButtonLabels().catch(() => []);
      console.warn(`[publish] sin botón final (${kind}) en ${this.homePage.url()} · botones: ${labels.join(" | ")}`);
      await this.debugShot(`sin-boton-${kind}`);
      throw new Error(`Facebook no mostró el botón final para ${kind === "story" ? "la historia" : "la publicación"}.${labels.length ? ` Botones visibles: ${labels.slice(0, 12).join(", ")}.` : ""}`);
    }
    await this.homePage.waitForTimeout(2_000);
    this.preparedPost = null;
    // Historia: antes se daba por publicada apenas se apretaba "Compartir en historia", sin comprobar nada (y la url
    // guardada era la del editor). Ahora se espera una señal de que Facebook la aceptó —salió del editor /stories/create
    // o desapareció el botón "Compartir en historia"—. Si a los 30 s sigue en el editor con el botón, no se confirmó:
    // queda "sin confirmar" (no "publicada") para no mentir. No se reintenta solo: el clic ya se apretó (se duplicaría).
    if (kind === "story") {
      let confirmed = false;
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && !confirmed) {
        const left = !/\/stories\/create/.test(this.homePage.url());
        const gone = left ? true : (await this.countVisibleButtons(finalButton).catch(() => 1)) === 0;
        confirmed = left || gone;
        if (!confirmed) await this.homePage.waitForTimeout(1_500);
      }
      await this.debugShot(confirmed ? "historia-despues-de-publicar" : "historia-sin-confirmar");
      if (!confirmed) console.warn(`[publish] historia: Facebook no confirmó la publicación en 30 s (${this.homePage.url()})`);
      return { published: true, unconfirmed: !confirmed, url: this.homePage.url(), kind };
    }

    // Páginas (Business Suite): se espera una señal de que la aceptó —salió del editor, avisó que se publicó o ya no
    // está el botón final— antes de soltar la pestaña. Si no aparece, se guarda una captura para revisar (no se
    // marca como fallida: Business Suite no siempre avisa).
    if (kind === "página") {
      let confirmed = false;
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline && !confirmed) {
        const left = !/\/latest\/(composer|reels_composer)/.test(this.homePage.url());
        // Se lee siempre (también fuera del editor): el freno "Detectamos actividad inusual" aparece en la lista de
        // contenido, después de salir del editor, y antes se tomaba como publicada.
        const notice = await this.publishNotices();
        if (IDENTITY_CHECK_TEXT.test(notice)) {
          await this.debugShot("pagina-identidad");
          console.warn(`[publish] página: Facebook pidió confirmar identidad (${this.homePage.url()})`);
          throw Object.assign(new Error(IDENTITY_CHECK_ERROR), { identityCheck: true, notPublished: true });
        }
        // Lo que muestra Business Suite al aceptar: "Se realizó tu publicación · Crea un anuncio…", "Promociona tu
        // publicación · Ahora que se realizó la publicación…" (encima del editor, que sigue ahí con el botón Compartir)
        // y, con video, "Procesando…". Antes solo se aceptaba "la publicación" y quedaban "sin confirmar".
        const said = /se realiz[oó] (la|tu) publicaci[oó]n|promociona tu publicaci[oó]n|se (public[oó]|comparti[oó]|program[oó])|est[aá] (public[aá]ndose|proces[aá]ndose)|se est[aá] (publicando|procesando|compartiendo)|se publicar[aá] (una vez|cuando)|publicaci[oó]n (creada|compartida|publicada)|reel (publicado|compartido)|now that your post (is|has been) (published|shared)|boost your post|(was|been) (published|shared|scheduled)|is being (published|processed)/i.test(notice);
        const gone = left || said ? true : (await this.countVisibleButtons(finalButton).catch(() => 1)) === 0;
        confirmed = left || said || gone;
        if (!confirmed) await this.homePage.waitForTimeout(1_500);
      }
      // El aviso de identidad puede tardar un instante en aparecer después de salir del editor.
      if (confirmed) {
        await this.homePage.waitForTimeout(2_500);
        if (IDENTITY_CHECK_TEXT.test(await this.publishNotices())) {
          await this.debugShot("pagina-identidad");
          console.warn(`[publish] página: Facebook pidió confirmar identidad (${this.homePage.url()})`);
          throw Object.assign(new Error(IDENTITY_CHECK_ERROR), { identityCheck: true, notPublished: true });
        }
      }
      await this.debugShot(confirmed ? "pagina-despues-de-publicar" : "pagina-sin-confirmar");
      if (!confirmed) console.warn(`[publish] página: Business Suite no confirmó la publicación en 45 s (${this.homePage.url()})`);
      return { published: true, unconfirmed: !confirmed, url: this.homePage.url(), kind };
    }

    // Perfil y grupos: Facebook cierra el cuadro "Crear publicación" cuando la acepta. Con video puede tardar (sube y
    // procesa). Mientras el cuadro siga abierto con nuestro texto, la publicación NO salió: antes se marcaba como
    // publicada a los 2 segundos del clic, saliera o no.
    const deadline = Date.now() + (hasVideo ? 150_000 : 60_000);
    let open = await this.composerStillOpen(snippet);
    let notice = "";
    while (open && Date.now() < deadline) {
      await this.homePage.waitForTimeout(1_500);
      open = await this.composerStillOpen(snippet);
      // Si Facebook ya avisó que frenó al perfil, no hay nada más que esperar.
      if (open && RATE_LIMIT_TEXT.test(await this.publishNotices())) break;
    }
    notice = await this.publishNotices();
    // Grupos con aprobación de publicaciones: Facebook la acepta (cierra el cuadro) pero no se ve hasta que un admin
    // la apruebe. No se marca como "publicada" para no mentir en el calendario: queda "pendiente de aprobación".
    // Solo vale con el cuadro ya cerrado: el aviso puede estar en la página por publicaciones pendientes anteriores.
    if (!open && kind === "grupo" && PENDING_REVIEW_TEXT.test(notice)) {
      await this.debugShot("grupo-pendiente-de-aprobacion");
      return { published: false, pendingReview: true, url: this.homePage.url(), kind };
    }
    if (open && IDENTITY_CHECK_TEXT.test(notice)) {
      await this.debugShot(`identidad-${kind}`);
      throw Object.assign(new Error(IDENTITY_CHECK_ERROR), { identityCheck: true, notPublished: true });
    }
    if (open && RATE_LIMIT_TEXT.test(notice)) {
      await this.debugShot(`limitado-por-facebook-${kind}`);
      console.warn(`[publish] ${kind}: Facebook limitó temporalmente al perfil (protección contra spam) en ${this.homePage.url()}`);
      throw Object.assign(new Error("Facebook limitó temporalmente lo que tu perfil puede publicar (protección contra spam) y no aceptó esta publicación. No es una falla de Niro: hay que esperar a que Facebook levante el límite y bajar el ritmo en grupos ajenos."), { rateLimited: true });
    }
    if (open) {
      await this.debugShot(`sin-confirmar-${kind}`);
      // El motivo que da Facebook, si lo dice (línea corta con aspecto de error).
      const reason = notice.split("\n").map((line) => line.trim()).find((line) => line.length > 12 && line.length < 220
        && /no se pudo|no pudimos|no se puede|no puedes|no pod[eé]s|int[eé]ntalo|vuelve a intentar|volv[eé] a intentar|algo sali[oó] mal|se produjo un (error|problema)|infring|normas|bloque|temporalmente|l[ií]mite|spam|no est[aá] permitid|couldn.t|try again|something went wrong|not allowed/i.test(line)) || "";
      console.warn(`[publish] ${kind}: el cuadro para publicar quedó abierto${reason ? ` · Facebook: ${reason}` : ""} (${this.homePage.url()})`);
      throw new Error(`Facebook no confirmó la publicación${reason ? `: ${reason}` : " (el cuadro para publicar quedó abierto)"}. Revisá en Facebook si salió antes de reintentar.`);
    }
    // El cuadro se cerró. Con video, Facebook sigue subiéndolo en la misma pestaña ("Publicando…"): si la pestaña
    // navega en ese momento (el siguiente envío), la publicación se pierde. Se espera a que termine.
    if (hasVideo) {
      const settle = Date.now() + 90_000;
      await this.homePage.waitForTimeout(4_000);
      while (Date.now() < settle) {
        const posting = await this.homePage.evaluate(() => {
          const visible = (el) => { const box = el.getBoundingClientRect(); return box.width > 0 && box.height > 0; };
          if ([...document.querySelectorAll("[role='progressbar']")].some((el) => visible(el) && el.getAttribute("aria-valuetext") !== "Loading..." && !el.closest("[role='feed'] [role='article']"))) return true;
          return [...document.querySelectorAll("[role='status'], [role='alert'], [aria-live]")].some((el) => visible(el) && /^(publicando|posting|subiendo|uploading)\b/i.test((el.innerText || "").trim()));
        }).catch(() => false);
        if (!posting) break;
        await this.homePage.waitForTimeout(2_000);
      }
      notice = await this.publishNotices();
      if (kind === "grupo" && PENDING_REVIEW_TEXT.test(notice)) {
        await this.debugShot("grupo-pendiente-de-aprobacion");
        return { published: false, pendingReview: true, url: this.homePage.url(), kind };
      }
    }
    await this.debugShot(`despues-de-publicar-${kind}`);
    return { published: true, url: this.homePage.url(), kind };
  }

  async publishPost(text, media = []) {
    await this.preparePost(text, media);
    return this.publishPrepared("perfil");
  }

  // Cuántas publicaciones propias muestra el grupo en "Tu contenido": publicadas y pendientes de aprobación.
  // Se lee en una pestaña aparte para no sacar a la pestaña principal del grupo (puede estar subiendo un video).
  // null si Facebook no lo muestra: en ese caso no se verifica (nunca frena una publicación).
  async groupContentCounts(group) {
    const base = String(group?.url || "").replace(/[?#].*$/, "").replace(/\/+$/, "");
    if (!/^https:\/\/(www\.)?facebook\.com\/groups\/[^/]+$/.test(base)) return null;
    const tab = await this.context.newPage();
    try {
      await tab.goto(`${base}/my_posted_content`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await tab.waitForSelector("a[href*='/my_posted_content']", { state: "attached", timeout: 15_000 });
      await tab.waitForTimeout(1_500);
      const counts = await tab.evaluate(() => {
        const read = (key) => {
          const link = Array.from(document.querySelectorAll(`a[href*='/${key}']`)).find((anchor) => /\d/.test(anchor.innerText || ""));
          const match = link && (link.innerText || "").replace(/\s+/g, " ").match(/(\d[\d.,]*)\s*(publicaci|post)/i);
          return match ? Number(match[1].replace(/[.,]/g, "")) : null;
        };
        return { posted: read("my_posted_content"), pending: read("my_pending_content") };
      });
      return counts.posted === null && counts.pending === null ? null : { posted: counts.posted || 0, pending: counts.pending || 0 };
    } catch {
      return null;
    } finally {
      await tab.close().catch(() => {});
    }
  }

  // Dónde está HOY una publicación nuestra en un grupo: "pending" (esperando que un admin la apruebe), "published"
  // (ya se ve en el grupo) o null (no se encontró en ninguna de las dos listas: rechazada, borrada o Facebook no la
  // mostró). Se busca el comienzo del texto en "Tu contenido → Pendientes" y "→ Publicadas", en una pestaña aparte.
  async groupPostState(group, text) {
    const base = String(group?.url || "").replace(/[?#].*$/, "").replace(/\/+$/, "");
    if (!/^https:\/\/(www\.)?facebook\.com\/groups\/[^/]+$/.test(base)) return { state: null, reason: "sin enlace del grupo" };
    const needle = normalizeForMatch(text).slice(0, 40).trim();
    if (needle.length < 8) return { state: null, reason: "texto muy corto para buscarlo" };
    await this.open();
    const tab = await this.context.newPage();
    const look = async (path) => {
      await tab.goto(`${base}/${path}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await tab.waitForTimeout(3_500);
      for (let round = 0; round < 3; round += 1) {
        const body = await tab.evaluate(() => (document.querySelector("[role='main']") || document.body)?.innerText || "").catch(() => "");
        if (normalizeForMatch(body).includes(needle)) return true;
        await tab.mouse.wheel(0, 2_500).catch(() => {});
        await tab.waitForTimeout(1_500);
      }
      return false;
    };
    try {
      if (await look("my_pending_content")) return { state: "pending" };
      if (await look("my_posted_content")) return { state: "published" };
      return { state: null, reason: "no aparece ni en pendientes ni en publicadas" };
    } catch (error) {
      return { state: null, reason: error.message.split("\n")[0] };
    } finally {
      await tab.close().catch(() => {});
    }
  }

  // Publica en un grupo y COMPRUEBA que Facebook la registró: tiene que subir el contador de publicadas o el de
  // pendientes de aprobación. Antes se daba por publicada con solo apretar el botón, y había grupos donde no
  // quedaba ni publicada ni pendiente.
  async publishGroupPost(group, text, media = []) {
    const hardStop = Date.now() + 290_000;
    const before = await this.groupContentCounts(group).catch(() => null);
    await this.prepareGroupPost(group, text, media);
    const result = await this.publishPrepared("grupo");
    // Facebook lo dijo en pantalla ("Se envió a los administradores del grupo para su aprobación"): es la señal más
    // confiable. Antes el contador de "Tu contenido" la pisaba y quedaba como "Publicada" aunque estuviera esperando
    // la aprobación de un admin (la persona la veía "pendiente" en Facebook y en Niro decía publicada).
    if (result?.pendingReview) return result;
    if (!before) return result;
    const hasVideo = media.some((item) => mediaStore.get(typeof item === "string" ? item : item?.id)?.mimeType?.startsWith("video/"));
    const until = Math.min(hardStop, Date.now() + (hasVideo ? 110_000 : 50_000));
    let after = null;
    for (let attempt = 0; attempt < 8; attempt += 1) {
      after = await this.groupContentCounts(group).catch(() => null);
      if (!after) return result; // Facebook dejó de mostrar el contador: no se puede comprobar.
      if (after.posted > before.posted) return { ...result, published: true, pendingReview: false, verified: true };
      if (after.pending > before.pending) return { published: false, pendingReview: true, verified: true, url: result.url, kind: "grupo" };
      if (Date.now() + 12_000 > until) break;
      await this.homePage.waitForTimeout(12_000);
    }
    await this.debugShot("grupo-no-registrada");
    console.warn(`[publish] grupo ${group.name}: no quedó registrada (publicadas ${before.posted}→${after.posted}, pendientes ${before.pending}→${after.pending})`);
    throw new Error("Facebook no registró la publicación en el grupo: no aparece ni en tus publicadas ni en las pendientes de aprobación. Revisá el grupo antes de reintentar.");
  }

  // Páginas: editor de Meta Business Suite con asset_id = id numérico de la
  // página. Publica como la página sin cambiar la identidad de la sesión.
  async preparePagePost(page, text, media = []) {
    if (!page?.id) throw new Error("La página seleccionada no tiene un identificador válido.");
    if (!/^\d+$/.test(String(page.id))) throw new Error("Actualizá la lista de páginas para obtener su identificador numérico.");
    const opener = async () => {
      await this.openUrl(`https://business.facebook.com/latest/composer/?asset_id=${page.id}`, { fresh: true });
      if (await this.isLoggedOut(this.homePage)) throw new Error("El perfil conectado no tiene una sesión activa.");
      const editor = this.homePage.locator("[contenteditable='true'][role='textbox'], [contenteditable='true']")
        .filter({ hasNot: this.homePage.locator("[aria-label*='coment' i]") });
      // Business Suite puede tardar en cargar páginas con mucha actividad (hasta ~40 s).
      for (let attempt = 0; attempt < 50; attempt += 1) {
        // Avisos de bienvenida de Business Suite que tapan el editor.
        for (const name of [/^OK$/, /^Entendido$/, /^Got it$/]) {
          const button = this.homePage.getByRole("button", { name }).first();
          if (await button.isVisible().catch(() => false)) await button.click().catch(() => {});
        }
        const candidate = editor.first();
        if (await candidate.isVisible().catch(() => false)) {
          const label = await candidate.getAttribute("aria-label") || "";
          if (!/coment|comment|mensaje|message/i.test(label)) {
            // Evita la "publicación cruzada": Business Suite marca por defecto
            // también el Instagram vinculado; Instagram tiene su propio trabajo.
            await instagram.selectOnly(this.homePage, (text) => text === page.name);
            const summary = ((await this.homePage.locator("[role='combobox']").first().innerText().catch(() => "")) || "").replace(/[\s\u200b]+/g, " ").trim();
            if (summary && summary !== page.name) throw new Error(`No pude dejar solo la página ${page.name} en "Publicar en" (quedó: ${summary}).`);
            return candidate;
          }
        }
        await this.homePage.waitForTimeout(750);
      }
      throw new Error(`Business Suite no mostró el editor de ${page.name}. Verificá que la cuenta administre la página.`);
    };
    const result = await this.prepareComposer(text, media, null, "page", page.id, opener);
    await this.finishReelWizard(text);
    return result;
  }

  // Con un video, Business Suite convierte la publicación en un reel: asistente Crear → (Editar) → Compartir
  // con el botón "Siguiente". La descripción ("Agregar descripción del reel") está en el paso Crear y
  // desaparece al avanzar: se escribe antes de cada "Siguiente" (y al final, por si el asistente la pide ahí).
  // Devuelve { reel, captionWritten }.
  async finishReelWizard(text) {
    const page = this.homePage;
    const inReel = async () => page.getByText(/^(Crear reel|Create reel)$/).first().isVisible().catch(() => false);
    for (let i = 0; i < 30 && !(await inReel()); i += 1) {
      // El cambio al editor de reels ocurre unos segundos después de subir el video.
      if (i > 3 && !(await page.getByText(/Subiendo|Uploading|Procesando|Processing/i).first().isVisible().catch(() => false))) break;
      await page.waitForTimeout(1_000);
    }
    if (!(await inReel())) return { reel: false, captionWritten: false };
    const caption = String(text || "").trim();
    const snippet = caption.split(/\r?\n/)[0].slice(0, 20);
    let captionWritten = !snippet;
    const writeCaption = async () => {
      if (captionWritten) return true;
      const editors = await page.locator("[contenteditable='true'][role='textbox'], [contenteditable='true'], textarea").all();
      for (const editor of editors.reverse()) {
        if (!(await editor.isVisible().catch(() => false))) continue;
        const label = (await editor.getAttribute("aria-label").catch(() => "")) || "";
        if (/coment|comment|buscar|search/i.test(label)) continue;
        const read = () => editor.evaluate((el) => el.innerText || el.value || "").catch(() => "");
        if (!(await read()).includes(snippet)) {
          await editor.click().catch(() => {});
          await editor.fill(caption).catch(() => {});
        }
        captionWritten = (await read()).includes(snippet);
        return captionWritten;
      }
      return false;
    };
    for (let step = 0; step < 4; step += 1) {
      // En el primer paso el campo puede tardar unos segundos en aparecer después de subir el video.
      for (let wait = 0; wait < (step === 0 ? 20 : 1) && !(await writeCaption()); wait += 1) await page.waitForTimeout(750);
      const next = page.getByRole("button", { name: /^[\s​]*(Siguiente|Next)[\s​]*$/i }).last();
      if (!(await next.isVisible().catch(() => false))) break;
      // Espera a que el video termine de procesarse (el botón está deshabilitado mientras tanto).
      for (let wait = 0; wait < 60 && !(await next.isEnabled().catch(() => false)); wait += 1) await page.waitForTimeout(1_000);
      await next.click();
      await page.waitForTimeout(2_500);
    }
    await writeCaption();
    return { reel: true, captionWritten };
  }

  async publishPagePost(page, text, media = []) {
    await this.preparePagePost(page, text, media);
    return this.publishPrepared("página");
  }

  async prepareTarget(target, text, media = []) {
    if (target.type === "profile") return this.preparePost(text, media);
    if (target.type === "group") return this.prepareGroupPost(target, text, media);
    if (target.type === "page") return this.preparePagePost(target, text, media);
    throw new Error("Destino de publicación no reconocido.");
  }

  async publishTarget(target, text, media = []) {
    if (target.type === "profile") return this.publishPost(text, media);
    if (target.type === "group") return this.publishGroupPost(target, text, media);
    if (target.type === "page") return this.publishPagePost(target, text, media);
    throw new Error("Destino de publicación no reconocido.");
  }

  // Historias: se usa el creador de /stories/create (texto o foto/video), no el
  // cuadro "¿Qué estás pensando?", que publicaría en el muro.
  async prepareStory(text = "", media = []) {
    if (this.identitySwitched) await this.ensurePersonalProfile();
    const cleanTextValue = String(text || "").trim();
    if (cleanTextValue.length > 500) throw new Error("El texto de una historia no puede superar 500 caracteres.");
    const mediaIds = media.map((item) => typeof item === "string" ? item : item?.id).filter(Boolean);
    const attachments = mediaIds.map((id) => mediaStore.get(id)).filter(Boolean);
    if (attachments.length !== mediaIds.length) throw new Error("Uno de los archivos adjuntos ya no está disponible. Volvé a seleccionarlo.");
    const visual = attachments.find((item) => /^(image|video)\//.test(item.mimeType || ""));
    if (!visual && cleanTextValue.length < 3) throw new Error("Escribí el texto de la historia o adjuntá una foto o video.");
    await this.open();
    await this.homePage.goto("https://www.facebook.com/stories/create", { waitUntil: "domcontentloaded", timeout: 30_000 });
    await this.homePage.bringToFront();
    if (await this.isLoggedOut(this.homePage)) throw new Error("El perfil conectado no tiene una sesión activa.");
    await this.homePage.waitForTimeout(2_500);
    if (visual) {
      const input = this.homePage.locator("input[type='file']").first();
      if (!(await input.count())) throw new Error("Facebook no mostró el selector de fotos para la historia.");
      await input.setInputFiles(visual.path);
      await this.homePage.waitForTimeout(visual.mimeType.startsWith("video/") ? 6_000 : 3_000);
      // La vista previa tiene que mostrar la foto o el video antes de compartir: con la vista previa vacía, el clic
      // en "Compartir en historia" no publicaba nada (quedaba "sin confirmar"). Se espera hasta ~40 s. Si no se
      // reconoce la vista previa se sigue igual (Facebook puede dibujarla de otra forma): la confirmación posterior
      // decide si salió o queda "sin confirmar".
      const previewReady = async () => this.homePage.evaluate(() => Array.from(document.querySelectorAll("img, canvas, video, [style*='background-image']")).some((el) => {
        const box = el.getBoundingClientRect();
        if (box.width < 180 || box.height < 180) return false; // fotos de perfil y miniaturas
        if (el.tagName === "IMG") return el.complete && el.naturalWidth > 0;
        if (el.tagName === "VIDEO") return el.readyState >= 1;
        return true;
      })).catch(() => true);
      const previewDeadline = Date.now() + (visual.mimeType.startsWith("video/") ? 60_000 : 40_000);
      while (!(await previewReady()) && Date.now() < previewDeadline) await this.homePage.waitForTimeout(1_500);
      if (!(await previewReady())) {
        await this.debugShot("historia-sin-vista-previa");
        console.warn("[publish] historia: no se reconoció la vista previa de la foto/video; se intenta igual");
      }
      if (cleanTextValue) {
        await this.clickVisibleButton(/Agregar texto|Add text/i);
        await this.homePage.waitForTimeout(800);
        const editor = await this.visibleEditor();
        if (editor) await editor.fill(cleanTextValue);
      }
    } else {
      const textStory = this.homePage.getByRole("button", { name: /Crear una historia de texto|Create a text story/i }).first();
      if (!(await textStory.count())) throw new Error("Facebook no mostró la opción de historia de texto.");
      await textStory.click();
      await this.homePage.waitForTimeout(1_500);
      const editor = await this.visibleEditor();
      if (!editor) throw new Error("Facebook no mostró el campo de texto de la historia.");
      await editor.fill(cleanTextValue);
    }
    await this.homePage.waitForTimeout(800);
    this.preparedPost = { text: cleanTextValue, mediaIds, kind: "story", destinationId: "story", destinationUrl: "https://www.facebook.com/stories/create" };
    return { prepared: true, url: this.homePage.url(), media: attachments.map(({ id, name, mimeType, size }) => ({ id, name, mimeType, size })) };
  }

  async publishStory(text, media = []) {
    await this.prepareStory(text, media);
    return this.publishPrepared("story");
  }

  async prepareReply(event, text) {
    if (!event?.url) throw new Error("Este aviso no tiene un enlace de origen.");
    if ((!text || text.trim().length < 1) && !event._replyHasMedia) throw new Error("Escribí una respuesta antes de continuar.");
    if (text.length > 2_000) throw new Error("La respuesta no puede superar 2.000 caracteres.");
    // Chats: se abren dentro de facebook.com/messages (messenger.com redirige, carga más lento y en el
    // servidor a veces falla con ERR_QUIC). Comentarios: el enlace original del aviso.
    const chat = isChatEvent(event);
    const targetUrl = chat ? chatUrlOf(event.url) : event.url;
    await this.openUrl(targetUrl);
    if (await this.isLoggedOut(this.homePage)) throw new Error("El perfil conectado no tiene una sesión activa.");
    const editor = this.homePage.locator(
      "[contenteditable='true'][role='textbox'], [contenteditable='true'], textarea"
    ).last();
    // Se espera a que aparezca el campo
    await editor.waitFor({ state: "visible", timeout: 15_000 }).catch(() => {});
    // Messenger pide el PIN de los chats cifrados la primera vez en cada navegador: tapa el campo y la
    // respuesta no se puede escribir. Se avisa claro (el PIN es de la persona: no se guarda ni se omite).
    if (chat && await this.homePage.getByText(/Ingresa tu PIN|Introduce tu PIN|Enter your PIN|restaurar los chats|restore your chats/i).first().isVisible().catch(() => false)) {
      await this.homePage.keyboard.press("Escape").catch(() => {});
      throw new Error("Messenger pide el PIN de tus chats en el servidor. Ingresalo una sola vez: Datos y conexión → Abrir Facebook → botón «Chats (PIN)».");
    }
    // Comentarios y menciones: se responde AL comentario de la persona (botón "Responder" de ese comentario),
    // no en el cuadro general de la publicación. Si no se encuentra el comentario, se usa el cuadro general.
    const commentId = chat ? null : commentIdOf(event.url);
    if (commentId) {
      const clicked = await this.homePage.evaluate((id) => {
        const selector = "[aria-label^='Comentario de'], [aria-label^='Respuesta de'], [aria-label^='Comment by'], [aria-label^='Reply by']";
        const target = Array.from(document.querySelectorAll(selector)).find((el) => Array.from(el.querySelectorAll("a[href*='comment_id']")).some((a) => a.href.includes(id)));
        if (!target) return false;
        const button = Array.from(target.querySelectorAll("[role='button'], button")).find((el) => /^(responder|reply)$/i.test((el.innerText || el.getAttribute("aria-label") || "").trim()));
        if (!button) return false;
        target.scrollIntoView({ block: "center" });
        button.click();
        return true;
      }, commentId).catch(() => false);
      if (clicked) {
        await this.homePage.waitForTimeout(1_200);
        const focused = this.homePage.locator("[contenteditable='true']:focus, textarea:focus").first();
        if (await focused.count()) {
          if (text.trim()) await focused.fill(text.trim());
          return { prepared: true, source: event.source, url: this.homePage.url(), replyTo: "comment" };
        }
      }
    }
    if (!(await editor.count())) throw new Error("No encontré el campo de respuesta en este hilo.");
    if (text.trim()) await editor.fill(text.trim());
    else await editor.click().catch(() => {});
    return { prepared: true, source: event.source, url: this.homePage.url(), replyTo: chat ? "chat" : commentId ? "post" : "thread" };
  }

  async replyToEvent(event, text, attachments = []) {
    event._replyHasMedia = attachments.length > 0;
    let prepared;
    try { prepared = await this.prepareReply(event, text || ""); } finally { delete event._replyHasMedia; }
    if (attachments.length) await this.attachReplyMedia(attachments, prepared.replyTo === "comment" ? "comment" : "chat");
    if (prepared.replyTo === "chat") {
      // Messenger: Enter en el cuadro de mensaje envía el texto y las fotos juntos.
      const box = this.homePage.locator("[contenteditable='true'][role='textbox']").last();
      await box.click().catch(() => {});
      await box.press("Enter");
      await this.homePage.waitForTimeout(attachments.length ? 2_500 : 800);
      return { sent: true, source: event.source, url: this.homePage.url(), replyTo: "chat" };
    }
    if (prepared.replyTo === "comment") {
      const focused = this.homePage.locator("[contenteditable='true']:focus, textarea:focus").first();
      if (await focused.count()) {
        await focused.press("Enter");
        await this.homePage.waitForTimeout(800);
        return { sent: true, source: event.source, url: this.homePage.url(), replyTo: "comment" };
      }
    }
    const sendButton = this.homePage.getByRole("button", { name: /Enviar|Send|Comentar|Comment|Publicar|Post/i });
    if (await sendButton.count()) {
      await sendButton.last().click();
    } else {
      const editor = this.homePage.locator(
        "[contenteditable='true'][role='textbox'], [contenteditable='true'], textarea"
      ).last();
      if (!(await editor.count())) throw new Error("No encontré el botón para enviar la respuesta.");
      await editor.press("Enter");
    }
    await this.homePage.waitForTimeout(400);
    return { sent: true, source: event.source, url: this.homePage.url() };
  }

  // Además deja registrado el último resultado: es lo que muestra la tarjeta "Conexiones" (sesión iniciada o no).
  async isLoggedOut(page) {
    const loggedOut = await this.detectLoggedOut(page);
    // Solo cuenta facebook.com: messenger.com tiene su propio inicio de sesión y daría falsos "desconectado".
    if (/facebook\.com/i.test(page.url())) this.sessionCheck = { loggedOut, at: new Date().toISOString() };
    return loggedOut;
  }

  async detectLoggedOut(page) {
    const url = page.url().toLowerCase();
    if (url.includes("login") || url.includes("checkpoint")) return true;
    return page.evaluate(() => {
      const visible = (element) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      };
      const loginFields = Array.from(document.querySelectorAll("input[name='email'], input[name='pass'], input[type='password']")).some(visible);
      if (loginFields) return true;
      const labels = Array.from(document.querySelectorAll("button, a, [role='button']"))
        .filter(visible)
        .map((element) => (element.innerText || element.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim());
      return labels.some((label) => /^(iniciar sesión|iniciar sesion|log in|log into facebook|crear cuenta nueva|create new account)$/i.test(label));
    }).catch(() => false);
  }

  async waitForContent(page) {
    await page.waitForTimeout(2_000);
  }

  async waitForFacebookReady(page, timeout = 25_000) {
    const attempts = Math.ceil(timeout / 1_000);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const bodyLength = await page.evaluate(() => (document.body?.innerText || "").length).catch(() => 0);
      if (bodyLength > 200) return;
      await page.waitForTimeout(1_000);
    }
    throw new Error("Facebook todavía no terminó de cargar en el perfil conectado.");
  }

  async scrollAndCollectLinks(page, selector, maxRounds = 40) {
    const seen = new Map();
    let unchangedRounds = 0;
    for (let round = 0; round < maxRounds; round += 1) {
      if (this.cancelRequested) break;
      const rows = await page.locator(selector).evaluateAll((elements) => elements.map((element) => ({
        url: element.href || element.getAttribute("href") || "",
        text: element.innerText || "",
        ariaLabel: element.getAttribute("aria-label") || "",
        title: element.getAttribute("title") || "",
        image: (() => {
          const node = element.querySelector("img, svg image");
          return node ? node.getAttribute("xlink:href") || node.getAttribute("href") || node.src || "" : "";
        })(),
      })));
      const before = seen.size;
      for (const row of rows) {
        if (!row.url) continue;
        const key = row.url.split("#")[0];
        const existing = seen.get(key);
        // Facebook repite el enlace (foto y nombre): se combinan ambos.
        if (!existing) seen.set(key, row);
        else {
          if (!existing.image && row.image) existing.image = row.image;
          if (!existing.text.trim() && row.text.trim()) existing.text = row.text;
        }
      }
      const metrics = await page.evaluate(() => {
        const roots = [
          document.scrollingElement,
          document.querySelector("main"),
          document.querySelector("[role='main']"),
          document.querySelector("nav"),
          document.querySelector("[role='navigation']"),
          document.querySelector("[role='list']"),
          ...Array.from(document.querySelectorAll("div")),
        ].filter(Boolean);
        const scrollables = roots.filter((element, index) => roots.indexOf(element) === index && element.scrollHeight - element.clientHeight > 80);
        let moved = false;
        let atEnd = true;
        for (const element of scrollables.slice(0, 30)) {
          const previous = element.scrollTop;
          const next = Math.min(element.scrollHeight - element.clientHeight, previous + Math.max(450, element.clientHeight * 0.85));
          if (next > previous + 2) moved = true;
          element.scrollTop = next;
          if (element.scrollTop < element.scrollHeight - element.clientHeight - 4) atEnd = false;
        }
        const documentScroller = document.scrollingElement;
        if (documentScroller && documentScroller.scrollHeight > documentScroller.clientHeight) {
          const previous = documentScroller.scrollTop;
          window.scrollTo(0, documentScroller.scrollHeight);
          if (documentScroller.scrollTop > previous + 2) moved = true;
          if (documentScroller.scrollTop < documentScroller.scrollHeight - documentScroller.clientHeight - 4) atEnd = false;
        }
        return { moved, atEnd, scrollableCount: scrollables.length };
      }).catch(() => ({ moved: false, atEnd: true, scrollableCount: 0 }));
      unchangedRounds = seen.size === before ? unchangedRounds + 1 : 0;
      await page.waitForTimeout(700);
      if (!metrics.moved && unchangedRounds >= 2) break;
      if (metrics.atEnd && unchangedRounds >= 3) break;
    }
    return [...seen.values()];
  }

  async collectMessengerThreads(page) {
    // La lista de chats aparece varios segundos después de abrir Messenger: se espera (hasta 15 s) en vez de leer vacío.
    await page.waitForSelector("a[href*='/messages/'], a[href*='/t/']", { state: "attached", timeout: 15_000 }).catch(() => {});
    const rows = await this.scrollAndCollectLinks(page, "a[href*='/messages/'], a[href*='/t/']", 50);
    console.log(`[scan/messenger] url=${page.url()} title=${await page.title()} candidates=${rows.length}`);
    const chats = [];
    const seen = new Set();
    for (const row of rows) {
      const url = normalizedLink(row.url, page.url(), ["messenger.com", "www.messenger.com", "facebook.com", "www.facebook.com"]);
      const id = url ? chatIdFromUrl(url) : null;
      if (!url || !id || seen.has(id)) continue;
      const rawText = String(row.text || row.ariaLabel || row.title || "");
      const raw = cleanText(rawText);
      if (!raw) continue;
      // Separar antes de limpiar: cleanText colapsa los saltos de línea que dividen nombre y vista previa.
      // "Activo ahora", "Activa hace 5 min"… son el estado de conexión, no el nombre ni el mensaje.
      const parts = rawText.split(/\n+|\s{2,}/).map((part) => cleanText(part)).filter((part) => part && !PRESENCE_LABEL.test(part));
      const name = (parts[0] || id).slice(0, 200);
      const preview = cleanText(parts.slice(1).join(" ") || raw, 2_000);
      const unreadMatch = raw.match(/(\d+)\s+(?:no\s+le[ií]dos?|unread)/i);
      seen.add(id);
      chats.push({
        id,
        externalId: id,
        name,
        preview,
        unreadCount: unreadMatch ? Number(unreadMatch[1]) : 0,
        url,
        kind: /e2ee/i.test(url) ? "encrypted" : "standard",
        avatarUrl: await this.cacheImage(row.image, `chat-${id}`),
        observedAt: now(),
      });
      if (chats.length >= MAX_CHATS) break;
    }
    return chats;
  }

  // Detalle de un aviso de Facebook: abre el enlace en una pestaña aparte y lee el comentario de la persona
  // (texto con sus emojis, sticker, foto o GIF), el hilo y el texto de la publicación.
  async readEventDetail(url, commentId = null, actorName = null) {
    await this.open();
    const page = await this.context.newPage();
    try {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
      if (await this.isLoggedOut(page)) throw new Error("La sesión de Facebook no está activa.");
      await page.waitForSelector("[aria-label^='Comentario de'], [aria-label^='Respuesta de'], [aria-label^='Comment by'], [aria-label^='Reply by'], [role='article']", { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1_500);
      // Respuestas plegadas ("Ver 2 respuestas") y textos cortados ("Ver más"): se despliegan antes de leer.
      for (let round = 0; round < 2; round += 1) {
        const clicked = await page.evaluate(() => {
          let count = 0;
          for (const el of document.querySelectorAll("[role='button'], div[role='button'] span")) {
            const label = (el.innerText || "").trim();
            if (/^(ver (\d+ |todas las )?respuestas?|ver \d+ respuestas? más|view (\d+ |all )?repl(y|ies)|ver más|see more)$/i.test(label) && count < 8) {
              (el.closest("[role='button']") || el).click();
              count += 1;
            }
          }
          return count;
        }).catch(() => 0);
        if (!clicked) break;
        await page.waitForTimeout(1_800);
      }
      return await page.evaluate(({ commentId, actorName }) => {
        const compact = (value) => String(value || "").replace(/\s+/g, " ").trim();
        // innerText no incluye los emojis que Facebook dibuja como <img alt="😀">: se recorre el texto a mano.
        const richText = (node) => {
          let out = "";
          const walk = (el) => {
            for (const child of el.childNodes) {
              if (child.nodeType === 3) out += child.textContent;
              else if (child.nodeType === 1) {
                if (child.tagName === "IMG" && child.alt && child.alt.length <= 8) out += child.alt;
                else if (child.tagName === "BR") out += "\n";
                else walk(child);
              }
            }
          };
          walk(node);
          return out.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
        };
        const selector = "[aria-label^='Comentario de'], [aria-label^='Respuesta de'], [aria-label^='Comment by'], [aria-label^='Reply by']";
        const parse = (element) => {
          const label = element.getAttribute("aria-label") || "";
          const author = compact(label.replace(/^(Comentario de|Respuesta de|Comment by|Reply by)\s+/i, "").replace(/\s+(al comentario de|a la respuesta de|to\s.+?'s (comment|reply)).*$/i, "").replace(/\s+(hace|\d+\s|a las|el |yesterday|ayer).*$/i, ""));
          const bodies = Array.from(element.querySelectorAll("div[dir='auto']"))
            .filter((node) => !node.closest("a[role='link'] h3, h3"))
            .map((node) => richText(node)).filter(Boolean);
          const text = bodies.filter((body) => body !== author && !/^(me gusta|responder|compartir|like|reply|share|editado|edited)$/i.test(body))
            .filter((body, index, all) => all.indexOf(body) === index).join("\n").slice(0, 2_000);
          const media = [];
          for (const img of element.querySelectorAll("img")) {
            const src = img.currentSrc || img.src || "";
            const rect = img.getBoundingClientRect();
            if (!/^https:/.test(src) || rect.width < 48) continue; // avatares chicos y emojis quedan afuera
            const alt = img.getAttribute("alt") || "";
            media.push({ type: /sticker/i.test(alt + " " + (img.closest("[aria-label]")?.getAttribute("aria-label") || "")) ? "sticker" : /gif/i.test(src + alt) ? "gif" : "image", url: src, alt: alt.slice(0, 120) });
          }
          if (element.querySelector("video")) media.push({ type: "gif", url: element.querySelector("video").poster || "", alt: "GIF o video" });
          const avatar = element.querySelector("svg image, img");
          const links = Array.from(element.querySelectorAll("a[href*='comment_id']")).map((anchor) => anchor.href);
          // Id propio del comentario: el de sus enlaces, sin contar los de una respuesta dibujada adentro.
          const ids = Array.from(element.querySelectorAll("a[href*='comment_id']")).filter((anchor) => anchor.closest(selector) === element)
            .map((anchor) => { try { const params = new URL(anchor.href, location.href).searchParams; return params.get("reply_comment_id") || params.get("comment_id"); } catch { return null; } }).filter(Boolean);
          return { author, text, media: media.slice(0, 4), avatar: avatar ? avatar.getAttribute("xlink:href") || avatar.src : null, links, ids };
        };
        const parsed = Array.from(document.querySelectorAll(selector)).map(parse);
        // Por el id del comentario; si Facebook lo cambió en los enlaces, por el nombre de quien comentó (el más reciente).
        const norm = (v) => compact(v).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        const byId = commentId ? parsed.find((item) => item.ids.includes(commentId)) || parsed.find((item) => item.links.some((href) => href.includes(commentId))) : null;
        const byName = actorName ? parsed.filter((item) => item.author && norm(item.author).startsWith(norm(actorName))).pop() : null;
        const target = byId || byName || null;
        const message = document.querySelector("[data-ad-rendering-role='story_message'], [data-ad-preview='message'], [data-ad-comet-preview='message']");
        const scope = document.querySelector("[role='complementary']") || document.querySelector("[role='dialog']") || document;
        const owner = compact(scope.querySelector("h2 a, h3 a, strong a, h2, h3")?.innerText || "");
        let postText = message ? richText(message) : "";
        if (!postText) {
          const firstComment = scope.querySelector(selector);
          const noise = /(estás comentando como|commenting as|view post)|^(ver publicación|promocionar publicación|más relevantes|me gusta|comentar|compartir|responder|seguir|follow)$/i;
          const nodes = Array.from(scope.querySelectorAll("div[dir='auto']"))
            .filter((node) => (!firstComment || !firstComment.contains(node)) && !node.closest("a, [role='button']" ) && !node.closest(selector))
            .filter((node) => { const value = compact(node.innerText); return value.length > 2 && !noise.test(value) && value !== owner; });
          postText = [...new Set(nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node))).map((node) => richText(node)))].join("\n").slice(0, 2_000);
        }
        return {
          target,
          thread: parsed.slice(0, 10).map(({ author, text }) => ({ author, text: (text || "").slice(0, 400) })),
          post: { text: (postText || "").slice(0, 2_000), owner },
          url: location.href,
          sponsored: /^(publicidad|patrocinado|sponsored)/i.test(owner),
        };
      }, { commentId, actorName });
    } finally {
      await page.close().catch(() => {});
    }
  }

  // Últimos mensajes de un chat (Messenger o Marketplace) para verlo como conversación en la bandeja.
  async readChatThread(url) {
    await this.open();
    const page = await this.context.newPage();
    try {
      await page.goto(chatUrlOf(url), { waitUntil: "domcontentloaded", timeout: 45_000 });
      if (await this.isLoggedOut(page)) throw new Error("La sesión de Facebook no está activa.");
      await page.waitForSelector("[aria-roledescription][aria-label]", { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1_200);
      if (await page.getByText(/Ingresa tu PIN|Introduce tu PIN|Enter your PIN|restaurar los chats|restore your chats/i).first().isVisible().catch(() => false)) {
        throw new Error("Messenger pide el PIN de tus chats en el servidor. Ingresalo una vez: Datos y conexión → Abrir Facebook → «Chats (PIN)».");
      }
      // Cada mensaje tiene un rótulo "A las 12:46 am, Nombre: texto". En Marketplace el nombre viene vacío
      // ("A las 12:46 am, : ¿Sigue disponible?"): se usa el nombre del chat. Los avisos del sistema se descartan.
      const rows = await page.evaluate(() => {
        const title = (document.querySelector("[role='main'] h2, [role='main'] h1")?.innerText || "").split("·")[0].trim();
        const system = /^(.+ inició este chat|.+ started this chat|.+ está esperando tu respuesta|.+ is waiting for your response)\.?$/i;
        const out = [];
        const seen = new Set();
        for (const el of document.querySelectorAll("[aria-roledescription][aria-label]")) {
          const label = el.getAttribute("aria-label") || "";
          // La hora puede venir sola ("9:15 am"), con el día ("sábado 17:43") o con la fecha completa. Antes hacía
          // falta algún texto delante de la hora, y los mensajes de la 1:00 a las 9:59 de hoy no se leían.
          const m = label.match(/^(?:A las|At)\s+((?:.*?\s)?\d{1,2}:\d{2}(?:\s*[ap]\.?\s?m\.?)?),\s*(.*?):\s([\s\S]*)$/i);
          if (!m || seen.has(label)) continue;
          seen.add(label);
          const text = m[3].trim();
          if (!text || system.test(text)) continue;
          const sender = m[2].trim();
          const fromMe = /^(tú|tu|you)$/i.test(sender);
          out.push({ sender: fromMe ? "Tú" : sender || title || "", text, timestamp: m[1].trim(), fromMe });
        }
        return out;
      }).catch(() => []);
      return rows.slice(-30);
    } finally {
      await page.close().catch(() => {});
    }
  }

  // Adjunta fotos/videos a la respuesta: en el chat usa el selector del cuadro de mensaje; en un comentario, el de
  // la caja de respuesta que quedó abierta.
  async attachReplyMedia(attachments, scope = "chat") {
    if (!attachments.length) return;
    const paths = attachments.map((item) => item.path);
    const page = this.homePage;
    const scoped = scope === "comment"
      ? page.locator("form:has([contenteditable='true']:focus) input[type='file']")
      : null;
    if (scoped && await scoped.count()) { await scoped.first().setInputFiles(paths); }
    else {
      const inputs = await page.locator("input[type='file']").all();
      if (!inputs.length) throw new Error("Facebook no mostró el selector para adjuntar la imagen.");
      await inputs[inputs.length - 1].setInputFiles(paths);
    }
    await page.waitForTimeout(2_500);
  }

  async extractMessageRows(page) {
    return page.evaluate(() => {
      const rows = [];
      const seen = new Set();
      for (const element of document.querySelectorAll("[aria-roledescription][aria-label]")) {
        const label = element.getAttribute("aria-label") || "";
        const match = label.match(/^(?:A las|At)\s+((?:.*?\s)?\d{1,2}:\d{2}(?:\s*[ap]\.?\s?m\.?)?),\s+(.+?):\s([\s\S]*)$/i);
        if (!match || seen.has(label)) continue;
        seen.add(label);
        rows.push({ marker: label.slice(0, 300), timestamp: match[1].trim(), sender: match[2].trim(), text: match[3].trim() });
      }
      return rows;
    }).catch(() => []);
  }

  async collectChatMessages(page, chat) {
    await page.goto(chat.url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await this.waitForContent(page);
    if (await this.isLoggedOut(page)) throw new Error("La sesión de Messenger no está activa.");
    await page.waitForSelector("[aria-roledescription][aria-label]", { timeout: 10_000 }).catch(() => {});
    await page.waitForTimeout(1_000);
    const messages = new Map();
    let unchangedRounds = 0;
    for (let round = 0; round < MAX_CHAT_HISTORY_PAGES; round += 1) {
      if (this.cancelRequested) break;
      const rows = await this.extractMessageRows(page);
      const before = messages.size;
      rows.forEach((row) => {
        const externalId = `${chat.id}:${row.marker || `${row.timestamp || ""}:${row.text.slice(0, 240)}`}`;
        messages.set(externalId, {
          id: externalId,
          externalId,
          chatId: chat.id,
          text: row.text,
          sender: row.sender || null,
          fromMe: /^(tú|you)$/i.test(row.sender || ""),
          timestamp: row.timestamp || null,
          sentAt: parseMessengerDate(row.timestamp),
          url: page.url(),
          observedAt: now(),
        });
      });
      const scroll = await page.evaluate(() => {
        // Contenedor desplazable más cercano a las burbujas de mensajes.
        let target = document.querySelector("[aria-roledescription][aria-label]")?.parentElement || null;
        while (target && !(target.scrollHeight - target.clientHeight > 40 && /auto|scroll/.test(getComputedStyle(target).overflowY))) target = target.parentElement;
        if (!target) {
          const previous = document.scrollingElement?.scrollTop || 0;
          window.scrollBy(0, -Math.max(500, window.innerHeight * 0.85));
          return { atTop: (document.scrollingElement?.scrollTop || 0) <= 4, moved: previous - (document.scrollingElement?.scrollTop || 0) > 2 };
        }
        const previous = target.scrollTop;
        target.scrollTop = Math.max(0, previous - Math.max(500, target.clientHeight * 0.85));
        return { atTop: target.scrollTop <= 4, moved: previous - target.scrollTop > 2 };
      }).catch(() => ({ atTop: true, moved: false }));
      unchangedRounds = messages.size === before ? unchangedRounds + 1 : 0;
      await page.waitForTimeout(1_200);
      if ((scroll.atTop && unchangedRounds >= 2) || (!scroll.moved && unchangedRounds >= 3)) break;
    }
    // Al desplazarse hacia arriba llegan primero los recientes: se ordena por fecha.
    const fullMessages = [...messages.values()]
      .sort((x, y) => String(x.sentAt || "").localeCompare(String(y.sentAt || "")))
      .slice(-MAX_CHAT_MESSAGES);
    const latest = fullMessages.at(-1);
    return {
      chat: {
        ...chat,
        messageCount: fullMessages.length,
        lastMessage: latest?.text || chat.preview,
        lastMessageAt: latest?.sentAt || latest?.timestamp || null,
        syncedAt: now(),
      },
      messages: fullMessages,
    };
  }

  async collectMessenger(page, { deep = false } = {}) {
    const chats = await this.collectMessengerThreads(page);
    const messages = [];
    if (deep) {
      for (let index = 0; index < chats.length; index += 1) {
        if (this.cancelRequested) break;
        try {
          const detail = await this.collectChatMessages(page, chats[index]);
          chats[index] = detail.chat;
          messages.push(...detail.messages);
        } catch (error) {
          chats[index] = { ...chats[index], syncError: error.message, syncedAt: now() };
          console.warn(`[scan/messenger] no se pudo sincronizar ${chats[index].id}: ${error.message}`);
        }
      }
    }
    return {
      chats,
      messages,
      events: chats.map((chat) => ({
        source: "messenger",
        externalId: `${chat.id}:${chat.lastMessage || chat.preview || chat.name}`,
        text: cleanText([chat.name, chat.lastMessage || chat.preview, chat.unreadCount ? `${chat.unreadCount} no leídos` : ""].filter(Boolean).join(" · ")),
        url: chat.url,
        chatId: chat.id,
        avatarUrl: chat.avatarUrl || null,
      })),
    };
  }

  async collectNotifications(page) {
    // Igual que en Messenger: los avisos cargan después que la página. Sin esta espera casi siempre se leían 0
    // y los comentarios nuevos no llegaban ni a la bandeja ni a las respuestas con IA.
    await page.waitForSelector("a[href*='notif_id']", { state: "attached", timeout: 15_000 }).catch(() => {});
    for (let round = 0; round < 4; round += 1) {
      await page.evaluate(() => window.scrollBy(0, window.innerHeight)).catch(() => {});
      await page.waitForTimeout(900);
    }
    const rows = await page.evaluate(() => Array.from(document.querySelectorAll("a[href*='notif_id']")).map((anchor) => {
      const image = anchor.querySelector("img, svg image");
      // Íconos chicos del aviso (la insignia de la reacción, por ejemplo), para identificar el tipo de reacción.
      const icons = Array.from(anchor.querySelectorAll("img, svg image, i[style*='background-image']")).slice(1, 5).map((el) => ({
        src: String(el.getAttribute("xlink:href") || el.getAttribute("href") || el.src || (el.style && el.style.backgroundImage) || "").slice(0, 300),
        alt: String(el.getAttribute("alt") || el.getAttribute("aria-label") || "").slice(0, 60),
        w: Math.round(el.getBoundingClientRect().width),
      }));
      return {
        url: anchor.href,
        text: anchor.innerText || anchor.getAttribute("aria-label") || "",
        image: image ? image.getAttribute("xlink:href") || image.getAttribute("href") || image.src || "" : "",
        icons,
      };
    })).catch(() => []);
    console.log(`[scan/notifications] url=${page.url()} candidates=${rows.length}`);
    const result = [];
    const seen = new Set();
    for (const row of rows) {
      let notifId = null;
      try { notifId = new URL(row.url).searchParams.get("notif_id"); } catch { notifId = null; }
      const lines = row.text.split("\n").map((line) => line.trim()).filter(Boolean)
        .filter((line) => !/^(no leída|unread|nueva|new)$/i.test(line));
      const timeLabel = lines.length > 1 && /^(\d+\s*(s|min|h|d|sem|m|a)|ayer|yesterday|hace|justo ahora|just now)/i.test(lines.at(-1)) ? lines.pop() : null;
      const text = cleanText(lines.join(" "), 1_000);
      if (!text) continue;
      const externalId = notifId || `${row.url}::${text.slice(0, 160)}`;
      if (seen.has(externalId)) continue;
      seen.add(externalId);
      const avatarUrl = await this.cacheImage(row.image, `notif-${createHash("sha1").update(externalId).digest("hex").slice(0, 20)}`);
      result.push({ source: "facebook_notification", externalId, text, url: row.url, timeLabel, avatarUrl, unreadOnFacebook: /no leída|unread/i.test(row.text), icons: row.icons || [] });
    }
    return result;
  }

  // Guarda una imagen de Facebook en disco: las URLs del CDN caducan a los pocos días.
  async cacheImage(sourceUrl, key, { refresh = false } = {}) {
    const base = key.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
    if (!refresh) {
      const cached = [".jpg", ".png", ".webp"].map((extension) => base + extension).find((file) => existsSync(join(IMAGE_DIR, file)));
      if (cached) return `${BASE_PATH}/api/images/${cached}`;
    }
    if (!sourceUrl || !/^https:\/\//.test(sourceUrl)) return null;
    try {
      const response = await this.context.request.get(sourceUrl, { timeout: 20_000 });
      if (!response.ok()) return null;
      const type = response.headers()["content-type"] || "image/jpeg";
      const extension = type.includes("png") ? ".png" : type.includes("webp") ? ".webp" : ".jpg";
      const file = `${base}${extension}`;
      await mkdir(IMAGE_DIR, { recursive: true });
      await writeFile(join(IMAGE_DIR, file), await response.body());
      return `${BASE_PATH}/api/images/${file}`;
    } catch (error) {
      console.warn(`[images] no se pudo guardar ${key}: ${error.message}`);
      return null;
    }
  }

  async collectProfile() {
    await this.openUrl("https://www.facebook.com/me");
    await this.waitForFacebookReady(this.page);
    if (await this.isLoggedOut(this.page)) throw new Error("El perfil conectado no tiene una sesión activa.");
    await this.page.waitForTimeout(2_000);
    const profile = await this.page.evaluate(() => {
      const main = document.querySelector("[role='main']") || document.body;
      const lines = (main.innerText || "").split("\n").map((line) => line.trim()).filter(Boolean);
      // El nombre es la línea anterior al contador de seguidores/amigos.
      const statsIndex = lines.findIndex((line) => /seguidores|seguidos|amigos|followers|following|friends/i.test(line) && line.length < 120);
      const heading = document.querySelector("[role='main'] h1")?.innerText?.trim();
      const imageFor = (pattern) => {
        const holder = Array.from(document.querySelectorAll("[aria-label]")).find((element) => pattern.test(element.getAttribute("aria-label") || "") && element.querySelector("image, img"));
        const image = holder?.querySelector("image, img");
        return image ? image.getAttribute("xlink:href") || image.getAttribute("href") || image.src : null;
      };
      const largestAvatar = Array.from(main.querySelectorAll("svg image"))
        .map((image) => ({ src: image.getAttribute("xlink:href") || "", size: image.getBoundingClientRect().width }))
        .filter((image) => /t39\.30808-1/.test(image.src) && image.size >= 100)
        .sort((a, b) => b.size - a.size)[0]?.src || null;
      return {
        canonical: document.querySelector("link[rel='canonical']")?.href || location.href,
        name: heading || (statsIndex > 0 ? lines[statsIndex - 1] : "") || document.querySelector("meta[property='og:title']")?.content || "",
        stats: statsIndex >= 0 ? lines[statsIndex] : null,
        avatar: imageFor(/acciones de foto del perfil|profile picture actions|foto del perfil/i) || largestAvatar || document.querySelector("meta[property='og:image']")?.content || null,
        cover: imageFor(/foto de portada|cover photo/i),
        details: lines.slice(Math.max(0, statsIndex + 1), statsIndex + 14)
          .filter((line) => !/^(panel|editar|más|todo|información|reels|fotos|amigos|edit|more|all|about|photos|friends|datos personales)$/i.test(line))
          .slice(0, 6),
      };
    });
    const url = normalizedLink(profile.canonical, this.page.url()) || this.page.url();
    const id = url.match(/[?&]id=([^&]+)/i)?.[1] || url.split("/").filter(Boolean).at(-1) || "profile";
    const fullName = cleanText(profile.name || "Perfil de Facebook", 200);
    const alias = fullName.match(/^(.*?)\s*\((.+)\)\s*$/);
    return {
      id,
      name: alias ? alias[1] : fullName,
      alternateName: alias ? alias[2] : null,
      url,
      stats: profile.stats ? cleanText(profile.stats, 200) : null,
      details: profile.details || [],
      avatarUrl: await this.cacheImage(profile.avatar, `profile-avatar-${id}`, { refresh: true }) || profile.avatar,
      coverUrl: await this.cacheImage(profile.cover, `profile-cover-${id}`, { refresh: true }) || profile.cover,
      syncedAt: now(),
    };
  }

  async collectGroups() {
    const sources = ["https://www.facebook.com/groups/joins", "https://www.facebook.com/groups/feed"];
    const rows = [];
    for (const source of sources) {
      if (this.cancelRequested) break;
      await this.openUrl(source);
      await this.waitForFacebookReady(this.page);
      if (await this.isLoggedOut(this.page)) throw new Error("El perfil conectado no tiene una sesión activa.");
      rows.push(...await this.scrollAndCollectLinks(this.page, "a[href*='/groups/']", 150));
    }
    const groups = [];
    const seen = new Set();
    for (const row of rows) {
      const url = normalizedLink(row.url, this.page.url());
      if (!url) continue;
      const parts = new URL(url).pathname.split("/").filter(Boolean);
      const groupId = parts[0] === "groups" ? parts[1] : null;
      if (!groupId || ["joins", "feed", "discover", "search", "create"].includes(groupId) || seen.has(groupId)) continue;
      const rawName = cleanText(row.text || row.ariaLabel || row.title || groupId, 160);
      // Facebook agrega "Activo por última vez hace…" al texto del enlace; se guarda aparte.
      const activity = rawName.match(/\s*((?:Activo por última vez|Última actividad|Last active)\b.*)$/i);
      const name = activity ? rawName.slice(0, activity.index).trim() || rawName : rawName;
      if (name.length < 2) continue;
      seen.add(groupId);
      groups.push({ id: groupId, name, url, lastActive: activity ? activity[1].trim() : null, avatarUrl: await this.cacheImage(row.image, `group-${groupId}`), syncedAt: now() });
    }
    return groups.slice(0, 3_000);
  }

  async collectPages() {
    await this.openUrl("https://www.facebook.com/pages/?category=your_pages");
    await this.waitForFacebookReady(this.page);
    if (await this.isLoggedOut(this.page)) throw new Error("El perfil conectado no tiene una sesión activa.");
    let previous = -1;
    for (let round = 0; round < 15; round += 1) {
      if (this.cancelRequested) break;
      const count = await this.page.locator("a[href*='ad_center'][href*='page_id=']").count();
      if (count === previous) break;
      previous = count;
      await this.page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      await this.page.waitForTimeout(1_200);
    }
    // Cada tarjeta de "Páginas que administras" tiene el enlace a la página y
    // uno de "Promocionar" con el page_id numérico.
    const rows = await this.page.evaluate(() => {
      const main = document.querySelector("[role='main']") || document.body;
      const isPageLink = (anchor) => !/ad_center|\/latest\/|business\.facebook|\/settings|\/notifications/.test(anchor.href) && (anchor.innerText || "").trim().length > 1;
      return Array.from(main.querySelectorAll("a[href*='ad_center'][href*='page_id=']")).map((ad) => {
        let card = ad.parentElement;
        while (card && card !== main && !Array.from(card.querySelectorAll("a[href]")).some(isPageLink)) card = card.parentElement;
        const pageLink = card ? Array.from(card.querySelectorAll("a[href]")).find(isPageLink) : null;
        const text = card?.innerText || "";
        const image = card?.querySelector("svg image, img");
        return {
          pageId: new URL(ad.href).searchParams.get("page_id"),
          url: pageLink?.href || null,
          name: (pageLink?.innerText || "").trim(),
          notifications: Number(text.match(/(\d+)\s+notificaci/i)?.[1] || 0),
          messages: Number(text.match(/(\d+)\s+mensaje/i)?.[1] || 0),
          avatar: image ? image.getAttribute("xlink:href") || image.src : null,
        };
      });
    });
    const pages = [];
    const seen = new Set();
    for (const row of rows) {
      if (!row.pageId || !row.url || seen.has(row.pageId)) continue;
      seen.add(row.pageId);
      const link = new URL(row.url);
      const url = link.pathname.includes("profile.php")
        ? `https://www.facebook.com/profile.php?id=${link.searchParams.get("id")}`
        : normalizedLink(row.url, this.page.url());
      pages.push({
        id: row.pageId,
        name: cleanText(row.name, 160),
        url,
        notificationCount: row.notifications,
        messageCount: row.messages,
        avatarUrl: await this.cacheImage(row.avatar, `page-${row.pageId}`, { refresh: true }) || row.avatar,
        syncedAt: now(),
      });
    }
    return pages.slice(0, 500);
  }

  async collectFacebookNotifications() {
    const notifications = await this.context.newPage();
    try {
      await notifications.goto("https://www.facebook.com/notifications", {
        waitUntil: "domcontentloaded",
        timeout: 60_000,
      });
      await this.waitForContent(notifications);
      if (await this.isLoggedOut(notifications)) throw new Error("Facebook pide iniciar sesión o completar una verificación.");
      return await this.collectNotifications(notifications);
    } finally {
      await notifications.close();
    }
  }

  // Abre la lista de chats. Primero messenger.com (como siempre); si en 15 s no aparece ningún chat
  // (pasó desde el 12/11: la página queda en blanco, sin pedir contraseña, y el escaneo leía 0 chats sin avisar),
  // se prueba facebook.com/messages. Si tampoco aparece ninguno, queda registrado en messengerWarning.
  async openMessengerPage() {
    await this.open();
    const messenger = await this.context.newPage();
    const threadSelector = "a[href*='/messages/t/'], a[href*='/messages/e2ee/t/'], a[href*='/t/']";
    const hasThreads = () => messenger.waitForSelector(threadSelector, { state: "attached", timeout: 15_000 }).then(() => true).catch(() => false);
    const loggedOutError = () => new Error(this.mode === "headless" ? "La sesión de Facebook no está activa. Usá “Mostrar navegador” para iniciar sesión." : "No hay una sesión activa. Iniciá sesión en la ventana de Facebook y volvé a escanear.");
    try {
      await messenger.goto("https://www.messenger.com/", { waitUntil: "domcontentloaded", timeout: 60_000 });
      await this.waitForContent(messenger);
      const continueButton = messenger.getByRole("button", { name: /Continuar como/i });
      if (await continueButton.count()) {
        console.log("[scan/messenger] pantalla de bienvenida detectada; continuando la sesión ya autenticada");
        await continueButton.first().click();
        await this.waitForContent(messenger);
      }
      // messenger.com tiene su propio inicio de sesión: puede estar cerrado aunque Facebook esté conectado. En ese
      // caso (o si no muestra chats) se leen los chats desde facebook.com/messages, que usa la sesión de Facebook.
      // Solo es "sesión cerrada" si facebook.com también lo dice.
      const messengerLoggedOut = await this.isLoggedOut(messenger);
      if (messengerLoggedOut || !(await hasThreads())) {
        console.warn(`[scan/messenger] messenger.com ${messengerLoggedOut ? "sin sesión" : "no mostró chats"} (url=${messenger.url()}); probando facebook.com/messages`);
        await messenger.goto("https://www.facebook.com/messages/", { waitUntil: "domcontentloaded", timeout: 60_000 });
        await this.waitForContent(messenger);
        if (await this.isLoggedOut(messenger)) throw loggedOutError();
        if (!(await hasThreads())) {
          this.messengerWarning = { at: now(), url: messenger.url(), message: "Messenger no mostró ningún chat (ni en messenger.com ni en facebook.com/messages)." };
          console.warn(`[scan/messenger] tampoco hay chats en facebook.com/messages (url=${messenger.url()})`);
          return messenger;
        }
      }
      this.messengerWarning = null;
      return messenger;
    } catch (error) {
      await messenger.close().catch(() => {});
      throw error;
    }
  }

  // chats/notifications permiten que el monitoreo respete lo elegido en Sincronización.
  async scan({ deep = false, chats = true, notifications = true } = {}) {
    await this.open();
    const empty = { chats: [], messages: [], events: [] };
    let messengerData = empty;
    if (chats) {
      const messenger = await this.openMessengerPage();
      try {
        messengerData = await this.collectMessenger(messenger, { deep });
      } finally {
        await messenger.close();
        this.lastUrl = this.homePage?.url() || this.lastUrl;
      }
    }
    return { ...messengerData, notifications: notifications ? await this.collectFacebookNotifications() : [] };
  }

  async syncAll() {
    await this.open();
    const profile = await this.collectProfile();
    const groups = await this.collectGroups();
    const pages = await this.collectPages();
    const messenger = await this.openMessengerPage();
    try {
      const messengerData = await this.collectMessenger(messenger, { deep: true });
      return { profile, groups, pages, messenger: messengerData, notifications: await this.collectFacebookNotifications() };
    } finally {
      await messenger.close();
    }
  }

  // Descarta un editor a medio abrir para que el siguiente destino empiece limpio.
  async resetComposer() {
    this.preparedPost = null;
    if (!this.homePage || this.homePage.isClosed()) return;
    await this.homePage.keyboard.press("Escape").catch(() => {});
    await this.homePage.goto("about:blank").catch(() => {});
  }

  // Lectura de publicaciones visibles del perfil, una página o un grupo.
  // Solo guarda lo que la sesión muestra al desplazarse; no usa APIs privadas.
  // Facebook ofusca el texto de los contenedores, así que se leen los nodos del
  // mensaje (story_message) y el enlace permanente, que se genera al pasar el mouse.
  async collectPosts(owner, maxRounds = MAX_POST_SCROLLS) {
    if (!owner?.url) throw new Error("El destino no tiene un enlace para leer publicaciones.");
    await this.openUrl(owner.url);
    await this.waitForFacebookReady(this.page);
    if (await this.isLoggedOut(this.page)) throw new Error("El perfil conectado no tiene una sesión activa.");
    await this.page.waitForTimeout(1_500);
    const found = new Map();
    let unchangedRounds = 0;
    for (let round = 0; round < maxRounds; round += 1) {
      if (this.cancelRequested) break;
      await this.page.evaluate(() => {
        for (const post of document.querySelectorAll("[aria-posinset]")) {
          const message = post.querySelector("[data-ad-rendering-role='story_message'], [data-ad-preview='message'], [data-ad-comet-preview='message']");
          const more = message && Array.from(message.querySelectorAll("[role='button']")).find((button) => /^(ver más|see more)$/i.test(button.innerText.trim()));
          if (more) more.click();
          for (const anchor of post.querySelectorAll("a[href]")) {
            anchor.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
            anchor.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
          }
        }
      }).catch(() => {});
      await this.page.waitForTimeout(700);
      const rows = await this.page.evaluate(() => Array.from(document.querySelectorAll("[aria-posinset]")).map((post) => {
        const message = post.querySelector("[data-ad-rendering-role='story_message'], [data-ad-preview='message'], [data-ad-comet-preview='message']");
        const links = Array.from(post.querySelectorAll("a[href]"));
        const permalink = links.find((anchor) => /\/posts\/|\/permalink|story_fbid=|pfbid/i.test(anchor.href))
          || links.find((anchor) => /\/videos\/|\/photo|\/reel\//i.test(anchor.href));
        const images = Array.from(post.querySelectorAll("img"))
          .filter((image) => image.getBoundingClientRect().width > 180 && /scontent|fbcdn/.test(image.src))
          .map((image) => image.src);
        return {
          text: (message?.innerText || "").trim(),
          author: (post.querySelector("h2, h3, h4, strong")?.innerText || "").trim(),
          permalink: permalink?.href || null,
          timeLabel: permalink?.getAttribute("aria-label") || null,
          images,
        };
      })).catch(() => []);
      const before = found.size;
      for (const row of rows) {
        const text = cleanText(row.text, 5_000);
        if (!text && !row.images.length) continue;
        let key = null;
        if (row.permalink) {
          try {
            const link = new URL(row.permalink);
            key = link.searchParams.get("story_fbid") || link.searchParams.get("fbid") || link.pathname.replace(/\/$/, "");
          } catch { key = null; }
        }
        key ||= createHash("sha1").update(`${row.author}|${text.slice(0, 400)}|${row.images[0] || ""}`).digest("hex").slice(0, 20);
        const id = `${owner.type}:${owner.id}:${key}`;
        if (found.has(id)) continue;
        let url = owner.url;
        if (row.permalink) {
          try {
            const link = new URL(row.permalink);
            for (const param of [...link.searchParams.keys()]) if (param.startsWith("__")) link.searchParams.delete(param);
            link.hash = "";
            url = link.href;
          } catch { url = row.permalink; }
        }
        found.set(id, {
          id,
          ownerType: owner.type,
          ownerId: owner.id,
          ownerName: owner.name,
          author: cleanText(row.author, 200) || owner.name,
          url,
          text,
          postedLabel: row.timeLabel ? cleanText(row.timeLabel, 120) : null,
          imageUrl: row.images[0] || null,
          imageCount: row.images.length,
          observedAt: now(),
        });
      }
      unchangedRounds = found.size === before ? unchangedRounds + 1 : 0;
      if (unchangedRounds >= 3) break;
      await this.page.evaluate(() => window.scrollBy(0, Math.max(900, window.innerHeight * 1.2))).catch(() => {});
      await this.page.waitForTimeout(1_800);
    }
    const posts = [...found.values()];
    // Las imágenes del CDN caducan: se guarda una copia local de cada una.
    for (const post of posts) {
      if (post.imageUrl) post.imageUrl = await this.cacheImage(post.imageUrl, `post-${createHash("sha1").update(post.id).digest("hex").slice(0, 24)}`) || post.imageUrl;
    }
    return posts;
  }
}

const facebook = new FacebookAgent();

// Ejecuta una tarea con el navegador solo si está libre; si no, devuelve null
// y la cola de IA lo reintenta en el próximo ciclo.
async function withBrowser(task) {
  if (!facebook.isOpen || busyMessage() || facebook.preparedPost) return null;
  actionInProgress = true;
  actionStartedAt = Date.now();
  try {
    return await task();
  } finally {
    actionInProgress = false;
  }
}

const ai = createAiReplies({ getStore: () => store, persist, broadcast, facebook, now, cleanText, withBrowser, actorFromText, parseMessengerDate, chatUrlOf, onInteraction: (interaction) => crm.onInteraction(interaction) });
const crm = createCrm({ getStore: () => store, persist, broadcast, now, cleanText });
const explorerJob = { running: false, kind: null, detail: null, error: null, result: null };
const explorer = createGroupsExplorer({ getStore: () => store, persist, broadcast, facebook, now, cleanText, withBrowser });
const instagram = createInstagram({ getStore: () => store, persist, broadcast, facebook, now, cleanText, withBrowser, mediaById: (id) => mediaStore.get(id) });
const instagramState = { running: false, detail: null, finishedAt: null, error: null };

// Corrección única: hasta esta versión, "Revisar cuentas" no navegaba entre páginas y le copiaba a todas lo que leía
// en la primera, así que había cuentas de Instagram vinculadas que el panel no conocía. Se vuelve a revisar todo una
// vez, sola, cuando el navegador está libre y no hay nada programado en los próximos minutos.
const INSTAGRAM_RECHECK = 2;
async function recheckInstagramOnce() {
  if (shuttingDown || store.meta.instagramRecheck === INSTAGRAM_RECHECK || instagramState.running) return;
  if ((store.meta.instagramRecheckTries || 0) >= 3 || !store.pages.length) return;
  if (!facebook.isOpen || busyMessage() || facebook.preparedPost || facebook.sessionCheck?.loggedOut) return;
  const soon = Date.now() + 12 * 60_000;
  if (store.schedules.some((schedule) => schedule.status !== "paused" && ensureScheduleJobs(schedule).some((job) => ["queued", "running"].includes(job.status) && Date.parse(job.runAt) <= soon))) return;
  store.meta.instagramRecheckTries = (store.meta.instagramRecheckTries || 0) + 1;
  Object.assign(instagramState, { running: true, detail: "Revisión automática de cuentas…", error: null });
  console.log("[instagram] revisión automática de cuentas (corrige la detección anterior)");
  try {
    await instagram.discover({ onProgress: (detail) => { instagramState.detail = detail; broadcast("instagram", { kind: "progress", detail }); } });
    store.meta.instagramRecheck = INSTAGRAM_RECHECK;
  } catch (error) {
    instagramState.error = error.message;
    console.warn("[instagram] revisión automática incompleta:", error.message);
  } finally {
    Object.assign(instagramState, { running: false, detail: null, finishedAt: now() });
    await persist().catch(() => {});
    broadcast("instagram", { kind: "done" });
  }
}
setInterval(() => { recheckInstagramOnce().catch((error) => console.error("[instagram] revisión automática falló", error.message)); }, 60_000).unref();

function applyMessengerData(messenger = {}) {
  const chats = (messenger.chats || []).map((chat) => ({
    ...chat,
    firstSeenAt: store.chats.find((item) => item.id === chat.id)?.firstSeenAt || now(),
    lastSeenAt: now(),
  }));
  store.chats = mergeById(store.chats, chats);
  crm.syncChatNames(chats);
  const incomingMessages = (messenger.messages || []).map((message) => ({
    ...message,
    firstSeenAt: store.messages.find((item) => item.id === message.id)?.firstSeenAt || now(),
    lastSeenAt: now(),
  }));
  store.messages = mergeById(store.messages, incomingMessages);
  store.meta.lastChatSyncAt = now();
  return { chatCount: chats.length, messageCount: incomingMessages.length };
}

function exportCollection(kind) {
  switch (kind) {
    case "groups": return store.groups;
    case "pages": return store.pages;
    case "profile": return store.profile ? [store.profile] : [];
    case "chats": return store.chats;
    case "messages": return store.messages;
    case "events": return store.events;
    case "drafts": return store.drafts;
    case "schedules": return store.schedules;
    case "publications": return store.publications.map(({ target, ...rest }) => ({ ...rest, targetType: target?.type, targetId: target?.id, targetName: target?.name, media: (rest.media || []).join(" ") }));
    case "posts": return store.posts;
    case "crm-contacts": return store.crmContacts.map((item) => ({ id: item.id, nombre: item.name, telefono: item.phone || "", correo: item.email || "", empresa: item.company || "", etiquetas: (item.tags || []).join(" "), canales: store.crmIdentities.filter((identity) => identity.contactId === item.id).map((identity) => identity.channel).join(" "), creado: item.createdAt }));
    case "crm-opportunities": return store.crmOpportunities.map((item) => ({
      id: item.id,
      tablero: store.crmBoards.find((board) => board.id === item.boardId)?.name || "",
      columna: store.crmStages.find((stage) => stage.id === item.stageId)?.name || "",
      estado: item.status,
      titulo: item.title,
      contacto: store.crmContacts.find((contact) => contact.id === item.contactId)?.name || "",
      telefono: store.crmContacts.find((contact) => contact.id === item.contactId)?.phone || "",
      valor: item.value ?? "",
      producto: item.product || "",
      responsable: item.agent || "",
      canal: item.source?.channel || "",
      campana: item.source?.campaign || "",
      publicacion: item.source?.publicationId || "",
      creada: item.createdAt,
    }));
    case "all":
    default:
      return {
        exportedAt: now(),
        profile: store.profile,
        groups: store.groups,
        pages: store.pages,
        chats: store.chats,
        messages: store.messages,
        events: store.events,
        drafts: store.drafts,
        schedules: store.schedules,
        publications: store.publications,
        posts: store.posts,
      };
  }
}

function scheduleTargets(schedule) {
  if (Array.isArray(schedule.targets) && schedule.targets.length) return schedule.targets;
  if (schedule.destination === "profile") return [{ type: "profile", id: "profile", name: "Tu perfil" }];
  if (schedule.destination === "story") return [{ type: "story", id: "story", name: "Historia / estado" }];
  return [
    ...(schedule.includeProfile ? [{ type: "profile", id: "profile", name: "Tu perfil" }] : []),
    ...(schedule.groupIds || []).map((id) => ({ type: "group", id, name: store.groups.find((group) => group.id === id)?.name || id })),
    ...(schedule.pageIds || []).map((id) => ({ type: "page", id, name: store.pages.find((page) => page.id === id)?.name || id })),
  ];
}

const INSTAGRAM_FORMATS = { post: "Publicación", reel: "Reel", story: "Historia" };

function instagramTargetsFrom(list) {
  return (Array.isArray(list) ? list : []).map((item) => {
    const account = instagram.accounts().find((candidate) => candidate.id === item?.id && candidate.status === "connected");
    const format = INSTAGRAM_FORMATS[item?.format] ? item.format : "post";
    return account ? { type: "instagram", id: account.id, format, name: `@${account.username} · ${INSTAGRAM_FORMATS[format]}` } : null;
  }).filter(Boolean);
}

/* ------------------------------------------------- WhatsApp (por Niro): Estado y grupos */
// Se usa la MISMA conexión de WhatsApp que la organización ya tiene en Niro: este panel no se conecta a
// WhatsApp, le pide a Niro que publique el Estado o mande el mensaje al grupo (server-a-servidor).
const NIRO_API_URL = String(process.env.NIRO_API_URL || "http://api:4000").replace(/\/+$/, "");
const NIRO_ORG_ID = String(process.env.NIRO_ORG_ID || "");
const isWhatsappTarget = (target) => target?.type === "wa_status" || target?.type === "wa_group";

async function niroWhatsapp(path, { method = "GET", form = null } = {}) {
  if (!NIRO_ORG_ID || !PANEL_PASSWORD) throw new Error("WhatsApp no está disponible en este panel.");
  let response;
  try {
    response = await fetch(`${NIRO_API_URL}/api/facebook/internal/whatsapp${path}`, {
      method,
      headers: { "x-niro-internal": PANEL_PASSWORD, "x-niro-org": NIRO_ORG_ID },
      body: form || undefined,
      signal: AbortSignal.timeout(form ? 330_000 : 20_000),
    });
  } catch (error) {
    if (error?.name === "TimeoutError" || error?.name === "AbortError") throw new Error("WhatsApp tardó demasiado en responder: revisá en Niro si salió antes de reintentar.");
    throw new Error("Niro no responde (WhatsApp): se reintenta en unos minutos.");
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload?.error?.message || (typeof payload?.error === "string" ? payload.error : `WhatsApp respondió ${response.status}`));
  return payload;
}

let whatsappStateCache = { at: 0, data: null };
async function whatsappState(force = false) {
  if (!force && whatsappStateCache.data && Date.now() - whatsappStateCache.at < 20_000) return whatsappStateCache.data;
  try {
    const data = await niroWhatsapp("/state");
    whatsappStateCache = { at: Date.now(), data };
    return data;
  } catch (error) {
    return { enabled: false, connected: false, groups: [], error: error.message };
  }
}

function whatsappTargetsFrom(list) {
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (item?.type === "wa_status") out.push({ type: "wa_status", id: "wa_status", name: "Estado de WhatsApp" });
    else if (item?.type === "wa_group" && /@g\.us$/.test(String(item.id || ""))) out.push({ type: "wa_group", id: String(item.id), name: cleanText(item.name, 120) || "Grupo de WhatsApp" });
  }
  return out;
}

// Un pedido a Niro por adjunto: el texto va en el primero (como pie de foto); sin adjuntos, solo texto.
async function publishWhatsapp(target, text, mediaIds) {
  const files = (mediaIds || []).map((item) => mediaStore.get(typeof item === "string" ? item : item?.id)).filter(Boolean);
  const send = async (file, caption) => {
    const form = new FormData();
    if (target.type === "wa_group") form.set("groupId", target.id);
    form.set("text", caption || "");
    if (file) form.set("file", new Blob([await readFile(file.path)], { type: file.mimeType || "application/octet-stream" }), file.name || "archivo");
    return niroWhatsapp(target.type === "wa_status" ? "/status" : "/group", { method: "POST", form });
  };
  // Un estado a todos los contactos tarda de 1 a 5 min en salir. Niro deja de esperar antes y contesta "sigue
  // procesando": en 9 de 9 casos revisados el estado SÍ salió minutos después. No es una falla: queda "sin
  // confirmar" (sin reintento automático, que lo duplicaría) en vez de "falló".
  const sendSafe = async (file, caption) => {
    try {
      return await send(file, caption);
    } catch (error) {
      if (target.type === "wa_status" && /sigue procesando|tard[oó] demasiado en responder/i.test(error.message)) {
        return { published: true, unconfirmed: true, note: "WhatsApp seguía procesando el estado: normalmente sale en unos minutos. Revisalo en Niro → Estados WhatsApp." };
      }
      throw error;
    }
  };
  if (!files.length) return sendSafe(null, text);
  let result = null;
  for (const [index, file] of files.entries()) {
    const sent = await sendSafe(file, index === 0 ? text : "");
    result = result?.unconfirmed ? result : sent;
  }
  return result;
}

function storedTarget(target) {
  if (!target) return null;
  if (target.type === "wa_status") return { id: "wa_status", name: "Estado de WhatsApp" };
  if (target.type === "wa_group") return { id: target.id, name: target.name || "Grupo de WhatsApp" };
  if (target.type === "instagram") return instagram.accounts().find((item) => item.id === target.id) || null;
  if (target.type === "profile") return store.profile || { id: "profile", name: "Tu perfil", url: "https://www.facebook.com/" };
  if (target.type === "story") return { id: "story", name: "Historia / estado", url: "https://www.facebook.com/" };
  if (target.type === "group") return store.groups.find((item) => item.id === target.id) || null;
  if (target.type === "page") return store.pages.find((item) => item.id === target.id) || null;
  return null;
}

function mediaIdsFrom(value) {
  return Array.isArray(value)
    ? value.map((item) => typeof item === "string" ? item : item?.id).filter((id) => mediaStore.has(id))
    : [];
}

function scheduleJob(target, runAt, text, index = 0, media = []) {
  return {
    id: randomUUID(),
    target,
    text: String(text || "").trim().slice(0, 5_000),
    media: Array.isArray(media) ? media : [],
    runAt,
    status: "queued",
    attempts: 0,
    order: index,
    createdAt: now(),
    lastError: null,
    publishedAt: null,
  };
}

// --- Modo moderado para publicar en GRUPOS: ritmo conservador (goteo diario) ---
// Grupos por día según el modo elegido en el panel. El cap diario es el límite principal;
// dentro del día se reparten dentro de la franja horaria, con variación aleatoria (jitter).
const GROUP_PACE_PRESETS = { conservador: 8, equilibrado: 15, rendimiento: 25, alto: 40 };
const DEFAULT_PACE_MODE = "equilibrado";

function paceConfigFrom(body) {
  const mode = GROUP_PACE_PRESETS[body?.mode] ? body.mode : DEFAULT_PACE_MODE;
  const perDay = Math.max(1, Math.min(200, Number(body?.perDay) || GROUP_PACE_PRESETS[mode]));
  let fromHour = Math.max(0, Math.min(23, Number.isFinite(Number(body?.fromHour)) ? Number(body.fromHour) : 8));
  let toHour = Math.max(fromHour + 1, Math.min(24, Number.isFinite(Number(body?.toHour)) ? Number(body.toHour) : 21));
  return { mode, perDay, fromHour, toHour };
}

// Devuelve `count` horas de publicación (ISO) repartidas en días: `perDay` por día, dentro de la franja
// [fromHour, toHour), con jitter para no parecer un robot. Lo vencido se escalona en los próximos minutos.
function spreadGroupRunAts(count, { perDay, fromHour, toHour, startMs = Date.now() }) {
  const per = Math.max(1, perDay);
  const spanH = Math.max(1, toHour - fromHour);
  const gapMin = (spanH * 60) / per; // minutos entre grupos dentro del día
  const base = new Date(startMs);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const day = Math.floor(i / per);
    const slot = i % per;
    const d = new Date(base);
    d.setDate(base.getDate() + day);
    d.setHours(fromHour, 0, 0, 0);
    const jitter = (Math.random() - 0.5) * 0.8 * gapMin; // ±40% del hueco
    d.setMinutes(Math.round(slot * gapMin + jitter));
    if (d.getTime() < Date.now()) d.setTime(Date.now() + (i + 1) * 90_000);
    out.push(d.toISOString());
  }
  return out;
}

// Facebook limitó el perfil: corre los pendientes de la campaña a MAÑANA, repartidos en su franja horaria.
function backoffScheduleAfterRateLimit(schedule) {
  const pending = (schedule.jobs || []).filter((job) => job.status === "queued");
  if (!pending.length) return;
  const pace = paceConfigFrom({ mode: schedule.paceMode, perDay: schedule.perDay, fromHour: schedule.fromHour, toHour: schedule.toHour });
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(pace.fromHour, 0, 0, 0);
  const runAts = spreadGroupRunAts(pending.length, { ...pace, startMs: tomorrow.getTime() });
  pending.forEach((job, index) => { job.runAt = runAts[index]; });
  schedule.rateLimitedAt = now();
  console.warn(`[drip] ${schedule.id}: Facebook limitó el perfil — pendientes movidos a mañana desde las ${pace.fromHour}:00.`);
}

function refreshScheduleState(schedule) {
  if (!Array.isArray(schedule.jobs)) return schedule;
  const jobs = schedule.jobs;
  const pending = jobs.filter((job) => ["queued", "running"].includes(job.status));
  const failed = jobs.filter((job) => job.status === "failed");
  schedule.completedCount = jobs.filter((job) => job.status === "published").length;
  schedule.reviewCount = jobs.filter((job) => job.status === "pending_review").length;
  schedule.unconfirmedCount = jobs.filter((job) => job.status === "unconfirmed").length;
  schedule.cancelledCount = jobs.filter((job) => job.status === "cancelled").length;
  schedule.failedCount = failed.length;
  schedule.nextRunAt = pending
    .map((job) => job.runAt)
    .filter(Boolean)
    .sort()[0] || null;
  const nextIndex = jobs.findIndex((job) => !JOB_DONE.includes(job.status));
  schedule.nextIndex = nextIndex === -1 ? jobs.length : nextIndex;
  if (schedule.status !== "paused" || !pending.length) {
    const allCancelled = jobs.length > 0 && schedule.cancelledCount === jobs.length;
    schedule.status = pending.length ? "queued" : failed.length ? "failed" : allCancelled ? "cancelled" : schedule.reviewCount ? "pending_review" : "completed";
  }
  return schedule;
}

function ensureScheduleJobs(schedule) {
  if (Array.isArray(schedule.jobs)) {
    refreshScheduleState(schedule);
    return schedule.jobs;
  }
  const targets = scheduleTargets(schedule);
  const intervalMinutes = Math.max(1, Number(schedule.intervalMinutes) || 60);
  const startTimestamp = Date.parse(schedule.startAt || schedule.nextRunAt || now()) || Date.now();
  const publishedCount = Math.max(0, Math.min(targets.length, Number(schedule.nextIndex) || 0));
  schedule.targets = targets;
  schedule.jobs = targets.map((target, index) => ({
    ...scheduleJob(target, new Date(startTimestamp + index * intervalMinutes * 60_000).toISOString(), schedule.text, index, schedule.media || []),
    status: index < publishedCount ? "published" : "queued",
    attempts: index < publishedCount ? 1 : 0,
    publishedAt: index < publishedCount ? schedule.updatedAt || schedule.createdAt || now() : null,
  }));
  refreshScheduleState(schedule);
  return schedule.jobs;
}

function findScheduleJob(schedule, requestedId, requestedTargetId) {
  const jobs = ensureScheduleJobs(schedule);
  if (requestedId) return jobs.find((job) => job.id === requestedId) || null;
  if (requestedTargetId) {
    const matching = jobs.filter((job) => job.target?.id === requestedTargetId && job.status === "queued");
    if (matching.length) return matching.sort((a, b) => String(a.runAt).localeCompare(String(b.runAt)))[0];
  }
  return jobs.find((job) => job.status === "queued") || jobs.find((job) => job.status === "failed") || null;
}

function pendingScheduleCount() {
  return store.schedules.reduce((count, schedule) => count + ensureScheduleJobs(schedule).filter((job) => ["queued", "running"].includes(job.status)).length, 0);
}

async function publishScheduleJob(schedule, job) {
  const target = storedTarget(job.target);
  if (!target) throw new Error("El destino de la programación ya no está disponible.");
  const text = job.text || schedule.text;
  const media = job.media || schedule.media || [];
  if (isWhatsappTarget(job.target)) return publishWhatsapp(job.target, text, media);
  if (job.target.type === "story") {
    return facebook.publishStory(text, media);
  }
  if (job.target.type === "instagram") {
    if (target.status !== "connected") throw new Error(`Requiere reconexión: @${target.username || target.pageName} no está conectada.`);
    return instagram.publish({ accountId: target.id, format: job.target.format || "post", media, caption: job.caption || text });
  }
  return facebook.publishTarget({ ...job.target, ...target }, text, media);
}

// Ejecuta un trabajo de la cola con el candado tomado por quien llama.
// Registra el resultado en el historial y avisa a los paneles abiertos.
// Errores de carga/navegador que pasan ANTES de apretar "Publicar": reintentar no duplica la publicación.
// (Un "tardó demasiado en publicar" NO se reintenta: pudo haber salido y se duplicaría.)
let shuttingDown = false;

async function executeScheduleJob(schedule, job, origin) {
  if (shuttingDown) throw new Error("El servicio se está reiniciando; la publicación queda en cola.");
  const viaWhatsapp = isWhatsappTarget(job.target);
  if (!viaWhatsapp) await facebook.ensureAlive();
  job.status = "running";
  job.attempts = (job.attempts || 0) + 1;
  job.startedAt = now();
  facebook.finalClickAttempted = false;
  await persist();
  broadcast("schedule", { scheduleId: schedule.id, jobId: job.id, status: "running" });
  const text = job.text || schedule.text;
  const media = job.media || schedule.media || [];
  try {
    // Incluye esperar a que Facebook acepte la publicación (y, con video, a que termine de subirlo).
    const limit = viaWhatsapp ? Math.max(1, (job.media || schedule.media || []).length) * 340_000 : job.target?.type === "instagram" ? 6 * 60_000 : ["group", "page", "profile"].includes(job.target?.type) ? 330_000 : job.target?.type === "story" ? 170_000 : 75_000;
    const result = job.target?.type === "instagram"
      ? await runInstagramTask(() => publishScheduleJob(schedule, job), limit, "Instagram sigue procesando: revisá antes de reintentar para no duplicar.")
      : await runWithTimeout(() => publishScheduleJob(schedule, job), limit, "Facebook tardó demasiado en publicar la programación.");
    job.lastError = null;
    if (result?.pendingReview) {
      // Enviada, pero el grupo la muestra recién cuando un admin la aprueba: no se cuenta como publicada.
      job.status = "pending_review";
      job.sentAt = now();
      recordPublication({ target: job.target, text, media, origin, url: result?.url, status: "pending_review", scheduleId: schedule.id, jobId: job.id, aiConfig: schedule.ai || null });
      return result;
    }
    if (result?.unconfirmed) {
      // Se apretó publicar pero Facebook no confirmó que saliera (historia sin confirmar, página que Business Suite no
      // confirmó). No se reintenta (el clic ya se dio → se duplicaría) y no se miente: queda "sin confirmar".
      job.status = "unconfirmed";
      job.publishedAt = now();
      recordPublication({ target: job.target, text, media, origin, url: result?.url, status: "unconfirmed", scheduleId: schedule.id, jobId: job.id, aiConfig: schedule.ai || null });
      return result;
    }
    job.status = "published";
    job.publishedAt = now();
    recordPublication({ target: job.target, text, media, origin, url: result?.url, scheduleId: schedule.id, jobId: job.id, aiConfig: schedule.ai || null });
    return result;
  } catch (error) {
    job.lastError = error.message;
    // Reinicio del servicio: vuelve a la cola sin gastar intento (se retoma al levantar), salvo que ya se haya
    // apretado "Publicar": pudo haber salido y repetirla la duplicaría.
    if (shuttingDown && facebook.finalClickAttempted && !viaWhatsapp) {
      job.status = "failed";
      job.failedAt = now();
      job.lastError = "Se interrumpió justo al publicar (reinicio del servicio): revisá si salió antes de reintentar.";
      throw error;
    }
    if (shuttingDown) {
      job.status = "queued";
      job.attempts = Math.max(0, (job.attempts || 1) - 1);
      throw error;
    }
    // FRENO AUTOMÁTICO: Facebook limitó el perfil (protección anti-spam). En vez de seguir martillando
    // (lo que empeora/alarga el bloqueo), se frena toda la campaña de goteo y los pendientes se corren a
    // mañana, repartidos en la franja horaria. Así el perfil "descansa" y Facebook levanta el límite.
    if ((error.rateLimited || /limitó temporalmente lo que tu perfil/i.test(error.message)) && !viaWhatsapp && schedule?.drip === true) {
      job.status = "failed";
      job.failedAt = now();
      job.rateLimited = true; // bandera distinguible para el front (badge "bloqueado por Facebook")
      job.lastError = "Facebook frenó temporalmente la publicación en grupos de tu cuenta (protección anti-spam). No es una falla de Niro: se reintenta solo más adelante.";
      backoffScheduleAfterRateLimit(schedule);
      // Aviso global: la próxima tanda queda para cuando el goteo reanude (lo movió el backoff a mañana).
      const retryAt = (schedule.jobs || []).filter((j) => j.status === "queued").map((j) => j.runAt).sort()[0] || null;
      store.meta.groupRateLimit = { at: now(), retryAt };
      recordPublication({ target: job.target, text, media, origin, status: "failed", error: error.message, scheduleId: schedule.id, jobId: job.id });
      await facebook.resetComposer().catch(() => {});
      throw error;
    }
    // Facebook pidió confirmar la identidad en el teléfono: la publicación NO salió y las siguientes tampoco van a
    // salir hasta que la persona lo haga. Se pausa esta programación (no se insiste) y se avisa arriba del panel.
    if (error.identityCheck && !viaWhatsapp) {
      job.status = "failed";
      job.failedAt = now();
      job.lastError = error.message;
      schedule.status = "paused";
      schedule.pausedReason = "identity";
      store.meta.identityCheck = { at: now() };
      recordPublication({ target: job.target, text, media, origin, status: "failed", error: error.message, scheduleId: schedule.id, jobId: job.id });
      await facebook.resetComposer().catch(() => {});
      throw error;
    }
    // Falla de carga/navegador, o de Facebook/Business Suite ANTES del botón final: se reintenta en unos minutos.
    if (shouldRetry({ message: error.message, attempts: job.attempts || 0, viaWhatsapp, finalClickAttempted: facebook.finalClickAttempted })) {
      job.status = "queued";
      job.runAt = new Date(Date.now() + retryDelayMs(job.attempts)).toISOString();
      console.warn(`[schedule] ${job.target?.name}: ${error.message.split("\n")[0]} — reintento ${job.attempts + 1}/${MAX_JOB_ATTEMPTS} a las ${job.runAt}`);
      if (!viaWhatsapp) await facebook.resetComposer().catch(() => {});
      throw error;
    }
    job.status = "failed";
    job.failedAt = now();
    recordPublication({ target: job.target, text, media, origin, status: "failed", error: error.message, scheduleId: schedule.id, jobId: job.id });
    if (!viaWhatsapp) await facebook.resetComposer().catch(() => {});
    throw error;
  } finally {
    // refreshScheduleState marca "failed" recién cuando no queda nada pendiente: un error suelto no frena la programación.
    refreshScheduleState(schedule);
    await persist();
    broadcast("schedule", { scheduleId: schedule.id, jobId: job.id, status: job.status });
  }
}

const bulkRuns = new Set();

// "Publicar en todo ahora": recorre los destinos uno por uno, sin depender del
// programador global. La confirmación la da la persona en el panel.
async function runScheduleNow(schedule) {
  if (bulkRuns.has(schedule.id)) return;
  bulkRuns.add(schedule.id);
  // Marca guardada: si el servicio se reinicia en medio, al volver se retoma (antes se buscaba mode "bulk",
  // que ya nadie asignaba, y el envío quedaba cortado).
  schedule.bulkActive = true;
  try {
    for (;;) {
      if (shuttingDown || schedule.status === "paused" || !store.schedules.includes(schedule)) break;
      // El más próximo, no el primero de la lista: un reintento a +2 min no demora a los que ya tocan.
      const job = schedule.jobs
        .filter((item) => item.status === "queued")
        .sort((a, b) => String(a.runAt).localeCompare(String(b.runAt)))[0];
      if (!job) break;
      const wait = Date.parse(job.runAt) - Date.now();
      // "Publicar ahora" no adelanta la cola futura: si la próxima recién sale bastante más tarde, se corta
      // (las futuras salen solas en su horario por el programador). Evita volcar semanas de cola de golpe.
      // Un reintento (attempts > 0) sí se espera: si no, en una programación manual nadie lo volvía a ejecutar.
      if (wait > 2 * 60_000 && !(job.attempts > 0 && wait <= 10 * 60_000)) break;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(wait, 5_000)));
      if (Date.parse(job.runAt) > Date.now()) continue;
      if (actionInProgress || scheduleRunInProgress || facebook.preparedPost) {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        continue;
      }
      actionInProgress = true;
      actionStartedAt = Date.now();
      let failedBeforeStart = false;
      const attemptsBefore = job.attempts || 0;
      try {
        await executeScheduleJob(schedule, job, "bulk");
      } catch (error) {
        console.error(`[bulk] ${job.target?.name}: ${error.message}`);
        // Chrome no levantó (el trabajo ni arrancó): se espera un poco en vez de reintentar en bucle.
        failedBeforeStart = (job.attempts || 0) === attemptsBefore;
      } finally {
        actionInProgress = false;
        actionStartedAt = 0;
      }
      if (failedBeforeStart) await new Promise((resolve) => setTimeout(resolve, 30_000));
    }
  } finally {
    bulkRuns.delete(schedule.id);
    if (!shuttingDown) { delete schedule.bulkActive; await persist().catch(() => {}); }
    broadcast("schedule", { scheduleId: schedule.id, status: schedule.status, finished: true });
  }
}

// Solo bloquea entre publicaciones/acciones (comparten la pestaña principal). Una sincronización ya
// NO bloquea: corre en su propia pestaña (withSyncPage). Para arrancar otra sincronización se mira
// scanInProgress aparte.
function busyMessage() {
  if (actionInProgress) return "Facebook está ocupado con otra publicación. Intentá de nuevo en unos segundos.";
  return null;
}

// Corre una sincronización en una pestaña propia del mismo Chrome (misma sesión de Facebook).
async function withSyncPage(task) {
  await facebook.open();
  const page = await facebook.context.newPage();
  page.on("dialog", (dialog) => dialog.dismiss().catch(() => {}));
  await page.route("**/*", (route) => {
    const type = route.request().resourceType();
    if (type === "image" || type === "media" || type === "font") {
      return route.abort();
    }
    return route.continue();
  });
  try {
    return await workTab.run({ page }, task);
  } finally {
    await page.close().catch(() => {});
  }
}

// Evita que dos acciones usen la misma pestaña de Facebook a la vez.
// Ninguna tarea puede retener el navegador más de 6 minutos: si se cuelga,
// se libera el candado para que la cola (envíos masivos, IA) siga.
const ACTION_MAX_MS = 6 * 60_000;
// Una publicación "preparada" (esperando que la persona confirme) frena el programador y los envíos masivos.
// Si nadie la confirma ni la cancela en este tiempo, se descarta para que la cola siga.
const PREPARED_MAX_MS = 20 * 60_000;
let actionStartedAt = 0;
let preparedSeen = { post: null, at: 0 };
setInterval(() => {
  if (actionInProgress && actionStartedAt && Date.now() - actionStartedAt > ACTION_MAX_MS) {
    console.error("[lock] una tarea retuvo el navegador demasiado tiempo; se libera el candado");
    actionInProgress = false;
    actionStartedAt = 0;
    facebook.preparedPost = null;
  }
  if (!facebook.preparedPost) {
    preparedSeen = { post: null, at: 0 };
  } else if (preparedSeen.post !== facebook.preparedPost) {
    preparedSeen = { post: facebook.preparedPost, at: Date.now() };
  } else if (!actionInProgress && Date.now() - preparedSeen.at > PREPARED_MAX_MS) {
    console.warn("[lock] publicación preparada sin confirmar hace más de 20 min; se descarta para que la cola siga");
    facebook.preparedPost = null;
    preparedSeen = { post: null, at: 0 };
    facebook.resetComposer().catch(() => {});
  }
}, 30_000).unref();

// Si el Chrome del servidor quedó abierto con otra región, se reabre (mismo perfil: la sesión de Facebook se
// conserva) cuando no está haciendo nada. Si está ocupado, se reintenta cada minuto.
let regionApplying = false;
function regionKey(region) { return region ? `${region.timezone || "UTC"}|${region.locale}|${proxyFor(region.country)?.server || ""}` : null; }
async function applyRegionWhenFree() {
  const wanted = regionKey(store.meta.browser?.region);
  if (!wanted || !facebook.isOpen) return "next-open";
  const launched = facebook.launchedRegion;
  if (launched && regionKey({ timezone: launched.timezone, locale: launched.locale, country: launched.country }) === wanted) return "already";
  if (regionApplying || busyMessage() || scanInProgress || facebook.preparedPost || syncState.running || explorerJob.running || instagramState.running || bulkRuns.size || scheduleRunInProgress) return "pending";
  regionApplying = true;
  actionInProgress = true;
  actionStartedAt = Date.now();
  try {
    console.log("[browser] se reabre Chrome con la región de la cuenta");
    await facebook.close();
    await facebook.open();
    return "reopened";
  } catch (error) {
    console.warn("[browser] no se pudo reabrir con la región:", error.message);
    return "pending";
  } finally {
    actionInProgress = false;
    actionStartedAt = 0;
    regionApplying = false;
  }
}
setInterval(() => { applyRegionWhenFree().catch(() => {}); }, 60_000).unref();

function regionStatus() {
  const region = store.meta.browser?.region || null;
  return { launched: facebook.launchedRegion || null, proxyConfigured: Boolean(proxyFor(region?.country)) };
}

async function exclusive(response, task) {
  const busy = busyMessage();
  if (busy) return sendJson(response, 409, { ok: false, error: busy });
  actionInProgress = true;
  actionStartedAt = Date.now();
  facebook.cancelRequested = false;
  try {
    return await task();
  } finally {
    actionInProgress = false;
    actionStartedAt = 0;
    facebook.cancelRequested = false;
  }
}

function dashboardSummary() {
  const days = 14;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - (days - 1));
  const buckets = Array.from({ length: days }, (_, index) => {
    const day = new Date(start);
    day.setDate(start.getDate() + index);
    return { date: day.toISOString().slice(0, 10), label: day.toLocaleDateString("es", { day: "2-digit", month: "short" }), events: 0, messages: 0, publications: 0 };
  });
  const bucketFor = (value) => {
    const timestamp = Date.parse(value);
    if (Number.isNaN(timestamp) || timestamp < start.getTime()) return null;
    return buckets[Math.floor((timestamp - start.getTime()) / 86_400_000)] || null;
  };
  const kinds = {};
  for (const event of store.events) {
    kinds[event.kind || "other"] = (kinds[event.kind || "other"] || 0) + 1;
    const bucket = bucketFor(event.firstSeenAt);
    if (bucket) bucket[event.source === "messenger" ? "messages" : "events"] += 1;
  }
  for (const publication of store.publications) {
    const bucket = bucketFor(publication.createdAt);
    if (bucket && publication.status === "published") bucket.publications += 1;
  }
  const upcoming = store.schedules
    .flatMap((schedule) => (schedule.jobs || [])
      .filter((job) => job.status === "queued")
      .map((job) => ({ scheduleId: schedule.id, jobId: job.id, target: job.target, text: job.text || schedule.text, runAt: job.runAt, autoPublish: schedule.autoPublish === true, paused: schedule.status === "paused" })))
    .sort((a, b) => String(a.runAt).localeCompare(String(b.runAt)))
    .slice(0, 8);
  return {
    activity: buckets,
    kinds,
    upcoming,
    recentPublications: store.publications.slice(0, 8),
    totals: {
      publications: store.publications.filter((item) => item.status === "published").length,
      failedPublications: store.publications.filter((item) => item.status === "failed").length,
      posts: store.posts.length,
      unread: visibleEvents().filter((event) => event.read !== true).length,
    },
  };
}

/* ------------------------------------------------------- Sincronización a pedido */
// Por defecto Niro solo publica: la descarga de información de Facebook ocurre
// únicamente con lo que la persona elige en "Sincronización".
const DEFAULT_SYNC_SETTINGS = {
  profile: true,
  pages: true,
  groups: true,
  notifications: false,
  chats: false,
  chatHistory: false,
  postsProfile: false,
  postPageIds: [],
  postGroupIds: [],
  monitorNotifications: true,
  monitorChats: true,
};

const SYNC_LABELS = {
  profile: "Perfil",
  pages: "Lista de páginas",
  groups: "Lista de grupos",
  notifications: "Notificaciones",
  chats: "Lista de chats",
  chatHistory: "Historial de mensajes",
  posts: "Publicaciones",
};

function syncSettings() {
  return { ...DEFAULT_SYNC_SETTINGS, ...(store.meta.syncSettings || {}) };
}

const syncState = {
  running: false,
  cancelRequested: false,
  items: [],
  current: null,
  detail: null,
  done: 0,
  total: 0,
  results: [],
  startedAt: null,
  finishedAt: null,
  error: null,
};

function publicSyncState() {
  return { ...syncState, results: [...syncState.results] };
}

function syncProgress(patch) {
  Object.assign(syncState, patch);
  broadcast("sync-progress", publicSyncState());
}

function mergePosts(posts) {
  const existing = new Map(store.posts.map((post) => [post.id, post]));
  for (const post of posts) existing.set(post.id, { ...existing.get(post.id), ...post, firstSeenAt: existing.get(post.id)?.firstSeenAt || now() });
  store.posts = [...existing.values()].sort((a, b) => String(b.firstSeenAt).localeCompare(String(a.firstSeenAt)));
}

async function upsertMany(inputs) {
  let newCount = 0;
  for (const input of inputs || []) if ((await upsertEvent(input)).isNew) newCount += 1;
  return newCount;
}

function postOwners(plan) {
  const owners = [];
  if (plan.postsProfile) owners.push({ type: "profile", id: store.profile?.id || "me", name: store.profile?.name || "Tu perfil", url: store.profile?.url || "https://www.facebook.com/me" });
  for (const id of plan.postPageIds || []) {
    const page = store.pages.find((item) => item.id === id);
    if (page) owners.push({ type: "page", id: page.id, name: page.name, url: page.url });
  }
  for (const id of (plan.postGroupIds || []).slice(0, 50)) {
    const group = store.groups.find((item) => item.id === id);
    if (group) owners.push({ type: "group", id: group.id, name: group.name, url: group.url });
  }
  return owners;
}

const SYNC_STEPS = {
  async profile() {
    store.profile = await facebook.collectProfile();
    return "perfil actualizado";
  },
  async pages() {
    const pages = await facebook.collectPages();
    store.pages = facebook.cancelRequested ? mergeById(store.pages, pages) : pages;
    store.meta.lastInventoryAt = now();
    return `${pages.length} páginas`;
  },
  async groups() {
    const groups = await facebook.collectGroups();
    // Si se detuvo a mitad se conservan los grupos ya guardados.
    store.groups = facebook.cancelRequested ? mergeById(store.groups, groups) : groups;
    store.meta.lastInventoryAt = now();
    return `${groups.length} grupos`;
  },
  async notifications() {
    const notifications = await facebook.collectFacebookNotifications();
    const newCount = await upsertMany(notifications);
    store.meta.lastScanAt = now();
    return `${notifications.length} notificaciones (${newCount} nuevas)`;
  },
  async chats() {
    const page = await facebook.openMessengerPage();
    try {
      const data = await facebook.collectMessenger(page, { deep: false });
      applyMessengerData(data);
      const newCount = await upsertMany(data.events);
      return `${data.chats.length} chats (${newCount} con novedades)`;
    } finally {
      await page.close().catch(() => {});
    }
  },
  async chatHistory(plan) {
    const chats = (plan.chatIds?.length ? store.chats.filter((chat) => plan.chatIds.includes(chat.id)) : store.chats);
    if (!chats.length) return "no hay chats: sincronizá primero la lista de chats";
    const page = await facebook.context.newPage();
    let messageCount = 0;
    try {
      for (let index = 0; index < chats.length; index += 1) {
        if (facebook.cancelRequested) break;
        syncProgress({ detail: `${index + 1}/${chats.length} · ${chats[index].name}` });
        try {
          const detail = await facebook.collectChatMessages(page, chats[index]);
          applyMessengerData({ chats: [detail.chat], messages: detail.messages });
          messageCount += detail.messages.length;
          await persist();
        } catch (error) {
          console.warn(`[sync/chatHistory] ${chats[index].id}: ${error.message}`);
        }
      }
    } finally {
      await page.close().catch(() => {});
    }
    store.meta.lastChatSyncAt = now();
    return `${messageCount} mensajes`;
  },
  async posts(plan) {
    const owners = postOwners(plan);
    if (!owners.length) return "no se eligió ningún perfil, página o grupo";
    let collected = 0;
    const errors = [];
    for (let index = 0; index < owners.length; index += 1) {
      if (facebook.cancelRequested) break;
      syncProgress({ detail: `${index + 1}/${owners.length} · ${owners[index].name}` });
      try {
        const posts = await facebook.collectPosts(owners[index]);
        mergePosts(posts);
        collected += posts.length;
        await persist();
      } catch (error) {
        errors.push(`${owners[index].name}: ${error.message}`);
      }
    }
    store.meta.lastPostSyncAt = now();
    return `${collected} publicaciones${errors.length ? ` · ${errors.length} con error` : ""}`;
  },
};

// Ejecuta en segundo plano los pasos elegidos, en orden, con progreso y cancelación.
async function runSyncPlan(plan) {
  const order = ["profile", "pages", "groups", "notifications", "chats", "chatHistory", "posts"];
  const items = order.filter((key) => plan.items.includes(key));
  scanInProgress = true;
  facebook.cancelRequested = false;
  syncProgress({ running: true, cancelRequested: false, items, current: null, detail: null, done: 0, total: items.length, results: [], startedAt: now(), finishedAt: null, error: null });
  try {
    await withSyncPage(async () => { for (const key of items) {
      if (facebook.cancelRequested) break;
      syncProgress({ current: key, detail: SYNC_LABELS[key] });
      try {
        const summary = await SYNC_STEPS[key](plan);
        syncState.results.push({ key, label: SYNC_LABELS[key], ok: true, summary });
      } catch (error) {
        console.error(`[sync/${key}] falló`, error.message);
        syncState.results.push({ key, label: SYNC_LABELS[key], ok: false, summary: error.message });
      }
      await persist();
      syncProgress({ done: syncState.done + 1 });
    } });
  } catch (error) {
    syncProgress({ error: error.message });
  } finally {
    const cancelled = facebook.cancelRequested;
    facebook.cancelRequested = false;
    scanInProgress = false;
    await persist();
    syncProgress({ running: false, current: null, detail: cancelled ? "Detenida por la persona" : null, cancelRequested: cancelled, finishedAt: now() });
    broadcast("sync", { kind: "plan", cancelled });
  }
}

/* ---------------------------------------------------------------- Seguridad */
// Contraseña opcional del panel (obligatoria si se expone fuera de este equipo).
const PANEL_PASSWORD = process.env.NIRO_PANEL_PASSWORD || "";
const SESSION_SECRET = process.env.NIRO_SESSION_SECRET || createHash("sha256").update(`niro:${PANEL_PASSWORD}:${PROFILE_PATH}`).digest("hex");
const SESSION_DAYS = 14;
// Hosts aceptados en la cabecera Host: evita ataques de DNS rebinding.
const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", HOST, ...(process.env.NIRO_ALLOWED_HOSTS || "").split(",").map((item) => item.trim()).filter(Boolean)]);
const loginAttempts = new Map();

function signSession(issuedAt) {
  return `${issuedAt}.${createHmac("sha256", SESSION_SECRET).update(`session:${issuedAt}`).digest("hex")}`;
}

function validSession(token) {
  const [issuedAt, signature] = String(token || "").split(".");
  if (!issuedAt || !signature || Date.now() - Number(issuedAt) > SESSION_DAYS * 86_400_000) return false;
  const expected = Buffer.from(signSession(issuedAt).split(".")[1]);
  const received = Buffer.from(signature);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function cookieValue(request, name) {
  const match = String(request.headers.cookie || "").match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

function isAuthenticated(request) {
  return !PANEL_PASSWORD || validSession(cookieValue(request, "niro_session"));
}

function applySecurityHeaders(response) {
  response.setHeader("x-content-type-options", "nosniff");
  // SAMEORIGIN: Niro (mismo dominio) muestra el panel dentro de su propio layout en un iframe.
  response.setHeader("x-frame-options", "SAMEORIGIN");
  response.setHeader("content-security-policy", "frame-ancestors 'self'");
  response.setHeader("referrer-policy", "same-origin");
  response.setHeader("cross-origin-opener-policy", "same-origin");
}

// Devuelve un mensaje de rechazo o null si la petición es aceptable.
function rejectRequest(request, url) {
  const hostname = String(request.headers.host || "").replace(/:\d+$/, "");
  if (!ALLOWED_HOSTS.has(hostname)) return [421, "Host no permitido."];
  if (["POST", "PATCH", "PUT", "DELETE"].includes(request.method)) {
    // Solo JSON: obliga a un preflight CORS, que este servidor nunca aprueba.
    if (!/^application\/json\b/i.test(request.headers["content-type"] || "")) return [415, "Las acciones deben enviarse como JSON."];
    const origin = request.headers.origin;
    // `url` siempre se arma con base "http://..." (ver más abajo), así que su protocolo no sirve
    // acá detrás de un proxy HTTPS: se usa el que puso el proxy (X-Forwarded-Proto) si vino.
    const proto = request.headers["x-forwarded-proto"] || url.protocol.replace(/:$/, "");
    if (origin && origin !== `${proto}://${request.headers.host}`) return [403, "Origen no permitido."];
  }
  return null;
}

async function handleLogin(request, response) {
  const ip = request.socket.remoteAddress || "local";
  const attempts = (loginAttempts.get(ip) || []).filter((time) => Date.now() - time < 15 * 60_000);
  if (attempts.length >= 8) return sendJson(response, 429, { ok: false, error: "Demasiados intentos. Esperá unos minutos." });
  const body = await readJson(request);
  const expected = Buffer.from(createHash("sha256").update(PANEL_PASSWORD).digest("hex"));
  const received = Buffer.from(createHash("sha256").update(String(body.password || "")).digest("hex"));
  if (!PANEL_PASSWORD || !timingSafeEqual(expected, received)) {
    loginAttempts.set(ip, [...attempts, Date.now()]);
    return sendJson(response, 401, { ok: false, error: "Contraseña incorrecta." });
  }
  loginAttempts.delete(ip);
  const secure = request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  response.setHeader("set-cookie", `niro_session=${encodeURIComponent(signSession(Date.now()))}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86_400}${secure}`);
  return sendJson(response, 200, { ok: true });
}

// Las lecturas (GET) llevan una huella del contenido: si el navegador ya tiene esa misma respuesta, se contesta
// "sin cambios" (304) y no se vuelve a descargar. El panel pide todas sus listas cada vez que algo cambia, y la
// mayoría no cambió.
function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  const known = response.niroIfNoneMatch;
  if (status === 200 && known !== undefined) {
    const etag = `"${createHash("sha1").update(body).digest("base64url")}"`;
    if (known && known.split(",").some((item) => item.trim().replace(/^W\//, "") === etag)) {
      response.writeHead(304, { etag, "cache-control": "private, no-cache" });
      return response.end();
    }
    response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-cache", etag });
    return response.end(body);
  }
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(body);
}

// Página de una lista: { items, total, page, pages, pageSize }.
function pageOf(list, url, { defaultSize = 25, maxSize = 200 } = {}) {
  const pageSize = Math.max(1, Math.min(maxSize, Number(url.searchParams.get("pageSize")) || defaultSize));
  const pages = Math.max(1, Math.ceil(list.length / pageSize));
  const page = Math.max(1, Math.min(pages, Number(url.searchParams.get("page")) || 1));
  return { items: list.slice((page - 1) * pageSize, page * pageSize), total: list.length, page, pages, pageSize };
}

// Resumen de la respuesta con IA de un aviso, para mostrarlo en la bandeja de Notificaciones y en Messenger.
function aiSummary(interaction) {
  if (!interaction) return null;
  return { id: interaction.id, status: interaction.status, mode: interaction.mode || null, reply: interaction.sentText || interaction.finalReply || interaction.suggestion || null, reason: interaction.reason || null, error: interaction.error || null, sentAt: interaction.sentAt || null, voice: interaction.voice || null, category: interaction.category || null, threadKey: interaction.threadKey };
}

// Qué necesita el módulo de IA para funcionar: se muestra como lista de control en el panel.
function aiRequirements() {
  const sync = syncSettings();
  const channels = ai.settings().channels;
  return {
    monitor: monitorState.enabled,
    monitorError: monitorState.lastError || null,
    notifications: sync.monitorNotifications !== false,
    chats: sync.monitorChats !== false,
    needsNotifications: channels.comments || channels.mentions || channels.marketplace,
    needsChats: channels.messenger,
    session: facebook.sessionCheck?.loggedOut !== true,
    browserOpen: facebook.isOpen,
    lastScanAt: store.meta.lastScanAt || null,
  };
}

// Une los fragmentos como bytes: un carácter UTF-8 puede quedar partido entre dos.
async function readRaw(request, limit = Infinity) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error("El cuerpo de la petición es demasiado grande.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(request) {
  const body = await readRaw(request);
  return body ? JSON.parse(body) : {};
}

// Compara secretos sin filtrar su largo ni su contenido por tiempos de respuesta.
function sameSecret(received, expected) {
  if (!received || !expected) return false;
  const left = createHash("sha256").update(String(received)).digest();
  const right = createHash("sha256").update(String(expected)).digest();
  return timingSafeEqual(left, right);
}

// settleMs: al vencer, en vez de soltar enseguida (la tarea seguiría corriendo de fondo sobre el mismo navegador
// mientras arranca la siguiente), se espera hasta settleMs más a que la tarea termine y se devuelve su resultado
// real. Se usa con un corte cooperativo (facebook.taskDeadline) para que la tarea termine sola.
async function runWithTimeout(task, milliseconds, message, { settleMs = 0 } = {}) {
  let timer;
  const running = Promise.resolve().then(task);
  try {
    return await Promise.race([
      running,
      new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(message), { timedOut: true })), milliseconds); }),
    ]);
  } catch (error) {
    if (!error?.timedOut || !settleMs) throw error;
    let settleTimer;
    const outcome = await Promise.race([
      running.then((value) => ({ value }), (failure) => ({ failure })),
      new Promise((resolve) => { settleTimer = setTimeout(() => resolve(null), settleMs); }),
    ]).finally(() => clearTimeout(settleTimer));
    if (!outcome) throw error;
    if (outcome.failure) throw outcome.failure;
    return outcome.value;
  } finally {
    clearTimeout(timer);
  }
}

// Corre una publicación de Instagram con corte cooperativo: la tarea deja de apretar "Publicar" o de verificar
// 20 s antes del límite, y el límite espera hasta 2 min a que termine de verdad antes de soltar el navegador.
async function runInstagramTask(task, milliseconds, message) {
  facebook.taskDeadline = Date.now() + milliseconds - 20_000;
  try {
    return await runWithTimeout(task, milliseconds, message, { settleMs: 120_000 });
  } finally {
    facebook.taskDeadline = null;
  }
}

/* ------------------------------------------------ CRM: webhooks de formularios */
const META_GRAPH_VERSION = process.env.NIRO_META_GRAPH_VERSION || "v23.0";

function leadContactFields(fields) {
  const find = (pattern) => fields.find((field) => pattern.test(field.name))?.value || null;
  const first = find(/^(first_name|nombre)$/i);
  const last = find(/^(last_name|apellido)$/i);
  return {
    name: find(/^(full_name|nombre_completo|name|fullname)$/i) || [first, last].filter(Boolean).join(" ") || null,
    phone: find(/phone|tel[eé]fono|celular|whatsapp/i),
    email: find(/e-?mail|correo/i),
  };
}

// Meta solo avisa el leadgen_id: los datos se piden a la Graph API con el token de la página.
async function receiveMetaLead(value) {
  const token = process.env.NIRO_META_PAGE_TOKEN;
  let fields = [];
  let attribution = { pageId: value.page_id || null, formId: value.form_id ? String(value.form_id) : null, adId: value.ad_id ? String(value.ad_id) : null };
  if (token && value.leadgen_id) {
    const response = await fetch(`https://graph.facebook.com/${META_GRAPH_VERSION}/${encodeURIComponent(value.leadgen_id)}?fields=created_time,field_data,ad_id,ad_name,adset_name,campaign_id,campaign_name,form_id&access_token=${encodeURIComponent(token)}`, { signal: AbortSignal.timeout(20_000) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error?.message || `Graph API HTTP ${response.status}`);
    fields = (data.field_data || []).map((field) => ({ name: String(field.name), value: (field.values || []).join(", ") }));
    attribution = { ...attribution, campaign: data.campaign_name || null, campaignId: data.campaign_id || null, adName: data.ad_name || null, adsetName: data.adset_name || null, formId: data.form_id || attribution.formId };
  } else {
    fields = [{ name: "Aviso", value: "Definí NIRO_META_PAGE_TOKEN para traer nombre, teléfono y correo del formulario." }];
  }
  const person = leadContactFields(fields);
  return crm.captureLead({ provider: "meta", leadId: String(value.leadgen_id || ""), ...person, fields, attribution, receivedAt: value.created_time ? new Date(Number(value.created_time) * 1000).toISOString() : null });
}

async function crmWebhook(request, response, url, path) {
  if (path === "/webhooks/meta" && request.method === "GET") {
    const token = process.env.NIRO_META_VERIFY_TOKEN;
    if (!token) return sendJson(response, 503, { ok: false, error: "Webhook de Meta no configurado (NIRO_META_VERIFY_TOKEN)." });
    if (url.searchParams.get("hub.mode") !== "subscribe" || !sameSecret(url.searchParams.get("hub.verify_token"), token)) return sendJson(response, 403, { ok: false, error: "Token de verificación inválido." });
    response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
    return response.end(url.searchParams.get("hub.challenge") || "");
  }
  if (request.method !== "POST") return sendJson(response, 405, { ok: false, error: "Método no permitido." });
  let raw;
  try {
    raw = await readRaw(request, 1_000_000);
    JSON.parse(raw || "{}");
  } catch (error) {
    return sendJson(response, /grande/.test(error.message) ? 413 : 400, { ok: false, error: /grande/.test(error.message) ? error.message : "El cuerpo no es JSON válido." });
  }
  if (path === "/webhooks/meta") {
    const secret = process.env.NIRO_META_APP_SECRET;
    if (!secret) return sendJson(response, 503, { ok: false, error: "Webhook de Meta no configurado (NIRO_META_APP_SECRET)." });
    const expected = `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
    if (!sameSecret(request.headers["x-hub-signature-256"], expected)) return sendJson(response, 401, { ok: false, error: "Firma inválida." });
    const payload = JSON.parse(raw || "{}");
    const leads = (payload.entry || []).flatMap((entry) => (entry.changes || []).filter((change) => change.field === "leadgen").map((change) => change.value || {}));
    // Meta espera la respuesta en segundos: los datos se buscan después.
    sendJson(response, 200, { ok: true, received: leads.length });
    for (const lead of leads) await receiveMetaLead(lead).catch((error) => console.error("[crm] formulario de Meta", error.message));
    return;
  }
  if (path === "/webhooks/google") {
    const key = process.env.NIRO_GOOGLE_LEAD_KEY;
    if (!key) return sendJson(response, 503, { ok: false, error: "Webhook de Google Ads no configurado (NIRO_GOOGLE_LEAD_KEY)." });
    const payload = JSON.parse(raw || "{}");
    if (!sameSecret(payload.google_key, key)) return sendJson(response, 401, { ok: false, error: "Clave inválida." });
    const fields = (payload.user_column_data || []).map((column) => ({ name: String(column.column_id || column.column_name || "campo").toLowerCase(), value: String(column.string_value ?? "") }));
    const person = leadContactFields(fields);
    await crm.captureLead({ provider: "google", leadId: String(payload.lead_id || ""), ...person, fields: payload.is_test ? [...fields, { name: "Prueba", value: "Lead de prueba de Google Ads" }] : fields, attribution: { campaignId: payload.campaign_id ? String(payload.campaign_id) : null, formId: payload.form_id ? String(payload.form_id) : null, adId: payload.creative_id ? String(payload.creative_id) : null, adgroupId: payload.adgroup_id ? String(payload.adgroup_id) : null, gclid: payload.gcl_id || null } });
    return sendJson(response, 200, {});
  }
  if (path === "/webhooks/web") {
    const token = process.env.NIRO_WEB_FORM_TOKEN;
    if (!token) return sendJson(response, 503, { ok: false, error: "Formulario web no configurado (NIRO_WEB_FORM_TOKEN)." });
    const payload = JSON.parse(raw || "{}");
    if (!sameSecret(request.headers["x-niro-token"] || payload.token, token)) return sendJson(response, 401, { ok: false, error: "Token inválido." });
    const fields = Object.entries(payload.fields && typeof payload.fields === "object" ? payload.fields : {}).map(([name, value]) => ({ name: cleanText(name, 60), value: cleanText(value, 500) }));
    if (payload.message) fields.unshift({ name: "Mensaje", value: cleanText(payload.message, 1_000) });
    const result = await crm.captureLead({ provider: "web", leadId: payload.id ? String(payload.id) : null, name: payload.name, phone: payload.phone, email: payload.email, fields, attribution: { campaign: payload.campaign || null, formName: payload.form || payload.source || "Formulario web", boardId: payload.boardId || null } });
    return sendJson(response, 200, { ok: true, duplicate: Boolean(result.duplicate) });
  }
  return sendJson(response, 404, { ok: false, error: "Webhook no encontrado." });
}

async function crmApi(request, response, url) {
  const path = url.pathname.replace(/^\/api\/crm/, "");
  if (path.startsWith("/webhooks/")) return crmWebhook(request, response, url, path);
  const body = ["POST", "PATCH", "DELETE"].includes(request.method) ? await readJson(request) : {};
  const attempt = async (task, status = 400) => {
    try {
      return sendJson(response, 200, { ok: true, ...(await task()) });
    } catch (error) {
      return sendJson(response, status, { ok: false, error: error.message });
    }
  };
  const { method } = request;
  if (method === "GET" && path === "/state") return sendJson(response, 200, { ok: true, ...crm.boardState(url.searchParams.get("boardId")) });
  if (method === "PATCH" && path === "/settings") return attempt(async () => ({ settings: await crm.updateSettings(body) }));
  if (method === "POST" && path === "/boards") return attempt(async () => ({ board: await crm.saveBoard(body) }));
  if (method === "POST" && path === "/stages") return attempt(async () => ({ stage: await crm.saveStage(body) }));
  if (method === "POST" && path === "/stages/reorder") return attempt(async () => { await crm.reorderStages(Array.isArray(body.ids) ? body.ids : []); return {}; });
  if (method === "POST" && path === "/opportunities") return attempt(async () => ({ opportunity: await crm.createManual(body, body.actor) }));
  if (method === "GET" && path === "/tasks") return sendJson(response, 200, { ok: true, tasks: crm.tasksList({ scope: url.searchParams.get("scope") || "open" }) });
  if (method === "POST" && path === "/tasks") return attempt(async () => ({ task: await crm.saveTask(body, body.actor) }));
  if (method === "GET" && path === "/contacts") return sendJson(response, 200, { ok: true, contacts: crm.contactsList({ q: url.searchParams.get("q") || "", duplicates: url.searchParams.get("duplicates") === "1" }) });
  if (method === "POST" && path === "/contacts/merge") return attempt(async () => ({ contact: await crm.mergeContacts(body.targetId, body.sourceId, body.actor) }));
  if (method === "POST" && path === "/contacts/dismiss-duplicate") return attempt(async () => { await crm.dismissDuplicate(body.contactId, body.otherId); return {}; });
  if (method === "POST" && path === "/capture/chat") return attempt(async () => crm.captureChat(body.chatId, { boardId: body.boardId, actor: body.actor }));
  if (method === "POST" && path === "/capture/event") return attempt(async () => crm.captureEventManual(body.eventId, { boardId: body.boardId, actor: body.actor }));
  if (method === "POST" && path === "/campaigns/preview") return attempt(async () => crm.previewCampaign(body));
  if (method === "GET" && path === "/campaigns") return sendJson(response, 200, { ok: true, campaigns: store.crmCampaigns.slice(0, 200) });
  if (method === "POST" && path === "/campaigns") return attempt(async () => ({ campaign: await crm.saveCampaign(body, body.actor) }));
  if (method === "GET" && path === "/reports") return sendJson(response, 200, { ok: true, report: crm.reports({ boardId: url.searchParams.get("boardId"), from: url.searchParams.get("from"), to: url.searchParams.get("to") }) });
  if (method === "GET" && path === "/webhooks-status") {
    return sendJson(response, 200, { ok: true, meta: Boolean(process.env.NIRO_META_VERIFY_TOKEN && process.env.NIRO_META_APP_SECRET), metaToken: Boolean(process.env.NIRO_META_PAGE_TOKEN), google: Boolean(process.env.NIRO_GOOGLE_LEAD_KEY), web: Boolean(process.env.NIRO_WEB_FORM_TOKEN) });
  }
  let match = path.match(/^\/boards\/([\w-]+)$/);
  if (method === "DELETE" && match) return attempt(async () => { await crm.deleteBoard(match[1]); return {}; });
  match = path.match(/^\/stages\/([\w-]+)$/);
  if (method === "DELETE" && match) return attempt(async () => { await crm.deleteStage(match[1], body.moveTo || null, body.actor); return {}; });
  match = path.match(/^\/opportunities\/([\w-]+)$/);
  if (match && method === "GET") {
    const detail = crm.opportunityDetail(match[1]);
    return detail ? sendJson(response, 200, { ok: true, ...detail }) : sendJson(response, 404, { ok: false, error: "Tarjeta no encontrada." });
  }
  if (match && method === "PATCH") return attempt(async () => ({ opportunity: await crm.updateOpportunity(match[1], body, body.actor) }));
  if (match && method === "DELETE") return attempt(async () => { await crm.deleteOpportunity(match[1]); return {}; });
  match = path.match(/^\/opportunities\/([\w-]+)\/(move|notes)$/);
  if (match && method === "POST") return attempt(async () => (match[2] === "move" ? crm.moveOpportunity(match[1], body) : { activity: await crm.addNote(match[1], { ...body, mediaIds: mediaIdsFrom(body.mediaIds || []) }) }));
  match = path.match(/^\/history\/([\w-]+)$/);
  if (match && method === "PATCH") return attempt(async () => ({ history: await crm.setHistoryReason(match[1], body.reason) }));
  match = path.match(/^\/tasks\/([\w-]+)$/);
  if (match && method === "PATCH") return attempt(async () => ({ task: await crm.saveTask({ ...body, id: match[1] }, body.actor) }));
  match = path.match(/^\/contacts\/([\w-]+)$/);
  if (match && method === "PATCH") return attempt(async () => ({ contact: await crm.updateContact(match[1], body, body.actor) }));
  if (match && method === "DELETE") return attempt(async () => crm.deleteContact(match[1]));
  match = path.match(/^\/campaigns\/([\w-]+)\/recipients$/);
  if (match && method === "GET") {
    const rows = crm.campaignRecipients(match[1]);
    if (url.searchParams.get("format") !== "csv") return sendJson(response, 200, { ok: true, recipients: rows });
    const records = rows.map((row) => ({ nombre: row.name, telefono: row.phone || "", correo: row.email || "", canal: row.channel, estado: row.status === "eligible" ? "disponible" : "excluido", motivo: row.reason || "" }));
    response.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="niro-campana-${match[1].slice(0, 8)}.csv"`, "cache-control": "no-store" });
    return response.end(`﻿${recordsAsCsv(records)}`);
  }
  return sendJson(response, 404, { ok: false, error: "Ruta del CRM no encontrada." });
}

async function api(request, response, url) {
  console.log(`[api] ${request.method} ${url.pathname}`);
  if (request.method === "GET") response.niroIfNoneMatch = String(request.headers["if-none-match"] || "");
  if (url.pathname.startsWith("/api/crm/")) return crmApi(request, response, url);
  if (request.method === "GET" && url.pathname === "/api/status") {
    return sendJson(response, 200, {
      ok: true,
      browserOpen: facebook.isOpen,
      sessionCheck: facebook.sessionCheck || null,
      browserMode: facebook.mode || null,
      headless: facebook.headless,
      remoteView: REMOTE_VIEW,
      browserUrl: facebook.lastUrl,
      browserRegion: store.meta.browser?.region || null,
      browserLaunchedRegion: facebook.launchedRegion || null,
      profilePath: PROFILE_PATH,
      lastScanAt: store.meta.lastScanAt,
      eventCount: visibleEvents().length,
      draftCount: store.drafts.length,
      groupCount: store.groups.length,
      pageCount: store.pages.length,
      chatCount: store.chats.length,
      messageCount: store.messages.length,
      profile: store.profile,
      scheduleCount: store.schedules.length,
      pendingScheduleCount: pendingScheduleCount(),
      groupRateLimit: store.meta.groupRateLimit && (Date.now() - Date.parse(store.meta.groupRateLimit.at) < 12 * 3600 * 1000) ? store.meta.groupRateLimit : null,
      identityCheck: store.meta.identityCheck && (Date.now() - Date.parse(store.meta.identityCheck.at) < 48 * 3600 * 1000) ? store.meta.identityCheck : null,
      groupRecheck: groupRecheckState,
      messengerWarning: facebook.messengerWarning || null,
      lastInventoryAt: store.meta.lastInventoryAt,
      lastChatSyncAt: store.meta.lastChatSyncAt,
      scanInProgress,
      monitor: { ...monitorState, intervalSeconds: POLL_SECONDS },
      scheduler: { ...schedulerState, intervalSeconds: SCHEDULE_SECONDS },
      publicationCount: store.publications.length,
      postCount: store.posts.length,
      lastPostSyncAt: store.meta.lastPostSyncAt,
      actionInProgress,
      bulkRunning: bulkRuns.size,
      storage: pgStore
        ? { engine: "postgresql", lastSavedAt: pgStore.lastSavedAt, lastError: pgStore.lastError }
        : { engine: "json", path: STORE_PATH },
      authEnabled: Boolean(PANEL_PASSWORD),
      ai: { enabled: ai.settings().enabled, emergencyStop: ai.settings().emergencyStop, mode: ai.settings().mode, channels: ai.settings().channels, pending: store.aiInteractions.filter((item) => item.status === "pending").length },
      sync: { running: syncState.running, current: syncState.current, detail: syncState.detail, done: syncState.done, total: syncState.total },
      explorer: {
        attention: store.discoveredGroups.filter((group) => group.status === "attention").length,
        scheduled: store.groupJoinTasks.filter((task) => task.status === "scheduled").length,
        running: explorerJob.running,
      },
      crm: {
        open: store.crmOpportunities.filter((item) => item.status === "open").length,
        tasksOverdue: store.crmTasks.filter((task) => task.status === "open" && Date.parse(task.dueAt) <= Date.now()).length,
      },
      safeMode: true,
    });
  }

  if (request.method === "GET" && url.pathname === "/api/stream") {
    response.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    response.write(": conectado\n\n");
    streamClients.add(response);
    const heartbeat = setInterval(() => response.write(": ping\n\n"), 25_000);
    request.on("close", () => {
      clearInterval(heartbeat);
      streamClients.delete(response);
    });
    return;
  }

  /* ------------------------------------------------ Instagram */
  /* ---------------------------------------------------------- Explorar grupos */
  if (request.method === "GET" && url.pathname === "/api/explorer/state") {
    return sendJson(response, 200, {
      ok: true,
      statuses: GROUP_STATUSES,
      segments: store.groupSegments,
      groups: store.discoveredGroups,
      tasks: [...store.groupJoinTasks].sort((a, b) => String(b.runAt).localeCompare(String(a.runAt))).slice(0, 500),
      settings: { paused: Boolean(store.meta.groupsExplorer?.paused) },
      job: explorerJob,
      account: store.profile?.name || null,
    });
  }
  if (request.method === "POST" && url.pathname === "/api/explorer/segments") {
    try {
      const segment = await explorer.saveSegment(await readJson(request));
      broadcast("groups-explorer", { kind: "segments" });
      return sendJson(response, 200, { ok: true, segment });
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: error.message });
    }
  }
  const segmentMatch = url.pathname.match(/^\/api\/explorer\/segments\/([\w-]+)$/);
  if (request.method === "DELETE" && segmentMatch) {
    try {
      await explorer.deleteSegment(segmentMatch[1]);
      broadcast("groups-explorer", { kind: "segments" });
      return sendJson(response, 200, { ok: true });
    } catch (error) {
      return sendJson(response, 404, { ok: false, error: error.message });
    }
  }
  if (request.method === "POST" && ["/api/explorer/search", "/api/explorer/check", "/api/explorer/about"].includes(url.pathname)) {
    if (explorerJob.running) return sendJson(response, 409, { ok: false, error: "Ya hay una búsqueda o revisión en curso." });
    if (syncState.running) return sendJson(response, 409, { ok: false, error: "Esperá a que termine la sincronización." });
    if (!facebook.isOpen) return sendJson(response, 409, { ok: false, error: "Conectá Facebook antes de explorar grupos." });
    const body = await readJson(request);
    const kind = url.pathname.split("/").pop();
    const onProgress = (detail) => { explorerJob.detail = detail; broadcast("groups-explorer", { kind: "progress", detail }); };
    let task;
    if (kind === "search") {
      const ids = Array.isArray(body.segmentIds) ? body.segmentIds : [body.segmentId];
      const segments = ids.map((id) => store.groupSegments.find((item) => item.id === id)).filter(Boolean);
      if (!segments.length) return sendJson(response, 404, { ok: false, error: "Elegí un segmento para buscar." });
      task = async () => {
        const totals = { added: 0, seen: 0 };
        for (const segment of segments) {
          if (facebook.cancelRequested) break;
          const result = await explorer.searchSegment(segment.id, { onProgress: (detail) => onProgress(`${segment.name} · ${detail}`) });
          totals.added += result.added;
          totals.seen += result.seen;
        }
        return totals;
      };
    } else if (kind === "check") {
      task = () => explorer.checkMemberships({ onProgress });
    } else {
      const ids = (Array.isArray(body.groupIds) ? body.groupIds : []).slice(0, 50);
      const groups = ids.map((id) => store.discoveredGroups.find((item) => item.id === id)).filter(Boolean);
      if (!groups.length) return sendJson(response, 404, { ok: false, error: "Elegí al menos un grupo." });
      task = async () => {
        for (let index = 0; index < groups.length; index += 1) {
          if (facebook.cancelRequested) break;
          onProgress(`${index + 1}/${groups.length} · ${groups[index].name}`);
          await explorer.waitForBrowser(() => explorer.readAbout(groups[index]));
          await persist();
        }
        return { read: groups.length };
      };
    }
    facebook.cancelRequested = false;
    Object.assign(explorerJob, { running: true, kind, detail: "Iniciando…", error: null, result: null, startedAt: now() });
    broadcast("groups-explorer", { kind: "job" });
    task()
      .then((result) => { explorerJob.result = result; })
      .catch((error) => { explorerJob.error = readableError(error); })
      .finally(async () => {
        facebook.cancelRequested = false;
        Object.assign(explorerJob, { running: false, detail: null, finishedAt: now() });
        await persist().catch(() => {});
        broadcast("groups-explorer", { kind: "job" });
      });
    return sendJson(response, 202, { ok: true, job: explorerJob });
  }
  if (request.method === "POST" && url.pathname === "/api/explorer/cancel") {
    if (!explorerJob.running) return sendJson(response, 200, { ok: true, idle: true });
    facebook.cancelRequested = true;
    explorerJob.detail = "Deteniendo…";
    broadcast("groups-explorer", { kind: "progress", detail: explorerJob.detail });
    return sendJson(response, 200, { ok: true });
  }
  if (request.method === "POST" && url.pathname === "/api/explorer/groups/status") {
    const body = await readJson(request);
    const allowed = ["review", "selected", "discarded", "rejected", "member", "requested"];
    if (!allowed.includes(body.status)) return sendJson(response, 400, { ok: false, error: "Estado no válido." });
    const ids = new Set(Array.isArray(body.groupIds) ? body.groupIds : []);
    let changed = 0;
    for (const group of store.discoveredGroups) {
      if (!ids.has(group.id)) continue;
      group.status = body.status;
      group.updatedAt = now();
      if (body.status === "requested") group.requestedAt = group.requestedAt || now();
      if (body.status === "member") {
        group.memberSince = group.memberSince || now();
        explorer.adoptGroup(group);
      }
      changed += 1;
    }
    // Un grupo descartado o ya resuelto no debe seguir en la agenda.
    if (body.status !== "selected") {
      for (const task of store.groupJoinTasks) if (ids.has(task.groupId) && task.status === "scheduled") Object.assign(task, { status: "cancelled", note: "Cancelada al cambiar el estado del grupo." });
    }
    await persist();
    broadcast("groups-explorer", { kind: "groups" });
    return sendJson(response, 200, { ok: true, changed });
  }
  if (request.method === "POST" && url.pathname === "/api/explorer/groups/delete") {
    const body = await readJson(request);
    const ids = new Set(Array.isArray(body.groupIds) ? body.groupIds : []);
    const before = store.discoveredGroups.length;
    store.discoveredGroups = store.discoveredGroups.filter((group) => !ids.has(group.id));
    store.groupJoinTasks = store.groupJoinTasks.filter((task) => !(ids.has(task.groupId) && task.status === "scheduled"));
    await persist();
    broadcast("groups-explorer", { kind: "groups" });
    return sendJson(response, 200, { ok: true, removed: before - store.discoveredGroups.length });
  }
  if (request.method === "POST" && url.pathname === "/api/explorer/schedule") {
    try {
      const body = await readJson(request);
      const tasks = await explorer.scheduleJoins({ groupIds: Array.isArray(body.groupIds) ? body.groupIds : [], startDate: body.startDate, perDay: body.perDay, fromHour: body.fromHour, toHour: body.toHour });
      return sendJson(response, 200, { ok: true, tasks });
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: error.message });
    }
  }
  if (request.method === "POST" && url.pathname === "/api/explorer/tasks/cancel") {
    const body = await readJson(request);
    const ids = new Set(Array.isArray(body.taskIds) ? body.taskIds : []);
    let cancelled = 0;
    for (const task of store.groupJoinTasks) {
      if (!ids.has(task.id) || task.status !== "scheduled") continue;
      Object.assign(task, { status: "cancelled", note: "Cancelada por el usuario." });
      const group = store.discoveredGroups.find((item) => item.id === task.groupId);
      if (group?.status === "scheduled") group.status = "selected";
      cancelled += 1;
    }
    await persist();
    broadcast("groups-explorer", { kind: "tasks" });
    return sendJson(response, 200, { ok: true, cancelled });
  }
  if (request.method === "POST" && url.pathname === "/api/explorer/tasks/clear") {
    const before = store.groupJoinTasks.length;
    store.groupJoinTasks = store.groupJoinTasks.filter((task) => task.status === "scheduled");
    await persist();
    broadcast("groups-explorer", { kind: "tasks" });
    return sendJson(response, 200, { ok: true, removed: before - store.groupJoinTasks.length });
  }
  // Preguntas de ingreso y reglas las completa la persona: se abre el grupo con ventana visible.
  if (request.method === "POST" && url.pathname === "/api/explorer/open") {
    const body = await readJson(request);
    const group = store.discoveredGroups.find((item) => item.id === body.groupId);
    if (!group) return sendJson(response, 404, { ok: false, error: "Grupo no encontrado." });
    const busy = busyMessage();
    if (busy) return sendJson(response, 409, { ok: false, error: busy });
    try {
      if (facebook.headless) await facebook.setHeadless(false);
      await facebook.openUrl(group.url);
      return sendJson(response, 200, { ok: true, message: `Se abrió ${group.name} en la ventana de Niro. Completá las preguntas o reglas, enviá la solicitud y después volvé a segundo plano y presioná “Revisar ahora”.` });
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: readableError(error) });
    }
  }
  if (request.method === "POST" && url.pathname === "/api/explorer/settings") {
    const body = await readJson(request);
    store.meta.groupsExplorer = { ...(store.meta.groupsExplorer || {}), paused: Boolean(body.paused) };
    await persist();
    broadcast("groups-explorer", { kind: "settings" });
    return sendJson(response, 200, { ok: true, settings: store.meta.groupsExplorer });
  }

  if (request.method === "GET" && url.pathname === "/api/whatsapp/state") {
    return sendJson(response, 200, { ok: true, ...(await whatsappState(url.searchParams.get("force") === "1")) });
  }
  // Biblioteca de imágenes de Niro (solo las aprobadas): el composer las lista y adjunta la elegida.
  if (request.method === "GET" && url.pathname === "/api/niro-media") {
    if (!NIRO_ORG_ID || !PANEL_PASSWORD) return sendJson(response, 200, { ok: true, available: false, assets: [] });
    try {
      const upstream = await fetch(`${NIRO_API_URL}/api/facebook/internal/media`, { headers: { "x-niro-internal": PANEL_PASSWORD, "x-niro-org": NIRO_ORG_ID }, signal: AbortSignal.timeout(20_000) });
      const payload = await upstream.json().catch(() => ({}));
      if (!upstream.ok) return sendJson(response, 200, { ok: true, available: false, assets: [], error: payload?.error?.message || payload?.error || `Niro respondió ${upstream.status}` });
      return sendJson(response, 200, { ok: true, available: true, assets: Array.isArray(payload.assets) ? payload.assets : [] });
    } catch {
      return sendJson(response, 200, { ok: true, available: false, assets: [], error: "Niro no responde en este momento." });
    }
  }
  const niroMediaFile = url.pathname.match(/^\/api\/niro-media\/([A-Za-z0-9_-]{8,64})\/file$/);
  if (request.method === "GET" && niroMediaFile) {
    if (!NIRO_ORG_ID || !PANEL_PASSWORD) return sendJson(response, 404, { ok: false, error: "Biblioteca no disponible." });
    const headers = { "x-niro-internal": PANEL_PASSWORD, "x-niro-org": NIRO_ORG_ID };
    const upstream = await fetch(`${NIRO_API_URL}/api/facebook/internal/media/${niroMediaFile[1]}/file`, { headers, signal: AbortSignal.timeout(60_000) }).catch(() => null);
    if (!upstream || !upstream.ok) return sendJson(response, upstream?.status === 409 ? 409 : 404, { ok: false, error: upstream?.status === 409 ? "La imagen no está aprobada en Niro." : "No se pudo traer la imagen de Niro." });
    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (url.searchParams.get("use") === "1") fetch(`${NIRO_API_URL}/api/facebook/internal/media/${niroMediaFile[1]}/used`, { method: "POST", headers, signal: AbortSignal.timeout(10_000) }).catch(() => {});
    response.writeHead(200, { "Content-Type": upstream.headers.get("content-type") || "image/png", "Content-Length": buffer.length, "Cache-Control": "private, max-age=600" });
    return response.end(buffer);
  }
  if (request.method === "GET" && url.pathname === "/api/instagram/accounts") {
    return sendJson(response, 200, { ok: true, accounts: instagram.accounts(), state: instagramState });
  }
  if (request.method === "POST" && url.pathname === "/api/instagram/discover") {
    // Si ya hay una revisión en curso no es un error: el panel recibe el aviso "done" cuando termina.
    if (instagramState.running) return sendJson(response, 202, { ok: true, state: instagramState, alreadyRunning: true });
    // Chrome se cierra solo cuando no hay trabajo: se abre para revisar (como al publicar), salvo con la sesión cerrada.
    if (!facebook.isOpen) {
      if (facebook.sessionCheck?.loggedOut) return sendJson(response, 409, { ok: false, error: "La sesión de Facebook está cerrada: iniciá sesión (Conexiones → Facebook) y después revisá Instagram." });
      try { await facebook.open(); } catch (error) { return sendJson(response, 409, { ok: false, error: `No se pudo abrir Facebook para revisar Instagram: ${error.message}` }); }
    }
    const body = await readJson(request);
    Object.assign(instagramState, { running: true, detail: "Iniciando…", error: null });
    instagram.discover({ pageIds: Array.isArray(body.pageIds) ? body.pageIds : null, onProgress: (detail) => { instagramState.detail = detail; broadcast("instagram", { kind: "progress", detail }); } })
      .catch((error) => { instagramState.error = error.message; })
      .finally(() => { Object.assign(instagramState, { running: false, detail: null, finishedAt: now() }); broadcast("instagram", { kind: "done" }); });
    return sendJson(response, 202, { ok: true, state: instagramState });
  }
  if (request.method === "POST" && url.pathname === "/api/instagram/publish") {
    return exclusive(response, async () => {
      const body = await readJson(request);
      const [target] = instagramTargetsFrom([{ id: body.accountId, format: body.format }]);
      if (!target) return sendJson(response, 404, { ok: false, error: "La cuenta de Instagram no está conectada." });
      const caption = String(body.caption || "").trim().slice(0, 2_200);
      try {
        const result = await runInstagramTask(() => instagram.publish({ accountId: target.id, format: target.format, media: mediaIdsFrom(body.media), caption }), 6 * 60_000, "Instagram sigue procesando: revisá antes de reintentar para no duplicar.");
        recordPublication({ target, text: caption, media: body.media, url: result.url, aiConfig: await publicationAi(body.ai, caption) });
        await persist();
        return sendJson(response, 200, { ok: true, ...result });
      } catch (error) {
        recordPublication({ target, text: caption, media: body.media, status: "failed", error: error.message });
        await persist();
        await facebook.resetComposer().catch(() => {});
        return sendJson(response, 409, { ok: false, error: error.message, reconnect: Boolean(error.reconnect) });
      }
    });
  }

  // Prepara en Business Suite sin publicar (vista previa real / prueba).
  if (request.method === "POST" && url.pathname === "/api/instagram/prepare") {
    return exclusive(response, async () => {
      try {
        const body = await readJson(request);
        const result = await runWithTimeout(() => instagram.prepare(body), 180_000, "Business Suite tardó demasiado en preparar Instagram.");
        facebook.preparedPost = { kind: "instagram", accountId: body.accountId };
        return sendJson(response, 200, { ok: true, format: result.format, account: result.account.username, url: result.url });
      } catch (error) {
        if (/^(1|true)$/i.test(process.env.NIRO_DEBUG || "")) await facebook.homePage?.screenshot({ path: join(DATA_DIR, "debug-snapshot.png") }).catch(() => {});
        await facebook.resetComposer().catch(() => {});
        return sendJson(response, 409, { ok: false, error: error.message });
      }
    });
  }
  if (request.method === "POST" && url.pathname === "/api/instagram/connect") {
    // La vinculación la completa la persona en Business Suite (inicio de sesión de Instagram incluido).
    const body = await readJson(request);
    const page = store.pages.find((item) => item.id === body.pageId);
    if (!page) return sendJson(response, 404, { ok: false, error: "Página no encontrada." });
    const busy = busyMessage();
    if (busy) return sendJson(response, 409, { ok: false, error: busy });
    try {
      if (facebook.headless) await facebook.setHeadless(false);
      const remote = await facebook.getRemotePage();
      await workTab.run({ page: remote }, () => facebook.openUrl(`https://business.facebook.com/latest/settings/instagram_account?asset_id=${page.id}`));
      return sendJson(response, 200, { ok: true, message: `Se abrió Business Suite para vincular Instagram a ${page.name}. Al terminar, volvé a segundo plano y presioná “Revisar cuentas”.` });
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: error.message });
    }
  }

  /* ------------------------------------------------ Respuestas inteligentes */
  if (request.method === "GET" && url.pathname === "/api/ai/state") {
    return sendJson(response, 200, { ok: true, settings: ai.settings(), stats: ai.stats(), prompts: ai.prompts(), departments: await ai.departments(), requirements: aiRequirements() });
  }
  if (request.method === "PATCH" && url.pathname === "/api/ai/settings") {
    const before = ai.settings().enabled;
    const settings = await ai.updateSettings(await readJson(request));
    // Sin el monitoreo de avisos no llega ninguna interacción: al activar la IA se prende solo.
    let monitorStarted = false;
    if (!before && settings.enabled && !monitorState.enabled) {
      startMonitor();
      await saveAutomation({ monitor: true });
      monitorStarted = true;
    }
    return sendJson(response, 200, { ok: true, settings, monitorStarted, requirements: aiRequirements() });
  }
  if (request.method === "GET" && url.pathname === "/api/ai/interactions") {
    const status = url.searchParams.get("status");
    const category = url.searchParams.get("category");
    const channel = url.searchParams.get("channel");
    const thread = url.searchParams.get("thread");
    const items = store.aiInteractions.filter((item) => (!status || item.status === status) && (!category || item.category === category) && (!channel || item.channel === channel) && (!thread || item.threadKey === thread));
    const { items: interactions, ...paging } = pageOf(items, url, { defaultSize: 10, maxSize: 100 });
    return sendJson(response, 200, { ok: true, interactions, ...paging });
  }
  // Pausar o reanudar la IA en un chat o una publicación (desde Messenger o Notificaciones).
  if (request.method === "POST" && url.pathname === "/api/ai/threads/takeover") {
    try {
      const body = await readJson(request);
      const takeovers = await ai.setTakeover(String(body.threadKey || ""), body.release ? null : String(body.agent || store.profile?.name || "el equipo"));
      return sendJson(response, 200, { ok: true, takeovers });
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: error.message });
    }
  }
  const aiOneMatch = url.pathname.match(/^\/api\/ai\/interactions\/([^/]+)$/);
  if (request.method === "GET" && aiOneMatch) {
    const interaction = store.aiInteractions.find((item) => item.id === aiOneMatch[1]);
    if (!interaction) return sendJson(response, 404, { ok: false, error: "Interacción no encontrada." });
    return sendJson(response, 200, { ok: true, interaction });
  }
  const aiActionMatch = url.pathname.match(/^\/api\/ai\/interactions\/([^/]+)\/(approve|edit|ignore|derive|regenerate|retry|takeover|release)$/);
  if (request.method === "POST" && aiActionMatch) {
    try {
      const interaction = await ai.act(aiActionMatch[1], aiActionMatch[2], await readJson(request));
      return sendJson(response, 200, { ok: true, interaction });
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: error.message });
    }
  }
  if (request.method === "POST" && url.pathname === "/api/ai/prompts") {
    try {
      return sendJson(response, 200, { ok: true, prompt: await ai.savePrompt(await readJson(request)) });
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: error.message });
    }
  }
  const aiPromptMatch = url.pathname.match(/^\/api\/ai\/prompts\/([^/]+)$/);
  if (request.method === "DELETE" && aiPromptMatch) {
    try {
      return sendJson(response, 200, { ok: true, prompt: await ai.deletePrompt(aiPromptMatch[1]) });
    } catch (error) {
      return sendJson(response, 404, { ok: false, error: error.message });
    }
  }
  if (request.method === "POST" && url.pathname === "/api/ai/test") {
    try {
      return sendJson(response, 200, { ok: true, ...(await ai.test(await readJson(request))) });
    } catch (error) {
      return sendJson(response, 502, { ok: false, error: error.message });
    }
  }
  if (request.method === "POST" && url.pathname === "/api/ai/backfill") {
    if (!ai.settings().enabled) return sendJson(response, 409, { ok: false, error: "Activá primero las respuestas con IA." });
    const body = await readJson(request);
    return sendJson(response, 200, { ok: true, added: await ai.backfill(body.hours) });
  }
  if (request.method === "GET" && url.pathname === "/api/ai/leads") {
    const { items: leads, ...paging } = pageOf(store.leads, url, { defaultSize: 25 });
    return sendJson(response, 200, { ok: true, leads, ...paging });
  }
  if (request.method === "GET" && url.pathname === "/api/ai/audit") {
    const id = url.searchParams.get("interaction");
    const { items: audit, ...paging } = pageOf(store.aiAudit.filter((item) => !id || item.interactionId === id), url, { defaultSize: id ? 200 : 50 });
    return sendJson(response, 200, { ok: true, audit, ...paging });
  }

  if (request.method === "GET" && url.pathname === "/api/sync/state") {
    return sendJson(response, 200, { ok: true, state: publicSyncState(), settings: syncSettings(), busy: busyMessage() });
  }

  if (request.method === "PATCH" && url.pathname === "/api/sync/settings") {
    const body = await readJson(request);
    const next = syncSettings();
    for (const key of ["profile", "pages", "groups", "notifications", "chats", "chatHistory", "postsProfile", "monitorNotifications", "monitorChats"]) {
      if (typeof body[key] === "boolean") next[key] = body[key];
    }
    if (Array.isArray(body.postPageIds)) next.postPageIds = body.postPageIds.filter((id) => store.pages.some((page) => page.id === id));
    if (Array.isArray(body.postGroupIds)) next.postGroupIds = body.postGroupIds.filter((id) => store.groups.some((group) => group.id === id)).slice(0, 50);
    store.meta.syncSettings = next;
    await persist();
    return sendJson(response, 200, { ok: true, settings: next });
  }

  if (request.method === "POST" && url.pathname === "/api/sync/run") {
    if (scanInProgress) return sendJson(response, 409, { ok: false, error: "Ya hay una sincronización en curso. Podés seguir usando el panel mientras termina." });
    if (!facebook.isOpen) return sendJson(response, 409, { ok: false, error: "Conectá Facebook antes de sincronizar." });
    const body = await readJson(request);
    const settings = syncSettings();
    const valid = ["profile", "pages", "groups", "notifications", "chats", "chatHistory", "posts"];
    // Sin lista explícita se usa lo marcado en la configuración.
    const items = Array.isArray(body.items)
      ? body.items.filter((item) => valid.includes(item))
      : valid.filter((item) => item === "posts" ? settings.postsProfile || settings.postPageIds.length || settings.postGroupIds.length : settings[item]);
    if (!items.length) return sendJson(response, 400, { ok: false, error: "Elegí al menos un tipo de información para sincronizar." });
    const plan = {
      items,
      chatIds: Array.isArray(body.chatIds) ? body.chatIds : null,
      postsProfile: typeof body.postsProfile === "boolean" ? body.postsProfile : settings.postsProfile,
      postPageIds: Array.isArray(body.postPageIds) ? body.postPageIds : settings.postPageIds,
      postGroupIds: Array.isArray(body.postGroupIds) ? body.postGroupIds : settings.postGroupIds,
    };
    runSyncPlan(plan).catch((error) => console.error("[sync] falló", error.stack || error.message));
    return sendJson(response, 202, { ok: true, state: publicSyncState() });
  }

  if (request.method === "POST" && url.pathname === "/api/sync/cancel") {
    if (!scanInProgress && !actionInProgress && !syncState.running) return sendJson(response, 200, { ok: true, idle: true });
    facebook.cancelRequested = true;
    syncProgress({ cancelRequested: true, detail: "Deteniendo…" });
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === "GET" && url.pathname === "/api/dashboard") {
    return sendJson(response, 200, { ok: true, ...dashboardSummary() });
  }

  if (request.method === "GET" && url.pathname === "/api/db/status") {
    if (!pgStore) return sendJson(response, 200, { ok: true, engine: "json", path: STORE_PATH });
    try {
      return sendJson(response, 200, { ok: true, engine: "postgresql", ...(await pgStore.stats()), lastSavedAt: pgStore.lastSavedAt, lastError: pgStore.lastError });
    } catch (error) {
      return sendJson(response, 503, { ok: false, engine: "postgresql", error: error.message });
    }
  }

  if (request.method === "GET" && url.pathname === "/api/publications") {
    const limit = Math.max(1, Math.min(1_000, Number(url.searchParams.get("limit") || 200)));
    return sendJson(response, 200, { publications: store.publications.slice(0, limit) });
  }

  // Limpieza del historial: solo borra registros de Niro, no publicaciones en las redes.
  if (request.method === "POST" && url.pathname === "/api/publications/delete") {
    const body = await readJson(request);
    const ids = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
    if (!ids.size) return sendJson(response, 400, { ok: false, error: "No se indicó qué eliminar." });
    const before = store.publications.length;
    store.publications = store.publications.filter((item) => !ids.has(item.id));
    await persist();
    broadcast("publication", { deleted: before - store.publications.length });
    return sendJson(response, 200, { ok: true, deleted: before - store.publications.length, remaining: store.publications.length });
  }

  if (request.method === "POST" && url.pathname === "/api/posts/delete") {
    const body = await readJson(request);
    const ids = new Set(Array.isArray(body.ids) ? body.ids.map(String) : []);
    if (!ids.size) return sendJson(response, 400, { ok: false, error: "No se indicó qué eliminar." });
    const removed = store.posts.filter((item) => ids.has(item.id));
    store.posts = store.posts.filter((item) => !ids.has(item.id));
    // Las imágenes guardadas localmente de esas publicaciones también se borran.
    for (const post of removed) {
      const file = /^\/api\/images\/([a-zA-Z0-9_.-]+)$/.exec(post.imageUrl || "")?.[1];
      if (file && file.startsWith("post-")) await unlink(join(IMAGE_DIR, file)).catch(() => {});
    }
    await persist();
    return sendJson(response, 200, { ok: true, deleted: removed.length, remaining: store.posts.length });
  }

  // "Revisar grupos": comprueba en Facebook si las publicaciones en grupos están publicadas o pendientes de aprobación.
  if (request.method === "POST" && url.pathname === "/api/publications/recheck-groups") {
    const body = await readJson(request);
    if (groupRecheckState.running) return sendJson(response, 409, { ok: false, error: `Ya se están revisando (${groupRecheckState.done}/${groupRecheckState.total}).` });
    const options = { ids: Array.isArray(body.ids) ? body.ids.map(String) : null, days: body.days, onlyPending: body.onlyPending === true };
    const total = groupRecheckCandidates(options).length;
    if (!total) return sendJson(response, 200, { ok: true, total: 0 });
    recheckGroupPublications(options).catch((error) => console.error("[grupos] revisión falló", error.message));
    return sendJson(response, 202, { ok: true, total });
  }

  const publicationStatusMatch = url.pathname.match(/^\/api\/publications\/([^/]+)\/status$/);
  if (request.method === "POST" && publicationStatusMatch) {
    const publication = store.publications.find((item) => item.id === publicationStatusMatch[1]);
    if (!publication) return sendJson(response, 404, { ok: false, error: "Publicación no encontrada." });
    const body = await readJson(request);
    if (!["published", "failed"].includes(body.status)) return sendJson(response, 400, { ok: false, error: "Estado inválido." });
    publication.status = body.status;
    publication.correctedAt = now();
    publication.note = body.status === "published" ? "Marcada como publicada desde el panel (verificada en la red)." : "Marcada como fallida desde el panel.";
    // Si venía de la programación (ej. "pendiente de aprobación" en un grupo), el calendario también se corrige.
    const schedule = publication.scheduleId ? store.schedules.find((item) => item.id === publication.scheduleId) : null;
    const job = schedule?.jobs?.find((item) => item.id === publication.jobId);
    if (job && job.status !== "running") {
      job.status = body.status;
      if (body.status === "published") job.publishedAt = job.publishedAt || now();
      refreshScheduleState(schedule);
    }
    await persist();
    return sendJson(response, 200, { ok: true, publication });
  }

  if (request.method === "GET" && url.pathname === "/api/posts") {
    const ownerType = url.searchParams.get("ownerType");
    const ownerId = url.searchParams.get("ownerId");
    const posts = store.posts.filter((post) => (!ownerType || post.ownerType === ownerType) && (!ownerId || post.ownerId === ownerId));
    return sendJson(response, 200, { posts: posts.slice(0, 1_000), total: posts.length, lastPostSyncAt: store.meta.lastPostSyncAt });
  }

  if (request.method === "POST" && url.pathname === "/api/posts/scan") {
    return exclusive(response, async () => {
      try {
        const body = await readJson(request);
        const owners = [];
        if (body.profile !== false) owners.push({ type: "profile", id: store.profile?.id || "me", name: store.profile?.name || "Tu perfil", url: store.profile?.url || "https://www.facebook.com/me" });
        const pageIds = Array.isArray(body.pageIds) ? body.pageIds : body.allPages === false ? [] : store.pages.map((page) => page.id);
        for (const id of pageIds) {
          const page = store.pages.find((item) => item.id === id);
          if (page) owners.push({ type: "page", id: page.id, name: page.name, url: page.url });
        }
        for (const id of (Array.isArray(body.groupIds) ? body.groupIds : []).slice(0, 25)) {
          const group = store.groups.find((item) => item.id === id);
          if (group) owners.push({ type: "group", id: group.id, name: group.name, url: group.url });
        }
        if (!owners.length) throw new Error("Elegí al menos un perfil, página o grupo para leer publicaciones.");
        const errors = [];
        let collected = 0;
        await runWithTimeout(async () => {
          for (const owner of owners) {
            try {
              const posts = await facebook.collectPosts(owner);
              const existing = new Map(store.posts.map((post) => [post.id, post]));
              for (const post of posts) existing.set(post.id, { ...existing.get(post.id), ...post, firstSeenAt: existing.get(post.id)?.firstSeenAt || now() });
              store.posts = [...existing.values()].sort((a, b) => String(b.firstSeenAt).localeCompare(String(a.firstSeenAt)));
              collected += posts.length;
              broadcast("posts", { owner: owner.name, count: posts.length });
            } catch (error) {
              errors.push(`${owner.name}: ${error.message}`);
            }
          }
        }, 15 * 60_000, "La lectura de publicaciones tardó demasiado.");
        store.meta.lastPostSyncAt = now();
        await persist();
        return sendJson(response, 200, { ok: true, owners: owners.length, collected, total: store.posts.length, errors });
      } catch (error) {
        console.error("[api/posts/scan] falló", error.stack || error.message);
        return sendJson(response, 409, { ok: false, error: error.message });
      }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/publish/bulk") {
    try {
      const body = await readJson(request);
      const text = String(body.text || "").trim();
      if (text.length < 3) throw new Error("Escribí un texto de al menos 3 caracteres.");
      const requested = Array.isArray(body.targets) ? body.targets : [];
      const targets = [];
      for (const target of requested) {
        if (target?.type === "profile") targets.push({ type: "profile", id: "profile", name: "Tu perfil" });
        else if (target?.type === "story") targets.push({ type: "story", id: "story", name: "Historia / estado" });
        else if (target?.type === "group") {
          const group = store.groups.find((item) => item.id === target.id);
          if (group) targets.push({ type: "group", id: group.id, name: group.name });
        } else if (target?.type === "page") {
          const page = store.pages.find((item) => item.id === target.id);
          if (page) targets.push({ type: "page", id: page.id, name: page.name });
        } else if (isWhatsappTarget(target)) {
          targets.push(...whatsappTargetsFrom([target]));
        }
      }
      targets.push(...instagramTargetsFrom(body.instagramTargets));
      const unique = targets.filter((target, index) => targets.findIndex((item) => item.type === target.type && item.id === target.id && item.format === target.format) === index);
      if (!unique.length) throw new Error("Elegí al menos un destino.");
      if (unique.some((target) => target.type === "instagram") && !mediaIdsFrom(body.media).length) throw new Error("Instagram necesita una imagen o video.");
      if (unique.some((target) => !isWhatsappTarget(target)) && !facebook.isOpen) throw new Error("Conectá Facebook antes de publicar en varios destinos.");
      const media = mediaIdsFrom(body.media);
      const pace = paceConfigFrom(body);
      const start = Date.now();
      // Goteo: los GRUPOS se van de a poco (cap por día + franja horaria + jitter). Tus destinos propios
      // (perfil, páginas, historia, Instagram, WhatsApp) salen primero, espaciados unos minutos.
      const groupTargets = unique.filter((target) => target.type === "group");
      const otherTargets = unique.filter((target) => target.type !== "group");
      const otherRunAts = otherTargets.map((_, index) => new Date(start + index * 3 * 60_000).toISOString());
      const groupStartMs = start + otherTargets.length * 60_000;
      const groupRunAts = spreadGroupRunAts(groupTargets.length, { ...pace, startMs: groupStartMs });
      const ordered = [...otherTargets, ...groupTargets];
      const runAts = [...otherRunAts, ...groupRunAts];
      const jobs = ordered.map((target, index) => scheduleJob(target, runAts[index], text, index, media));
      for (const job of jobs) if (job.target.type === "instagram") job.caption = String(body.instagramCaption || "").trim().slice(0, 2_200) || text;
      const schedule = {
        id: randomUUID(),
        destination: "all",
        groupIds: unique.filter((target) => target.type === "group").map((target) => target.id),
        pageIds: unique.filter((target) => target.type === "page").map((target) => target.id),
        includeProfile: unique.some((target) => target.type === "profile"),
        targets: ordered,
        text,
        media,
        startAt: new Date(start).toISOString(),
        paceMode: pace.mode,
        perDay: pace.perDay,
        fromHour: pace.fromHour,
        toHour: pace.toHour,
        intervalMinutes: Math.max(1, Math.round(((pace.toHour - pace.fromHour) * 60) / pace.perDay)),
        nextIndex: 0,
        status: "queued",
        autoPublish: false,
        drip: true,
        mode: "drip",
        ai: await publicationAi(body.ai, text),
        jobs,
        completedCount: 0,
        failedCount: 0,
        createdAt: now(),
      };
      refreshScheduleState(schedule);
      store.schedules.unshift(schedule);
      await persist();
      // No se publica todo ya: el runner de goteo va sacando cada job a medida que vence (día a día).
      kickDripRunner();
      return sendJson(response, 202, { ok: true, schedule });
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: error.message });
    }
  }

  const runNowMatch = url.pathname.match(/^\/api\/schedules\/([^/]+)\/run$/);
  if (request.method === "POST" && runNowMatch) {
    const schedule = store.schedules.find((item) => item.id === runNowMatch[1]);
    if (!schedule) return sendJson(response, 404, { ok: false, error: "Programación no encontrada." });
    if (!facebook.isOpen) return sendJson(response, 409, { ok: false, error: "Conectá Facebook antes de ejecutar la programación." });
    ensureScheduleJobs(schedule);
    const pending = schedule.jobs.filter((job) => job.status === "queued");
    if (!pending.length) return sendJson(response, 409, { ok: false, error: "Esta programación no tiene publicaciones pendientes." });
    if (schedule.drip === true) {
      // Respeta el ritmo configurado: re-reparte los grupos pendientes (cap por día + franja + jitter) desde ahora.
      const pace = paceConfigFrom({ mode: schedule.paceMode, perDay: schedule.perDay, fromHour: schedule.fromHour, toHour: schedule.toHour });
      const groups = pending.filter((job) => job.target?.type === "group");
      const others = pending.filter((job) => job.target?.type !== "group");
      others.forEach((job, index) => { job.runAt = new Date(Date.now() + index * 3 * 60_000).toISOString(); });
      const groupRunAts = spreadGroupRunAts(groups.length, { ...pace, startMs: Date.now() + others.length * 60_000 });
      groups.forEach((job, index) => { job.runAt = groupRunAts[index]; });
      if (schedule.status === "paused") schedule.status = "queued";
      refreshScheduleState(schedule);
      await persist();
      kickDripRunner();
      return sendJson(response, 202, { ok: true, schedule });
    }
    // "Publicar pendientes ahora" = publicar SOLO lo que ya venció (catch-up), nunca adelantar la cola futura.
    // Antes re-fechaba TODAS las pendientes a "ahora + 45s" y las publicaba todas de golpe: en una campaña con
    // semanas/meses de cola eso dispara cientos de publicaciones seguidas (spam, riesgo de bloqueo de Facebook).
    const dueNow = pending.filter((job) => Date.parse(job.runAt) <= Date.now());
    if (!dueNow.length) {
      const soonest = pending.map((job) => job.runAt).filter(Boolean).sort()[0];
      return sendJson(response, 409, { ok: false, error: `No hay publicaciones vencidas para publicar ahora. La próxima sale ${soonest ? new Date(soonest).toLocaleString("es") : "en su horario"}.` });
    }
    dueNow.forEach((job, index) => { job.runAt = new Date(Date.now() + index * 45_000).toISOString(); });
    if (schedule.status === "paused") schedule.status = "queued";
    refreshScheduleState(schedule);
    await persist();
    runScheduleNow(schedule).catch((error) => console.error("[run-now] falló", error.stack || error.message));
    return sendJson(response, 202, { ok: true, schedule });
  }

  if (request.method === "POST" && url.pathname === "/api/publish/cancel") {
    if (actionInProgress) return sendJson(response, 409, { ok: false, error: busyMessage() });
    if (facebook.preparedPost) await facebook.resetComposer();
    return sendJson(response, 200, { ok: true });
  }

  const imageMatch = url.pathname.match(/^\/api\/images\/([a-zA-Z0-9_.-]+)$/);
  if (request.method === "GET" && imageMatch) {
    const file = join(IMAGE_DIR, imageMatch[1]);
    if (!existsSync(file)) return sendJson(response, 404, { ok: false, error: "Imagen no encontrada." });
    const type = { ".png": "image/png", ".webp": "image/webp" }[extname(file)] || "image/jpeg";
    response.writeHead(200, { "content-type": type, "cache-control": "private, max-age=3600" });
    return response.end(await readFile(file));
  }

  const mediaFileMatch = url.pathname.match(/^\/api\/media\/([^/]+)\/file$/);
  if (request.method === "GET" && mediaFileMatch) {
    const media = mediaStore.get(decodeURIComponent(mediaFileMatch[1]));
    if (!media || !existsSync(media.path)) return sendJson(response, 404, { ok: false, error: "Archivo no encontrado." });
    response.writeHead(200, { "content-type": media.mimeType || "application/octet-stream", "cache-control": "private, max-age=86400" });
    return response.end(await readFile(media.path));
  }

  if (request.method === "GET" && url.pathname === "/api/events") {
    const limit = Math.max(1, Math.min(2_000, Number(url.searchParams.get("limit") || 100)));
    // Cada aviso lleva el resumen de su respuesta con IA (si tiene): la bandeja muestra qué hizo la IA con él.
    const byEvent = new Map(store.aiInteractions.filter((item) => item.eventId).map((item) => [item.eventId, item]));
    return sendJson(response, 200, { events: visibleEvents().slice(0, limit).map((event) => (byEvent.has(event.id) ? { ...event, ai: aiSummary(byEvent.get(event.id)) } : event)) });
  }

  if (request.method === "GET" && url.pathname === "/api/drafts") {
    const drafts = store.drafts.slice(0, 100).map((draft) => ({
      ...draft,
      event: store.events.find((event) => event.id === draft.eventId) || null,
    }));
    return sendJson(response, 200, { drafts });
  }

  if (request.method === "GET" && url.pathname === "/api/groups") {
    return sendJson(response, 200, { groups: store.groups });
  }

  if (request.method === "GET" && url.pathname === "/api/profile") {
    return sendJson(response, 200, { profile: store.profile });
  }

  if (request.method === "POST" && url.pathname === "/api/profile/scan") {
    return exclusive(response, async () => {
    try {
      const profile = await runWithTimeout(() => facebook.collectProfile(), 45_000, "Facebook tardó demasiado en cargar el perfil.");
      store.profile = profile;
      store.meta.lastInventoryAt = now();
      await persist();
      return sendJson(response, 200, { ok: true, profile });
    } catch (error) {
      console.error("[api/profile/scan] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/groups/scan") {
    return exclusive(response, async () => {
    try {
      const groups = await runWithTimeout(() => facebook.collectGroups(), 12 * 60_000, "Facebook tardó demasiado en cargar tus grupos.");
      store.groups = groups;
      store.meta.lastInventoryAt = now();
      await persist();
      return sendJson(response, 200, { ok: true, groups });
    } catch (error) {
      console.error("[api/groups/scan] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "GET" && url.pathname === "/api/pages") {
    return sendJson(response, 200, { pages: store.pages });
  }

  if (request.method === "POST" && url.pathname === "/api/pages/scan") {
    return exclusive(response, async () => {
    try {
      const pages = await runWithTimeout(() => facebook.collectPages(), 150_000, "Facebook tardó demasiado en cargar tus páginas.");
      store.pages = pages;
      store.meta.lastInventoryAt = now();
      await persist();
      return sendJson(response, 200, { ok: true, pages });
    } catch (error) {
      console.error("[api/pages/scan] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "GET" && url.pathname === "/api/chats") {
    const limit = Math.max(1, Math.min(MAX_CHATS, Number(url.searchParams.get("limit") || MAX_CHATS)));
    return sendJson(response, 200, {
      chats: store.chats.slice(0, limit),
      messageCount: store.messages.length,
      lastChatSyncAt: store.meta.lastChatSyncAt,
    });
  }

  const chatMessagesMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/messages$/);
  if (request.method === "GET" && chatMessagesMatch) {
    const chatId = decodeURIComponent(chatMessagesMatch[1]);
    const chat = store.chats.find((item) => item.id === chatId);
    if (!chat) return sendJson(response, 404, { ok: false, error: "Chat no encontrado." });
    const messages = store.messages.filter((item) => item.chatId === chatId).sort((x, y) => String(x.sentAt || "").localeCompare(String(y.sentAt || "")));
    return sendJson(response, 200, { chat, messages });
  }

  // Sugerencia de Niro IA para un chat (no envía nada): lee la conversación como está ahora y propone la respuesta.
  const chatSuggestMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/suggest$/);
  if (request.method === "POST" && chatSuggestMatch) {
    const chat = store.chats.find((item) => item.id === decodeURIComponent(chatSuggestMatch[1]));
    if (!chat) return sendJson(response, 404, { ok: false, error: "Chat no encontrado." });
    try {
      const stored = store.messages.filter((item) => item.chatId === chat.id).sort((x, y) => String(x.sentAt || "").localeCompare(String(y.sentAt || ""))).at(-1);
      const fallbackText = stored && !stored.fromMe ? stored.text : isOwnMessengerPreview(chat.lastMessage || chat.preview, chat.name) ? "" : stableMessengerPreview(chat.lastMessage || chat.preview, chat.name);
      const result = await ai.suggestChat({ url: chat.url, name: chat.name, fallbackText });
      return sendJson(response, 200, { ok: true, suggestion: { reply: result.decision.reply, shouldReply: result.decision.shouldReply, category: result.decision.category, reason: result.decision.reason, escalate: result.decision.escalate, problems: result.problems, live: result.live, at: now() } });
    } catch (error) {
      return sendJson(response, 409, { ok: false, error: error.message });
    }
  }

  const chatSyncMatch = url.pathname.match(/^\/api\/chats\/([^/]+)\/sync$/);
  if (request.method === "POST" && chatSyncMatch) {
    const chat = store.chats.find((item) => item.id === decodeURIComponent(chatSyncMatch[1]));
    if (!chat) return sendJson(response, 404, { ok: false, error: "Chat no encontrado." });
    return exclusive(response, async () => {
      await facebook.open();
      const page = await facebook.context.newPage();
      try {
        const detail = await runWithTimeout(() => facebook.collectChatMessages(page, chat), 120_000, "Messenger tardó demasiado en cargar el chat.");
        applyMessengerData({ chats: [detail.chat], messages: detail.messages });
        await persist();
        return sendJson(response, 200, { ok: true, chat: detail.chat, messageCount: detail.messages.length });
      } catch (error) {
        return sendJson(response, 409, { ok: false, error: error.message });
      } finally {
        await page.close().catch(() => {});
      }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/chats/scan") {
    if (scanInProgress) return sendJson(response, 409, { ok: false, error: "Ya hay una sincronización en curso." });
    scanInProgress = true;
    try {
      const body = await readJson(request);
      const result = await runWithTimeout(() => withSyncPage(() => facebook.scan({ deep: body.deep !== false })), 15 * 60_000, "La sincronización completa de chats tardó demasiado.");
      const merge = applyMessengerData(result);
      let newCount = 0;
      for (const input of result.events || []) {
        const upserted = await upsertEvent(input);
        if (upserted.isNew) newCount += 1;
      }
      for (const input of result.notifications || []) {
        const upserted = await upsertEvent(input);
        if (upserted.isNew) newCount += 1;
      }
      store.meta.lastScanAt = now();
      await persist();
      return sendJson(response, 200, { ok: true, ...merge, newCount, deep: body.deep !== false });
    } catch (error) {
      monitorState.lastError = error.message;
      console.error("[api/chats/scan] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    } finally {
      scanInProgress = false;
    }
  }

  if (request.method === "POST" && url.pathname === "/api/sync/all") {
    if (scanInProgress) return sendJson(response, 409, { ok: false, error: "Ya hay una sincronización en curso." });
    scanInProgress = true;
    try {
      const result = await runWithTimeout(() => withSyncPage(() => facebook.syncAll()), 20 * 60_000, "La sincronización completa tardó demasiado.");
      store.profile = result.profile;
      store.groups = result.groups;
      store.pages = result.pages;
      const merge = applyMessengerData(result.messenger);
      let newCount = 0;
      for (const input of [...(result.messenger?.events || []), ...(result.notifications || [])]) {
        const upserted = await upsertEvent(input);
        if (upserted.isNew) newCount += 1;
      }
      store.meta.lastScanAt = now();
      store.meta.lastInventoryAt = now();
      await persist();
      return sendJson(response, 200, {
        ok: true,
        profile: result.profile,
        groups: result.groups,
        pages: result.pages,
        ...merge,
        newCount,
      });
    } catch (error) {
      monitorState.lastError = error.message;
      console.error("[api/sync/all] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    } finally {
      scanInProgress = false;
    }
  }

  if (request.method === "GET" && url.pathname === "/api/export") {
    const kind = ["all", "profile", "groups", "pages", "chats", "messages", "events", "drafts", "schedules", "publications", "posts", "crm-contacts", "crm-opportunities"].includes(url.searchParams.get("kind"))
      ? url.searchParams.get("kind")
      : "all";
    const format = url.searchParams.get("format") === "csv" && kind !== "all" ? "csv" : "json";
    const payload = exportCollection(kind);
    const body = format === "csv" ? recordsAsCsv(payload) : JSON.stringify(payload, null, 2);
    const extension = format === "csv" ? "csv" : "json";
    response.writeHead(200, {
      "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="niro-${kind}.${extension}"`,
      "cache-control": "no-store",
    });
    return response.end(body);
  }

  if (request.method === "GET" && url.pathname === "/api/schedules") {
    return sendJson(response, 200, { schedules: store.schedules });
  }

  if (request.method === "POST" && url.pathname === "/api/schedules") {
    try {
      const body = await readJson(request);
      const groupIds = Array.isArray(body.groupIds) ? body.groupIds.filter((id) => store.groups.some((group) => group.id === id)) : [];
      const pageIds = Array.isArray(body.pageIds) ? body.pageIds.filter((id) => store.pages.some((page) => page.id === id)) : [];
      const destination = ["profile", "story", "groups", "pages", "all", "instagram", "whatsapp"].includes(body.destination) ? body.destination : "groups";
      const instagramTargets = instagramTargetsFrom(body.instagramTargets);
      const whatsappTargets = whatsappTargetsFrom(body.whatsappTargets);
      if (destination === "whatsapp" && !whatsappTargets.length) throw new Error("Elegí el Estado de WhatsApp o al menos un grupo de WhatsApp.");
      if (destination === "instagram" && !instagramTargets.length) throw new Error("Elegí al menos una cuenta de Instagram conectada.");
      const includeProfile = destination === "profile" || Boolean(body.includeProfile && destination === "all");
      const includeStory = destination === "story" || Boolean(body.includeStory && destination === "all");
      if (destination === "groups" && !groupIds.length && !whatsappTargets.length) throw new Error("Seleccioná al menos un grupo.");
      if (destination === "pages" && !pageIds.length) throw new Error("Seleccioná al menos una página.");
      if (destination === "story" && body.text?.trim().length < 3) throw new Error("Escribí el texto de la historia.");
      if (destination === "all" && !groupIds.length && !pageIds.length && !includeProfile && !includeStory && !instagramTargets.length && !whatsappTargets.length) throw new Error("Seleccioná al menos un grupo, página, historia o tu perfil.");
      if (!body.text || body.text.trim().length < 3) throw new Error("Escribí el texto de la publicación.");
      const intervalMinutes = Math.max(1, Math.min(10_080, Number(body.intervalMinutes) || 60));
      const startAt = body.startAt && !Number.isNaN(Date.parse(body.startAt)) ? new Date(body.startAt).toISOString() : now();
      const targets = [
        ...((destination === "profile" || includeProfile) ? [{ type: "profile", id: "profile", name: "Tu perfil" }] : []),
        ...(includeStory ? [{ type: "story", id: "story", name: "Historia / estado" }] : []),
        ...groupIds.map((id) => ({ type: "group", id, name: store.groups.find((group) => group.id === id)?.name || id })),
        ...pageIds.map((id) => ({ type: "page", id, name: store.pages.find((page) => page.id === id)?.name || id })),
        ...instagramTargets,
        ...whatsappTargets,
      ];
      const baseText = body.text.trim().slice(0, 5_000);
      const defaultMedia = mediaIdsFrom(body.media);
      const entries = Array.isArray(body.entries) ? body.entries : [];
      const jobs = [];
      if (entries.length) {
        entries.forEach((entry, entryIndex) => {
          const timestamp = Date.parse(entry?.runAt);
          if (Number.isNaN(timestamp)) return;
          const selectedTargetIds = Array.isArray(entry.targetIds) && entry.targetIds.length ? entry.targetIds : targets.map((target) => target.id);
          const entryTargets = targets.filter((target) => selectedTargetIds.includes(target.id));
          const entryText = String(entry.text || baseText).trim().slice(0, 5_000);
          const entryMedia = mediaIdsFrom(entry.media);
          if (entryText.length < 3) return;
          entryTargets.forEach((target, targetIndex) => jobs.push(scheduleJob(target, new Date(timestamp + targetIndex * intervalMinutes * 60_000).toISOString(), entryText, entryIndex * 1000 + targetIndex, entryMedia.length ? entryMedia : defaultMedia)));
        });
      }
      if (!jobs.length) {
        targets.forEach((target, index) => jobs.push(scheduleJob(target, new Date(Date.parse(startAt) + index * intervalMinutes * 60_000).toISOString(), baseText, index, defaultMedia)));
      }
      if (!jobs.length) throw new Error("Agregá al menos una fecha y hora válida.");
      for (const job of jobs) {
        if (job.target.type !== "instagram") continue;
        job.caption = String(body.instagramCaption || "").trim().slice(0, 2_200) || job.text;
        if (!job.media.length) throw new Error("Instagram necesita una imagen o video en cada fecha (o en los adjuntos generales).");
      }
      const schedule = {
        id: randomUUID(),
        destination,
        groupIds,
        pageIds,
        includeProfile,
        targets,
        text: baseText,
        media: defaultMedia,
        startAt,
        intervalMinutes,
        nextIndex: 0,
        nextRunAt: jobs.map((job) => job.runAt).sort()[0] || startAt,
        status: "queued",
        autoPublish: body.autoPublish === true,
        mode: body.autoPublish === true ? "automatic" : "manual",
        ai: await publicationAi(body.ai, baseText),
        jobs,
        completedCount: 0,
        failedCount: 0,
        createdAt: now(),
      };
      refreshScheduleState(schedule);
      store.schedules.unshift(schedule);
      await persist();
      return sendJson(response, 201, { ok: true, schedule });
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: error.message });
    }
  }

  if (request.method === "POST" && url.pathname === "/api/browser/open") {
    try {
      await facebook.open();
      console.log("[browser] perfil persistente abierto");
      return sendJson(response, 200, { ok: true, message: "Perfil separado abierto. Iniciá sesión manualmente si hace falta." });
    } catch (error) {
      console.error("[api/browser/open] falló", error.stack || error.message);
      return sendJson(response, 500, { ok: false, error: error.message });
    }
  }

  if (request.method === "PATCH" && url.pathname === "/api/browser/mode") {
    const body = await readJson(request);
    if (typeof body.headless !== "boolean") return sendJson(response, 400, { ok: false, error: "Indicá headless: true o false." });
    const busy = busyMessage();
    if (busy) return sendJson(response, 409, { ok: false, error: busy });
    try {
      await facebook.setHeadless(body.headless);
      return sendJson(response, 200, { ok: true, headless: facebook.headless, browserOpen: facebook.isOpen });
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: error.message });
    }
  }

  /* ------------------------------------------------ Ventana remota (login en servidor sin pantalla) */
  if (request.method === "GET" && url.pathname === "/api/browser/screen") {
    try {
      const page = await facebook.getRemotePage();
      // Calidad más alta que antes (60): con 60 las imágenes chicas de un captcha quedaban ilegibles.
      const quality = Math.max(40, Math.min(92, Number(url.searchParams.get("q")) || 80));
      const image = await page.screenshot({ type: "jpeg", quality, timeout: 10_000 });
      // Lo que la ventana del panel necesita saber de la página: si el cursor está en un campo de contraseña (para
      // ocultar lo que se escribe) y dónde hay un captcha (para ampliarlo). Coordenadas relativas a la pantalla.
      const info = await Promise.race([
        page.evaluate(remotePageInfo),
        new Promise((resolve) => setTimeout(() => resolve(null), 1_500)),
      ]).catch(() => null);
      response.writeHead(200, {
        "content-type": "image/jpeg",
        "cache-control": "no-store",
        "x-page-url": encodeURI(page.url()).slice(0, 500),
        "x-remote-info": encodeURIComponent(JSON.stringify(info || {})),
      });
      return response.end(image);
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: error.message });
    }
  }
  if (request.method === "POST" && url.pathname === "/api/browser/input") {
    // Pestaña propia (getRemotePage): no choca con publicaciones ni sincronizaciones.
    const body = await readJson(request);
    const REMOTE_KEYS = new Set(["Enter", "Tab", "Backspace", "Delete", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End", "PageUp", "PageDown"]);
    try {
      const page = await facebook.getRemotePage();
      const viewport = page.viewportSize() || { width: 1440, height: 1000 };
      const at = (relative, size) => Math.min(Math.max(Number(relative) || 0, 0), 1) * size;
      if (body.action === "click") {
        await page.mouse.click(at(body.x, viewport.width), at(body.y, viewport.height));
      } else if (body.action === "drag") {
        // Algunos captchas piden arrastrar (una pieza, un deslizador): se mueve el mouse de a poco, como una mano.
        await page.mouse.move(at(body.x, viewport.width), at(body.y, viewport.height));
        await page.mouse.down();
        await page.mouse.move(at(body.toX, viewport.width), at(body.toY, viewport.height), { steps: 18 });
        await page.mouse.up();
      } else if (body.action === "viewport") {
        // La pestaña remota toma el tamaño de la pantalla de quien la mira: la captura se ve 1 a 1, nítida, en vez de
        // achicarse para entrar (en pantallas chicas las imágenes del captcha quedaban diminutas). Solo esta pestaña:
        // las publicaciones y sincronizaciones usan otras.
        const size = { width: Math.round(Math.max(480, Math.min(1600, Number(body.width) || 1440))), height: Math.round(Math.max(420, Math.min(1200, Number(body.height) || 1000))) };
        facebook.remoteViewport = size;
        await page.setViewportSize(size);
      } else if (body.action === "type") {
        // Como lo tecleó la persona: letra por letra y con su ritmo (Facebook mira cómo se escribe al iniciar sesión;
        // antes el usuario y la contraseña entraban pegados de golpe). Un texto largo pegado entra de una vez.
        const text = String(body.text || "").slice(0, 500);
        if (text.length <= 80) {
          for (const char of text) {
            await page.keyboard.type(char);
            await page.waitForTimeout(45 + Math.round(Math.random() * 80));
          }
        } else {
          await page.keyboard.insertText(text);
        }
      } else if (body.action === "key") {
        if (!REMOTE_KEYS.has(body.key)) return sendJson(response, 400, { ok: false, error: "Tecla no permitida." });
        await page.keyboard.press(body.key);
      } else if (body.action === "scroll") {
        await page.mouse.wheel(0, Math.max(-3000, Math.min(3000, Number(body.dy) || 0)));
      } else if (body.action === "selectAll") {
        await page.keyboard.press("ControlOrMeta+A");
      } else if (body.action === "back") {
        await page.goBack({ timeout: 15_000 }).catch(() => {});
      } else if (body.action === "home") {
        // goto directo: openUrl no navega si ya está en cualquier página de facebook.com.
        await page.goto("https://www.facebook.com/", { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      } else if (body.action === "messages") {
        // Para ingresar una vez el PIN de los chats cifrados (Messenger lo pide en cada navegador nuevo).
        await page.goto("https://www.facebook.com/messages/", { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      } else {
        return sendJson(response, 400, { ok: false, error: "Acción desconocida." });
      }
      // Tipear no cambia de página: se contesta al toque; clics y teclas esperan un poco a que Facebook reaccione.
      if (body.action !== "type") await page.waitForTimeout(250);
      return sendJson(response, 200, { ok: true, url: page.url() });
    } catch (error) {
      return sendJson(response, 500, { ok: false, error: error.message });
    }
  }

  // Región de quien usa el panel (la detecta su navegador): hora e idioma del Chrome del servidor, y su proxy de país.
  // La primera vez se toma de cualquiera; después solo la cambia quien abre la ventana para iniciar sesión (force),
  // así dos personas de países distintos usando la misma cuenta no la hacen ir y venir.
  if (request.method === "POST" && url.pathname === "/api/browser/region") {
    const body = await readJson(request);
    const next = regionFrom(body);
    const current = store.meta.browser?.region || null;
    if (!next.timezone || (current && !body.force)) return sendJson(response, 200, { ok: true, region: current, changed: false, applied: null, ...regionStatus() });
    const changed = !current || current.timezone !== next.timezone || current.locale !== next.locale || current.country !== next.country;
    if (changed) {
      store.meta.browser = { ...(store.meta.browser || {}), region: { ...next, detectedAt: now() } };
      await persist();
      console.log(`[browser] región de la cuenta: ${next.timezone} · ${next.locale} · ${next.country || "sin país"}`);
    }
    return sendJson(response, 200, { ok: true, region: store.meta.browser.region, changed, applied: await applyRegionWhenFree(), ...regionStatus() });
  }

  // "Conectar con mi sesión": la persona inicia sesión en Facebook desde SU navegador (su país, sin captcha), exporta
  // las cookies con Cookie-Editor y las pega acá. Se validan (solo facebook.com/messenger.com, con c_user y xs) y se
  // cargan en el perfil del Chrome del servidor. La región (hora, idioma, proxy de país) se toma de quien importa,
  // igual que la ventana de inicio de sesión. Nunca se registran ni se devuelven los valores de las cookies.
  if (request.method === "POST" && url.pathname === "/api/browser/session-import") {
    let body;
    try {
      const raw = await readRaw(request, 700 * 1024);
      body = raw ? JSON.parse(raw) : {};
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: /demasiado grande/i.test(error.message) ? "El texto es demasiado largo. Pegá solo lo que exportó Cookie-Editor." : "No pudimos leer el envío." });
    }
    let parsed;
    try {
      parsed = parseSessionCookies(body.cookies);
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: error.message });
    }
    // Región de quien importa, como la ventana de login (force): hora, idioma y proxy de su país.
    const region = regionFrom(body);
    if (region.timezone) {
      const current = store.meta.browser?.region || null;
      if (!current || current.timezone !== region.timezone || current.locale !== region.locale || current.country !== region.country) {
        store.meta.browser = { ...(store.meta.browser || {}), region: { ...region, detectedAt: now() } };
        await persist();
        console.log(`[browser] región de la cuenta (importar sesión): ${region.timezone} · ${region.locale} · ${region.country || "sin país"}`);
      }
    }
    return exclusive(response, async () => {
      try {
        // Reabrir con la región de quien importa y partir de un perfil sin cookies viejas de Facebook.
        await facebook.close();
        const { loggedIn } = await facebook.importSessionCookies(parsed.cookies);
        if (!loggedIn) {
          return sendJson(response, 200, { ok: false, imported: parsed.count, connected: false, error: "Cargamos las cookies pero Facebook no reconoció la sesión. Suele pasar si las cookies están vencidas o se exportaron sin iniciar sesión: abrí Facebook, iniciá sesión y volvé a exportarlas." });
        }
        let name = store.profile?.name || null;
        try {
          const profile = await runWithTimeout(() => facebook.collectProfile(), 30_000, "El perfil tardó demasiado en cargar.");
          store.profile = profile;
          store.meta.lastInventoryAt = now();
          await persist();
          name = profile.name;
        } catch { /* la sesión quedó activa aunque no se pudo leer el nombre */ }
        return sendJson(response, 200, { ok: true, imported: parsed.count, connected: true, name });
      } catch {
        // Sin error.message: podría contener datos de una cookie. Se avisa de forma genérica.
        console.error("[api/browser/session-import] no se pudo cargar la sesión en el navegador");
        return sendJson(response, 409, { ok: false, error: "No pudimos cargar la sesión en el navegador del servidor. Probá de nuevo en un momento." });
      }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/browser/restore-profile") {
    return exclusive(response, async () => {
      try {
        return sendJson(response, 200, { ok: true, ...(await facebook.ensurePersonalProfile()) });
      } catch (error) {
        return sendJson(response, 409, { ok: false, error: error.message });
      }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/browser/close") {
    stopMonitor();
    stopScheduler();
    await saveAutomation({ monitor: false, scheduler: false });
    await facebook.close();
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/browser/open-url") {
    try {
      const body = await readJson(request);
      await facebook.openUrl(body.url);
      return sendJson(response, 200, { ok: true, url: facebook.lastUrl });
    } catch (error) {
      console.error("[api/browser/open-url] falló", error.stack || error.message);
      return sendJson(response, 400, { ok: false, error: error.message });
    }
  }

  if (request.method === "GET" && url.pathname === "/api/browser/debug") {
    try {
      await facebook.open();
      const page = facebook.homePage;
      const diagnostics = await page.evaluate(() => {
        const visible = (element) => {
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
        };
        const bodyText = document.body?.innerText || "";
        const buttons = Array.from(document.querySelectorAll("button,[role='button']"));
        return {
          url: location.href,
          title: document.title,
          bodyLength: bodyText.length,
          visibleButtons: buttons.filter(visible).length,
          visibleEditors: Array.from(document.querySelectorAll("[contenteditable='true'], textarea")).filter(visible).length,
          hasComposerLabel: /qué estás pensando|what.?s on your mind|crear publicación|create post/i.test(bodyText),
          hasNextLabel: /siguiente|next/i.test(bodyText),
          hasPublishLabel: /publicar|post/i.test(bodyText),
          hasLoginLabel: /iniciar sesión|log in|checkpoint/i.test(bodyText),
        };
      });
      return sendJson(response, 200, { ok: true, diagnostics });
    } catch (error) {
      return sendJson(response, 409, { ok: false, error: error.message });
    }
  }

  // Diagnóstico de solo lectura para ajustar selectores cuando Facebook cambia.
  if (request.method === "POST" && url.pathname === "/api/browser/snapshot" && /^(1|true)$/i.test(process.env.NIRO_DEBUG || "")) {
    return exclusive(response, async () => {
      try {
        const body = await readJson(request);
        return await runWithTimeout(async () => {
        if (body.url) await facebook.openUrl(body.url);
        await facebook.waitForFacebookReady(facebook.homePage, 8_000).catch(() => {});
        for (let index = 0; index < (Number(body.scrolls) || 0); index += 1) {
          await facebook.homePage.evaluate(() => window.scrollBy(0, window.innerHeight));
          await facebook.homePage.waitForTimeout(1_500);
        }
        if (body.click) await facebook.homePage.getByRole("button", { name: body.click }).first().click({ timeout: 8_000 });
        if (body.clickSelector) { await facebook.homePage.locator(body.clickSelector).first().click({ timeout: 8_000 }); await facebook.homePage.waitForTimeout(2_000); }
        await facebook.homePage.waitForTimeout(Number(body.waitMs) || 2_500);
        const snapshot = await facebook.homePage.evaluate((selector) => {
          const main = document.querySelector("[role='main']") || document.body;
          const root = selector && selector.startsWith("document:") ? document : main;
          const links = Array.from(root.querySelectorAll((selector || "a[href]").replace(/^document:/, ""))).slice(0, 150).map((element) => ({
            href: element.href || element.getAttribute("href"),
            text: (element.innerText || "").replace(/\s+/g, " ").trim().slice(0, 120),
            aria: element.getAttribute("aria-label"),
            role: element.getAttribute("role"),
            tag: element.tagName,
            visible: element.getBoundingClientRect().width > 0,
            top: Math.round(element.getBoundingClientRect().top + window.scrollY),
            container: element.closest("[aria-label]:not([role='button'])")?.getAttribute("aria-label")?.slice(0, 80) || null,
          }));
          const images = Array.from(document.querySelectorAll("svg image, img")).slice(0, 30).map((element) => ({
            src: (element.getAttribute("xlink:href") || element.getAttribute("href") || element.src || "").slice(0, 160),
            aria: element.closest("[aria-label]")?.getAttribute("aria-label") || null,
            size: Math.round(element.getBoundingClientRect().width),
          }));
          return {
            url: location.href,
            title: document.title,
            h1: Array.from(document.querySelectorAll("h1")).map((element) => element.innerText.trim()).slice(0, 5),
            mainText: (main.innerText || "").slice(0, 1_500),
            links,
            images,
          };
        }, body.selector || null);
        if (body.screenshot) await facebook.homePage.screenshot({ path: join(DATA_DIR, "debug-snapshot.png") });
        return sendJson(response, 200, { ok: true, snapshot });
        }, 90_000, "El diagnóstico tardó demasiado.");
      } catch (error) {
        return sendJson(response, 409, { ok: false, error: error.message });
      }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/media") {
    try {
      const body = await readJson(request);
      if (typeof body.data !== "string" || !body.data) throw new Error("El archivo adjunto está vacío.");
      const rawData = body.data.replace(/^data:[^;]+;base64,/, "");
      const buffer = Buffer.from(rawData, "base64");
      if (!buffer.length) throw new Error("No se pudo leer el archivo adjunto.");
      if (buffer.length > MAX_MEDIA_BYTES) throw new Error("Cada archivo puede pesar como máximo 100 MB.");
      const id = randomUUID();
      const safeName = String(body.name || "archivo").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
      const extension = extname(safeName).slice(0, 12);
      const path = join(MEDIA_DIR, `${id}${extension}`);
      await mkdir(MEDIA_DIR, { recursive: true });
      await writeFile(path, buffer);
      const media = { id, path, name: safeName, mimeType: String(body.mimeType || "application/octet-stream"), size: buffer.length, createdAt: now() };
      mediaStore.set(id, media);
      store.media = [...(store.media || []), media];
      await persist();
      return sendJson(response, 201, { ok: true, media: { id, name: media.name, mimeType: media.mimeType, size: media.size } });
    } catch (error) {
      console.error("[api/media] falló", error.stack || error.message);
      return sendJson(response, 400, { ok: false, error: error.message });
    }
  }

  if (request.method === "POST" && url.pathname === "/api/story/prepare") {
    return exclusive(response, async () => {
    try {
      const body = await readJson(request);
      const result = await runWithTimeout(() => facebook.prepareStory(body.text, Array.isArray(body.media) ? body.media : []), 35_000, "Facebook tardó demasiado en preparar la historia.");
      return sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/story/prepare] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/story") {
    return exclusive(response, async () => {
    try {
      const body = await readJson(request);
      const result = await runWithTimeout(() => facebook.publishStory(body.text, Array.isArray(body.media) ? body.media : []), 170_000, "Facebook tardó demasiado en publicar la historia.");
      recordPublication({ target: { type: "story", id: "story", name: "Historia / estado" }, text: body.text, media: body.media, url: result.url, status: result?.unconfirmed ? "unconfirmed" : "published", aiConfig: await publicationAi(body.ai, body.text) });
      await persist();
      return sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/story] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/group-post/prepare") {
    return exclusive(response, async () => {
    try {
      const body = await readJson(request);
      const group = store.groups.find((item) => item.id === body.groupId);
      if (!group) return sendJson(response, 404, { ok: false, error: "Grupo no encontrado. Actualizá la lista de grupos." });
      const result = await runWithTimeout(() => facebook.prepareGroupPost(group, body.text, Array.isArray(body.media) ? body.media : []), 70_000, "Facebook tardó demasiado en preparar el grupo.");
      return sendJson(response, 200, { ok: true, group, ...result });
    } catch (error) {
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/group-post/prepare] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/group-post") {
    return exclusive(response, async () => {
    try {
      const body = await readJson(request);
      const group = store.groups.find((item) => item.id === body.groupId);
      if (!group) return sendJson(response, 404, { ok: false, error: "Grupo no encontrado." });
      const result = await runWithTimeout(() => facebook.publishGroupPost(group, body.text, Array.isArray(body.media) ? body.media : []), 330_000, "Facebook tardó demasiado en publicar en el grupo.");
      recordPublication({ target: { type: "group", id: group.id, name: group.name }, text: body.text, media: body.media, url: result.url, status: result?.pendingReview ? "pending_review" : "published", aiConfig: await publicationAi(body.ai, body.text) });
      await persist();
      return sendJson(response, 200, { ok: true, group, ...result });
    } catch (error) {
      // Freno de Facebook (anti-spam): deja el aviso global para que el panel lo muestre arriba.
      if (error.rateLimited || /limitó temporalmente lo que tu perfil/i.test(error.message)) { store.meta.groupRateLimit = { at: now(), retryAt: null }; await persist().catch(() => {}); }
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/group-post] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/page-post/prepare") {
    return exclusive(response, async () => {
    try {
      const body = await readJson(request);
      const page = store.pages.find((item) => item.id === body.pageId);
      if (!page) return sendJson(response, 404, { ok: false, error: "Página no encontrada. Actualizá la lista de páginas." });
      const result = await runWithTimeout(() => facebook.preparePagePost(page, body.text, Array.isArray(body.media) ? body.media : []), 120_000, "Facebook tardó demasiado en preparar la página.");
      // Botones que se ven en el editor de Business Suite: sirve para diagnosticar sin publicar.
      await facebook.debugShot("page-prepare");
      const buttons = await facebook.visibleButtonLabels().catch(() => []);
      const finalButton = { found: await facebook.countVisibleButtons(facebook.finalButtonPattern("página")).catch(() => 0), strictOld: await facebook.countVisibleButtons(/^(Publicar|Post)$/i).catch(() => 0) };
      return sendJson(response, 200, { ok: true, page, ...result, buttons, finalButton });
    } catch (error) {
      await facebook.debugShot("page-prepare-fallo");
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/page-post/prepare] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/page-post") {
    return exclusive(response, async () => {
    try {
      const body = await readJson(request);
      const page = store.pages.find((item) => item.id === body.pageId);
      if (!page) return sendJson(response, 404, { ok: false, error: "Página no encontrada." });
      const result = await runWithTimeout(() => facebook.publishPagePost(page, body.text, Array.isArray(body.media) ? body.media : []), 330_000, "Facebook tardó demasiado en publicar en la página.");
      recordPublication({ target: { type: "page", id: page.id, name: page.name }, text: body.text, media: body.media, url: result.url, status: result?.unconfirmed ? "unconfirmed" : "published", aiConfig: await publicationAi(body.ai, body.text) });
      await persist();
      return sendJson(response, 200, { ok: true, page, ...result });
    } catch (error) {
      if (error.identityCheck) { store.meta.identityCheck = { at: now() }; await persist().catch(() => {}); }
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/page-post] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  const scheduleMatch = url.pathname.match(/^\/api\/schedules\/([^/]+)\/prepare$/);
  if (request.method === "POST" && scheduleMatch) {
    return exclusive(response, async () => {
    try {
      const schedule = store.schedules.find((item) => item.id === scheduleMatch[1]);
      if (!schedule) return sendJson(response, 404, { ok: false, error: "Programación no encontrada." });
      const body = await readJson(request);
      const job = findScheduleJob(schedule, body.jobId, body.targetId || body.groupId || body.pageId);
      const target = job?.target;
      const stored = storedTarget(target);
      if (job?.status === "published") return sendJson(response, 409, { ok: false, error: "Esta publicación de la programación ya fue enviada." });
      if (job?.status === "running") return sendJson(response, 409, { ok: false, error: "Esta publicación ya está en curso." });
      if (!target || !stored) return sendJson(response, 404, { ok: false, error: "El próximo destino de esta programación ya no está disponible." });
      const text = job.text || schedule.text;
      const media = job.media || schedule.media || [];
      const result = target.type === "story"
        ? await runWithTimeout(() => facebook.prepareStory(text, media), 35_000, "Facebook tardó demasiado en preparar la historia.")
        : await runWithTimeout(() => facebook.prepareTarget({ ...target, ...stored }, text, media), target.type === "page" ? 120_000 : 35_000, "Facebook tardó demasiado en preparar la próxima publicación.");
      return sendJson(response, 200, { ok: true, schedule, job, target: { ...target, ...stored }, ...result });
    } catch (error) {
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/schedules/prepare] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  const publishScheduleMatch = url.pathname.match(/^\/api\/schedules\/([^/]+)\/publish$/);
  if (request.method === "POST" && publishScheduleMatch) {
    return exclusive(response, async () => {
    try {
      const schedule = store.schedules.find((item) => item.id === publishScheduleMatch[1]);
      if (!schedule) return sendJson(response, 404, { ok: false, error: "Programación no encontrada." });
      const body = await readJson(request);
      const job = findScheduleJob(schedule, body.jobId, body.targetId || body.groupId || body.pageId);
      const target = job?.target;
      const stored = storedTarget(target);
      if (job?.status === "published") return sendJson(response, 409, { ok: false, error: "Esta publicación de la programación ya fue enviada." });
      if (job?.status === "running") return sendJson(response, 409, { ok: false, error: "Esta publicación ya está en curso." });
      if (!target || !stored) return sendJson(response, 404, { ok: false, error: "El próximo destino de esta programación ya no está disponible." });
      const result = await executeScheduleJob(schedule, job, "schedule");
      return sendJson(response, 200, { ok: true, schedule, job, target: { ...target, ...stored }, ...result });
    } catch (error) {
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/schedules/publish] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  const scheduleResourceMatch = url.pathname.match(/^\/api\/schedules\/([^/]+)$/);
  if (scheduleResourceMatch && request.method === "PATCH") {
    try {
      const schedule = store.schedules.find((item) => item.id === scheduleResourceMatch[1]);
      if (!schedule) return sendJson(response, 404, { ok: false, error: "Programación no encontrada." });
      const body = await readJson(request);
      ensureScheduleJobs(schedule);
      if (typeof body.autoPublish === "boolean") {
        schedule.autoPublish = body.autoPublish;
        schedule.mode = body.autoPublish ? "automatic" : "manual";
      }
      if (["queued", "paused"].includes(body.status)) schedule.status = body.status;
      // Cancelar: lo que todavía no salió queda "cancelado" (se conserva en el historial, no se borra).
      // Lo que se está publicando en este momento no se puede frenar.
      if (body.status === "cancelled" || body.cancelJobId) {
        const cancellable = (job) => ["queued", "failed"].includes(job.status) && (!body.cancelJobId || job.id === body.cancelJobId);
        const jobs = schedule.jobs.filter(cancellable);
        if (!jobs.length) return sendJson(response, 409, { ok: false, error: "No hay publicaciones pendientes para cancelar." });
        for (const job of jobs) Object.assign(job, { status: "cancelled", cancelledAt: now() });
        if (schedule.status === "paused" && !schedule.jobs.some((job) => ["queued", "running"].includes(job.status))) schedule.status = "queued";
      }
      if (body.retryFailed === true) {
        for (const job of schedule.jobs) {
          if (job.status === "failed") {
            job.status = "queued";
            job.lastError = null;
          }
        }
        schedule.status = "queued";
      }
      refreshScheduleState(schedule);
      await persist();
      return sendJson(response, 200, { ok: true, schedule });
    } catch (error) {
      return sendJson(response, 400, { ok: false, error: error.message });
    }
  }

  if (scheduleResourceMatch && request.method === "DELETE") {
    const index = store.schedules.findIndex((item) => item.id === scheduleResourceMatch[1]);
    if (index === -1) return sendJson(response, 404, { ok: false, error: "Programación no encontrada." });
    const [schedule] = store.schedules.splice(index, 1);
    await persist();
    return sendJson(response, 200, { ok: true, schedule });
  }

  if (request.method === "POST" && url.pathname === "/api/publish/prepare") {
    return exclusive(response, async () => {
    try {
      const body = await readJson(request);
      const result = await runWithTimeout(() => facebook.preparePost(body.text, Array.isArray(body.media) ? body.media : []), 35_000, "Facebook tardó demasiado en mostrar el editor.");
      return sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/publish/prepare] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/publish") {
    return exclusive(response, async () => {
    try {
      const body = await readJson(request);
      const result = await runWithTimeout(() => facebook.publishPost(body.text, Array.isArray(body.media) ? body.media : []), 330_000, "Facebook tardó demasiado en publicar.");
      recordPublication({ target: { type: "profile", id: "profile", name: store.profile?.name || "Tu perfil" }, text: body.text, media: body.media, url: result.url, aiConfig: await publicationAi(body.ai, body.text) });
      await persist();
      return sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/publish] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/reply/prepare") {
    return exclusive(response, async () => {
    try {
      const body = await readJson(request);
      const event = store.events.find((item) => item.id === body.eventId);
      if (!event) return sendJson(response, 404, { ok: false, error: "Aviso no encontrado." });
      const result = await runWithTimeout(
        () => facebook.prepareReply(event, body.text),
        60_000,
        "Facebook tardó demasiado en mostrar el editor de respuesta."
      );
      return sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/reply/prepare] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/reply") {
    return exclusive(response, async () => {
    try {
      const body = await readJson(request);
      // Se responde un aviso o, desde Messenger, un chat directamente (aunque todavía no tenga un aviso asociado).
      const chatTarget = body.chatId ? store.chats.find((item) => item.id === String(body.chatId)) : null;
      const stored = body.eventId ? store.events.find((item) => item.id === body.eventId)
        : chatTarget ? store.events.find((item) => item.source === "messenger" && !item.duplicateOf && messengerChatId(item) === chatTarget.id) : null;
      const event = stored || (chatTarget ? { id: null, source: "messenger", url: chatTarget.url, chatId: chatTarget.id, text: chatTarget.name } : null);
      if (!event) return sendJson(response, 404, { ok: false, error: body.chatId ? "Chat no encontrado." : "Aviso no encontrado." });
      const mediaIds = (Array.isArray(body.media) ? body.media : []).map((item) => typeof item === "string" ? item : item?.id).filter(Boolean).slice(0, 10);
      const attachments = mediaIds.map((id) => mediaStore.get(id)).filter(Boolean);
      if (attachments.length !== mediaIds.length) return sendJson(response, 409, { ok: false, error: "Uno de los archivos ya no está disponible. Volvé a adjuntarlo." });
      const text = String(body.text || "").trim();
      if (!text && !attachments.length) return sendJson(response, 400, { ok: false, error: "Escribí un mensaje o adjuntá una imagen." });
      const result = await runWithTimeout(
        () => facebook.replyToEvent(event, text, attachments),
        attachments.length ? 120_000 : 60_000,
        "Facebook tardó demasiado en mostrar el botón de envío."
      );
      // Queda en el aviso: la respuesta se ve en la bandeja, como en el chat de Facebook.
      event.replies = [...(event.replies || []), { id: randomUUID(), text, media: attachments.map(({ id, name, mimeType }) => ({ id, name, mimeType })), at: now(), replyTo: result.replyTo || null }].slice(-50);
      event.read = true;
      await persist();
      // Ya respondió una persona: lo que la IA tenía pendiente para este aviso o este chat se descarta.
      const chatKey = isChatEvent(event) ? `chat:${chatTarget?.id || (event.source === "messenger" ? messengerChatId(event) : chatIdFromUrl(event.url) || event.url)}` : null;
      await ai.resolveManual({ eventId: stored?.id || null, threadKey: chatKey }).catch((error) => console.error("[ai] respuesta manual", error.message));
      if (text && stored) await crm.recordReply(event, text, body.actor).catch((error) => console.error("[crm] respuesta", error.message));
      return sendJson(response, 200, { ok: true, ...result, event: stored || null });
    } catch (error) {
      await facebook.resetComposer().catch(() => {}); // antes cerraba Chrome y cortaba la sincronización y los envíos en curso
      console.error("[api/reply] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    }
    });
  }

  if (request.method === "POST" && url.pathname === "/api/scan") {
    if (scanInProgress) return sendJson(response, 409, { ok: false, error: "Ya hay una revisión de avisos en curso." });
    scanInProgress = true;
    try {
      const body = await readJson(request);
      const result = await withSyncPage(() => performScan({ deep: body.deep === true }));
      monitorState.lastError = null;
      return sendJson(response, 200, { ok: true, ...result });
    } catch (error) {
      monitorState.lastError = error.message;
      console.error("[api/scan] falló", error.stack || error.message);
      return sendJson(response, 409, { ok: false, error: error.message });
    } finally {
      scanInProgress = false;
    }
  }

  if (request.method === "POST" && url.pathname === "/api/monitor/start") {
    // Abre Chrome solo si hace falta (antes pedía abrirlo a mano primero).
    try { await facebook.open(); } catch (error) { return sendJson(response, 409, { ok: false, error: `No se pudo abrir Facebook: ${error.message}` }); }
    startMonitor();
    await saveAutomation({ monitor: true });
    return sendJson(response, 200, { ok: true, intervalSeconds: POLL_SECONDS });
  }

  if (request.method === "POST" && url.pathname === "/api/monitor/stop") {
    stopMonitor();
    await saveAutomation({ monitor: false });
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/scheduler/start") {
    // Ya no exige Chrome abierto: el programador lo abre solo cuando hay algo para publicar.
    startScheduler();
    await saveAutomation({ scheduler: true });
    return sendJson(response, 200, { ok: true, intervalSeconds: SCHEDULE_SECONDS });
  }

  if (request.method === "POST" && url.pathname === "/api/scheduler/stop") {
    stopScheduler();
    await saveAutomation({ scheduler: false });
    return sendJson(response, 200, { ok: true });
  }

  if (request.method === "POST" && url.pathname === "/api/demo") {
    const examples = [
      {
        source: "messenger",
        externalId: "demo-thread-niro",
        text: "Ejemplo de conversación nueva para validar el panel local.",
        url: "https://www.messenger.com/",
      },
      {
        source: "facebook_notification",
        externalId: "demo-comment-reply",
        text: "Ejemplo de respuesta a un comentario tuyo para revisar el hilo.",
        url: "https://www.facebook.com/notifications",
      },
    ];
    let newCount = 0;
    for (const input of examples) {
      const result = await upsertEvent(input);
      if (result.isNew) newCount += 1;
    }
    store.meta.lastScanAt = now();
    await persist();
    return sendJson(response, 200, { ok: true, newCount });
  }

  const draftMatch = url.pathname.match(/^\/api\/drafts\/([^/]+)$/);
  if (request.method === "PATCH" && draftMatch) {
    const draft = store.drafts.find((item) => item.id === draftMatch[1]);
    if (!draft) return sendJson(response, 404, { ok: false, error: "Borrador no encontrado." });
    const body = await readJson(request);
    if (typeof body.body === "string") draft.body = body.body.slice(0, 20_000);
    if (["review", "reviewed"].includes(body.status)) draft.status = body.status;
    await persist();
    return sendJson(response, 200, { ok: true, draft });
  }

  if (request.method === "POST" && url.pathname === "/api/events/read-all") {
    let updated = 0;
    for (const event of store.events) {
      if (event.read !== true) {
        event.read = true;
        updated += 1;
      }
    }
    await persist();
    return sendJson(response, 200, { ok: true, updated });
  }

  // Detalle de un aviso (qué comentó, con qué reaccionó, en qué publicación). Se lee en una pestaña aparte.
  const eventDetailMatch = url.pathname.match(/^\/api\/events\/([^/]+)\/detail$/);
  if (request.method === "POST" && eventDetailMatch) {
    const event = store.events.find((item) => item.id === eventDetailMatch[1]);
    if (!event) return sendJson(response, 404, { ok: false, error: "Aviso no encontrado." });
    if (!event.url) return sendJson(response, 409, { ok: false, error: "Este aviso no tiene enlace a Facebook." });
    await fetchEventDetail(event);
    return sendJson(response, 200, { ok: true, event });
  }

  // Sugerencia de respuesta con Niro IA, con las mismas instrucciones de "Respuestas IA" (no envía nada).
  const eventSuggestMatch = url.pathname.match(/^\/api\/events\/([^/]+)\/suggest$/);
  if (request.method === "POST" && eventSuggestMatch) {
    const event = store.events.find((item) => item.id === eventSuggestMatch[1]);
    if (!event) return sendJson(response, 404, { ok: false, error: "Aviso no encontrado." });
    try {
      if (event.source !== "messenger" && event.url && (!event.detail || !["ok", "not_found"].includes(event.detail.status))) await fetchEventDetail(event);
      const detail = event.detail || {};
      const chat = event.source === "messenger" ? store.chats.find((item) => item.url === event.url || String(event.externalId || "").startsWith(`${item.id}:`)) : null;
      // Chats (Messenger y compradores de Marketplace): la sugerencia sale de la conversación, no del título del aviso.
      if (isChatEvent(event)) {
        const lastIncoming = (detail.chat || []).filter((row) => !row.fromMe).at(-1);
        const marketplace = event.source !== "messenger";
        const result = await ai.suggestChat({ url: chat?.url || event.url, name: chat?.name || detail.author || actorFromText(event.text)?.name || "", fallbackText: lastIncoming?.text || (marketplace ? "" : stableMessengerPreview(chat?.lastMessage || chat?.preview || "", chat?.name)), channel: marketplace ? "marketplace" : "messenger" });
        event.suggestion = { reply: result.decision.reply, shouldReply: result.decision.shouldReply, category: result.decision.category, reason: result.decision.reason, escalate: result.decision.escalate, problems: result.problems, at: now() };
        await persist();
        return sendJson(response, 200, { ok: true, suggestion: event.suggestion });
      }
      const text = detail.text || (detail.reaction ? `Reaccionó con ${detail.reaction.label} ${detail.reaction.emoji}` : event.text);
      const result = await ai.suggest({
        channel: event.kind === "mention" ? "mention" : "comment",
        text,
        personName: detail.author || chat?.name || actorFromText(event.text)?.name || "Cliente",
        postText: detail.post?.text || detail.postSnippet || "",
        ownerName: detail.post?.owner || "",
        hint: event.text,
        postUrl: event.url,
        thread: detail.thread || [],
      });
      event.suggestion = { reply: result.decision.reply, shouldReply: result.decision.shouldReply, category: result.decision.category, reason: result.decision.reason, escalate: result.decision.escalate, problems: result.problems, at: now() };
      await persist();
      return sendJson(response, 200, { ok: true, suggestion: event.suggestion });
    } catch (error) {
      return sendJson(response, 409, { ok: false, error: error.message });
    }
  }

  const eventMatch = url.pathname.match(/^\/api\/events\/([^/]+)$/);
  if (request.method === "PATCH" && eventMatch) {
    const event = store.events.find((item) => item.id === eventMatch[1]);
    if (!event) return sendJson(response, 404, { ok: false, error: "Aviso no encontrado." });
    const body = await readJson(request);
    if (typeof body.read === "boolean") event.read = body.read;
    await persist();
    return sendJson(response, 200, { ok: true, event });
  }

  return sendJson(response, 404, { ok: false, error: "Ruta no encontrada." });
}

// "Monitoreo de avisos" y "Publicación automática" se guardan en la base: siguen prendidos después de
// un reinicio del servidor (antes quedaban apagados tras cada actualización y lo programado no salía).
// stopMonitor/stopScheduler NO lo guardan porque también se usan al apagar el servicio.
async function saveAutomation(patch) {
  store.meta.automation = { ...(store.meta.automation || {}), ...patch };
  await persist();
}

// Con la sesión de Facebook cerrada, revisar cada minuto no sirve: se espera cada vez más (hasta 10 min) y se
// avisa en el log una vez por hora. Cuando la sesión vuelve, la primera revisión que funciona retoma el ritmo normal.
const MONITOR_MAX_BACKOFF_MS = 10 * 60 * 1000;
let monitorBackoffUntil = 0;
let monitorLoggedOutStreak = 0;
let monitorLoggedOutLoggedAt = 0;
const isLoggedOutMessage = (message) => /sesi[oó]n de Facebook no est[aá] activa|No hay una sesi[oó]n activa/i.test(String(message || ""));

function startMonitor() {
  if (monitorTimer) return;
  monitorState.enabled = true;
  monitorState.lastError = null;
  monitorBackoffUntil = 0;
  monitorLoggedOutStreak = 0;
  monitorTimer = setInterval(async () => {
    if (scanInProgress || shuttingDown) return;
    if (Date.now() < monitorBackoffUntil) return;
    scanInProgress = true;
    try {
      await withSyncPage(() => performScan({ deep: false }));
      monitorState.lastError = null;
      monitorLoggedOutStreak = 0;
      monitorBackoffUntil = 0;
    } catch (error) {
      monitorState.lastError = error.message;
      if (isLoggedOutMessage(error.message)) {
        monitorLoggedOutStreak += 1;
        monitorBackoffUntil = Date.now() + Math.min(MONITOR_MAX_BACKOFF_MS, POLL_SECONDS * 1000 * 2 ** Math.min(monitorLoggedOutStreak, 10));
        if (Date.now() - monitorLoggedOutLoggedAt > 60 * 60 * 1000) {
          monitorLoggedOutLoggedAt = Date.now();
          console.warn("[monitor] sesión de Facebook cerrada: se revisa con menos frecuencia hasta que se vuelva a iniciar sesión");
        }
      } else {
        console.error("[monitor] revisión falló", error.stack || error.message);
      }
    } finally {
      scanInProgress = false;
    }
  }, POLL_SECONDS * 1000);
}

function stopMonitor() {
  if (monitorTimer) clearInterval(monitorTimer);
  monitorTimer = null;
  monitorState.enabled = false;
}

function stopScheduler() {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
  schedulerState.enabled = false;
}

async function runDueSchedules() {
  // Ya no exige Chrome abierto: después de un reinicio nadie lo abría y lo programado no salía nunca.
  // executeScheduleJob lo abre (ensureAlive) solo cuando hay algo que publicar.
  if (shuttingDown || !schedulerState.enabled || scheduleRunInProgress || actionInProgress || facebook.preparedPost) return;
  const due = [];
  for (const schedule of store.schedules) {
    if (schedule.autoPublish !== true || schedule.status === "paused" || bulkRuns.has(schedule.id)) continue;
    const job = ensureScheduleJobs(schedule).find((item) => item.status === "queued" && Date.parse(item.runAt) <= Date.now());
    if (job) due.push({ schedule, job });
  }
  due.sort((a, b) => String(a.job.runAt).localeCompare(String(b.job.runAt)));
  const next = due[0];
  if (!next) return;

  scheduleRunInProgress = true;
  actionInProgress = true;
  const { schedule, job } = next;
  schedulerState.lastRunAt = now();
  try {
    await executeScheduleJob(schedule, job, "scheduler");
    schedulerState.lastError = null;
  } catch (error) {
    schedulerState.lastError = `${schedule.id}: ${error.message}`;
    console.error("[scheduler] publicación automática falló", error.stack || error.message);
  } finally {
    actionInProgress = false;
    scheduleRunInProgress = false;
  }
}

// Runner de GOTEO: publica las campañas moderadas (drip) a medida que cada grupo vence su hora,
// INDEPENDIENTE del scheduler global (que puede estar apagado). Así el goteo anda sin despertar
// otras automatizaciones. Toma el mismo candado que las demás acciones → nunca publica dos a la vez.
let dripTimer = null;
async function runDueDrips() {
  if (shuttingDown || scheduleRunInProgress || actionInProgress || facebook.preparedPost) return;
  const due = [];
  for (const schedule of store.schedules) {
    if (schedule.drip !== true || schedule.status === "paused" || bulkRuns.has(schedule.id)) continue;
    const job = ensureScheduleJobs(schedule).find((item) => item.status === "queued" && Date.parse(item.runAt) <= Date.now());
    if (job) due.push({ schedule, job });
  }
  due.sort((a, b) => String(a.job.runAt).localeCompare(String(b.job.runAt)));
  const next = due[0];
  if (!next) return;
  scheduleRunInProgress = true;
  actionInProgress = true;
  try {
    await executeScheduleJob(next.schedule, next.job, "drip");
  } catch (error) {
    console.error("[drip] publicación falló", error.message);
  } finally {
    actionInProgress = false;
    scheduleRunInProgress = false;
  }
}
// REVISIÓN DE PUBLICACIONES EN GRUPOS: mira en Facebook ("Tu contenido") si cada publicación en grupos sigue
// esperando la aprobación de un admin o ya se publicó, y corrige el historial y el calendario. Así una
// "Pendiente de aprobación" pasa sola a "Publicada" cuando el admin la aprueba, y una que Niro creyó publicada
// pero Facebook tiene retenida queda como pendiente (antes decía "Publicada" y en Facebook estaba pendiente).
// Toma el candado de a una publicación por vez: lo programado puede salir entre medio.
const groupRecheckState = { running: false, done: 0, total: 0, changed: 0, startedAt: null, finishedAt: null, summary: null };
const GROUP_RECHECK_EVERY_MS = 3 * 3_600_000;

function groupRecheckCandidates({ ids = null, days = 7, onlyPending = false } = {}) {
  const since = Date.now() - Math.max(1, Math.min(60, Number(days) || 7)) * 86_400_000;
  const wanted = Array.isArray(ids) && ids.length ? new Set(ids) : null;
  return store.publications.filter((publication) => publication.target?.type === "group"
    && (onlyPending ? publication.status === "pending_review" : ["published", "pending_review"].includes(publication.status))
    && (wanted ? wanted.has(publication.id) : Date.parse(publication.createdAt) >= since)).slice(0, 60);
}

function applyGroupState(publication, state) {
  const next = state === "pending" ? "pending_review" : state === "published" ? "published" : null;
  if (!next || next === publication.status) return false;
  publication.status = next;
  publication.correctedAt = now();
  publication.note = next === "published" ? "Un admin del grupo la aprobó: ya se ve en el grupo (revisión automática)." : "Facebook la tiene esperando la aprobación de un admin del grupo (revisión automática).";
  if (next === "published") crm.registerPublication(publication);
  const schedule = publication.scheduleId ? store.schedules.find((item) => item.id === publication.scheduleId) : null;
  const job = schedule?.jobs?.find((item) => item.id === publication.jobId);
  if (job && job.status !== "running") {
    job.status = next;
    if (next === "published") job.publishedAt = job.publishedAt || now();
    refreshScheduleState(schedule);
  }
  return true;
}

async function recheckGroupPublications(options = {}) {
  if (groupRecheckState.running) return groupRecheckState;
  const candidates = groupRecheckCandidates(options);
  Object.assign(groupRecheckState, { running: true, done: 0, total: candidates.length, changed: 0, startedAt: now(), finishedAt: null, summary: null });
  broadcast("group-recheck", groupRecheckState);
  const counts = { published: 0, pending: 0, unknown: 0 };
  const seen = new Map(); // mismo grupo + mismo texto: se busca una sola vez
  try {
    for (const publication of candidates) {
      if (shuttingDown) break;
      const key = `${publication.target.id}\n${normalizeForMatch(publication.text).slice(0, 40)}`;
      let result = seen.get(key);
      // Mismo texto en el mismo grupo varias veces (ej. una por día): si la más nueva está pendiente, de las más
      // viejas no se puede saber cuál es cuál → no se tocan. Si está publicada, las anteriores también lo están.
      if (result?.state === "pending") result = { state: null, reason: "hay una más nueva con el mismo texto pendiente" };
      if (!result) {
        // Espera su turno sin pisar una publicación en curso (hasta 10 min por ítem).
        const waitUntil = Date.now() + 10 * 60_000;
        while ((actionInProgress || scheduleRunInProgress || facebook.preparedPost) && Date.now() < waitUntil && !shuttingDown) await new Promise((resolve) => setTimeout(resolve, 2_000));
        if (actionInProgress || scheduleRunInProgress || facebook.preparedPost || shuttingDown) break;
        actionInProgress = true;
        try {
          const known = store.groups.find((group) => group.id === publication.target.id);
          const fallbackUrl = /facebook\.com\/groups\//.test(publication.url || "") ? publication.url : /^[\w.-]+$/.test(publication.target.id || "") ? `https://www.facebook.com/groups/${publication.target.id}` : "";
          result = await runWithTimeout(() => facebook.groupPostState(known?.url ? known : { url: fallbackUrl }, publication.text), 90_000, "Facebook tardó demasiado en mostrar el contenido del grupo.").catch((error) => ({ state: null, reason: error.message }));
        } finally {
          actionInProgress = false;
        }
        seen.set(key, result);
      }
      publication.recheck = { at: now(), state: result.state, reason: result.reason || null };
      counts[result.state || "unknown"] += 1;
      if (applyGroupState(publication, result.state)) groupRecheckState.changed += 1;
      groupRecheckState.done += 1;
      broadcast("group-recheck", groupRecheckState);
    }
  } finally {
    groupRecheckState.running = false;
    groupRecheckState.finishedAt = now();
    groupRecheckState.summary = counts;
    store.meta.lastGroupRecheckAt = now();
    await persist().catch(() => {});
    broadcast("group-recheck", groupRecheckState);
    broadcast("publication", {});
    console.log(`[grupos] revisión: ${groupRecheckState.done}/${groupRecheckState.total} · publicadas ${counts.published} · pendientes ${counts.pending} · sin encontrar ${counts.unknown} · cambiaron ${groupRecheckState.changed}`);
  }
  return groupRecheckState;
}

// Cada 3 h, solo las que siguen "Pendiente de aprobación" de los últimos 7 días (pocas visitas a Facebook).
setInterval(() => {
  if (shuttingDown || groupRecheckState.running || !groupRecheckCandidates({ onlyPending: true }).length) return;
  recheckGroupPublications({ onlyPending: true }).catch((error) => console.error("[grupos] revisión automática falló", error.message));
}, GROUP_RECHECK_EVERY_MS).unref();

function kickDripRunner() {
  if (!dripTimer) dripTimer = setInterval(() => { runDueDrips().catch((error) => console.error("[drip] ciclo falló", error.message)); }, SCHEDULE_SECONDS * 1000);
  runDueDrips().catch(() => {});
}

function startScheduler() {
  schedulerState.enabled = true;
  schedulerState.lastError = null;
  if (!schedulerTimer) {
    schedulerTimer = setInterval(() => {
      runDueSchedules().catch((error) => {
        schedulerState.lastError = error.message;
        console.error("[scheduler] ciclo falló", error.stack || error.message);
      });
    }, SCHEDULE_SECONDS * 1000);
    runDueSchedules().catch((error) => {
      schedulerState.lastError = error.message;
      console.error("[scheduler] inicio falló", error.stack || error.message);
    });
  }
}

async function performScan({ deep = false } = {}) {
  const settings = syncSettings();
  const detected = await facebook.scan({ deep, chats: settings.monitorChats, notifications: settings.monitorNotifications });
  applyMessengerData(detected);
  let newCount = 0;
  for (const input of [...(detected.events || []), ...(detected.notifications || [])]) {
    const result = await upsertEvent(input);
    if (result.isNew) newCount += 1;
  }
  store.meta.lastScanAt = now();
  await persist();
  broadcast("sync", { kind: "scan", newCount });
  return {
    detected: (detected.events || []).length + (detected.notifications || []).length,
    newCount,
    chatCount: detected.chats?.length || 0,
    messageCount: detected.messages?.length || 0,
    deep,
  };
}

async function serveStatic(request, response, url) {
  if (url.pathname === "/favicon.ico") {
    response.writeHead(204);
    return response.end();
  }
  const requested = url.pathname === "/" ? "/index.html" : url.pathname;
  const filePath = normalize(join(PUBLIC_DIR, requested));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    response.writeHead(403);
    return response.end("Forbidden");
  }
  try {
    const isHtml = extname(filePath) === ".html";
    // index.html/login.html llevan __NIRO_BASE__ en sus rutas (/app.js, /api/login...) para poder
    // vivir bajo un prefijo (ej. /facebook) sin tocar cada referencia; acá se reemplaza en runtime.
    const content = isHtml ? (await readFile(filePath, "utf8")).replaceAll("__NIRO_BASE__", BASE_PATH) : await readFile(filePath);
    response.writeHead(200, {
      "content-type": MIME_TYPES[extname(filePath)] || "application/octet-stream",
      // El HTML nunca se cachea: así siempre pide la versión actual de app.js/styles.css.
      "cache-control": isHtml ? "no-store" : "no-cache",
    });
    response.end(content);
  } catch {
    response.writeHead(404);
    response.end("Not found");
  }
}

await loadStore();
{
  const { merged, draftsRemoved } = dedupeMessengerEvents();
  if (merged) {
    console.log(`[events] ${merged} avisos de Messenger repetidos fusionados (${draftsRemoved} borradores automáticos quitados)`);
    await persist();
  }
}
const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || HOST}`);
  if (BASE_PATH && (url.pathname === BASE_PATH || url.pathname.startsWith(`${BASE_PATH}/`))) {
    url.pathname = url.pathname.slice(BASE_PATH.length) || "/";
  }
  applySecurityHeaders(response);
  try {
    const rejected = rejectRequest(request, url);
    if (rejected) return sendJson(response, rejected[0], { ok: false, error: rejected[1] });
    if (url.pathname === "/api/login" && request.method === "POST") return await handleLogin(request, response);
    if (url.pathname === "/api/logout" && request.method === "POST") {
      response.setHeader("set-cookie", "niro_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0");
      return sendJson(response, 200, { ok: true });
    }
    const publicAsset = ["/login.html", "/styles.css", "/favicon.ico"].includes(url.pathname);
    // Los webhooks de formularios no usan la sesión del panel: cada uno verifica su propio secreto.
    const webhook = url.pathname.startsWith("/api/crm/webhooks/");
    if (!publicAsset && !webhook && !isAuthenticated(request)) {
      if (url.pathname.startsWith("/api/")) return sendJson(response, 401, { ok: false, error: "Iniciá sesión en el panel.", login: true });
      response.writeHead(302, { location: `${BASE_PATH}/login.html` });
      return response.end();
    }
    if (url.pathname.startsWith("/api/")) await api(request, response, url);
    else await serveStatic(request, response, url);
  } catch (error) {
    console.error(`[http] ${request.method} ${url.pathname} falló`, error.stack || error.message);
    if (!response.headersSent) sendJson(response, 500, { ok: false, error: "Error interno del servidor." });
    else response.end();
  }
});

if (!PANEL_PASSWORD && !["127.0.0.1", "localhost", "::1"].includes(HOST)) {
  console.warn(`[seguridad] NIRO_HOST=${HOST} expone el panel en la red sin contraseña. Definí NIRO_PANEL_PASSWORD.`);
}

server.listen(PORT, HOST, () => {
  console.log(`Niro local disponible en http://${HOST}:${PORT}`);
  console.log(`Perfil separado: ${PROFILE_PATH}`);
  console.log("Modo seguro activo: publicar y responder requieren confirmación explícita; la automatización se activa aparte.");
  const automation = store.meta.automation || {};
  if (SCHEDULER_AUTOSTART || automation.scheduler === true) startScheduler();
  if (automation.monitor === true) startMonitor();
  if (automation.scheduler || automation.monitor) console.log(`[automation] retomado: publicación automática ${automation.scheduler ? "sí" : "no"}, monitoreo ${automation.monitor ? "sí" : "no"}`);
  ai.start();
  explorer.start();
  crm.start();
  // Un reinicio no debe cortar un envío masivo: se retoman los que tienen pendientes recientes o por venir
  // (por la hora de cada pendiente, no por cuándo se creó: "Publicar pendientes ahora" sobre una de ayer cuenta).
  let interrupted = 0;
  for (const schedule of store.schedules) {
    // Un trabajo "en proceso" al arrancar es uno que el reinicio cortó en medio de la publicación. No se sabe si
    // Facebook llegó a recibir el clic final: volver a ponerlo en cola podía duplicarla y dejarlo "en proceso"
    // trababa la programación para siempre (ni se podía cancelar). Queda "sin confirmar" para revisarlo.
    for (const job of (schedule.jobs || [])) {
      if (job.status !== "running") continue;
      job.status = "unconfirmed";
      job.publishedAt = now();
      job.lastError = "Se interrumpió por un reinicio mientras se publicaba: revisá en la red si salió.";
      recordPublication({ target: job.target, text: job.text || schedule.text, media: job.media || schedule.media || [], origin: schedule.drip ? "drip" : "scheduler", status: "unconfirmed", error: job.lastError, scheduleId: schedule.id, jobId: job.id });
      interrupted += 1;
    }
    refreshScheduleState(schedule);
    const pending = (schedule.jobs || []).filter((job) => job.status === "queued");
    const recent = pending.some((job) => Date.now() - (Date.parse(job.runAt) || 0) < 12 * 3_600_000);
    if ((schedule.bulkActive || schedule.mode === "bulk") && recent && schedule.status !== "paused") {
      console.log(`[bulk] retomando envío masivo ${schedule.id}`);
      runScheduleNow(schedule).catch((error) => console.error("[bulk] no se pudo retomar", error.message));
    }
  }
  if (interrupted) { console.warn(`[schedule] ${interrupted} publicación(es) cortadas por el reinicio quedaron "sin confirmar"`); persist().catch(() => {}); }
  kickDripRunner();
});

async function shutdown() {
  shuttingDown = true;
  stopMonitor();
  stopScheduler();
  // Se guarda lo último ANTES de cerrar la base (antes el persist() de una publicación en curso llegaba con la
  // conexión ya cerrada y el estado del trabajo se perdía).
  await persist().catch(() => {});
  await facebook.close();
  await persist().catch(() => {});
  await pgStore?.close().catch(() => {});
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
