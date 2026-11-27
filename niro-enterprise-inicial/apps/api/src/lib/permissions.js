// Permisos por usuario. Propietario y administrador SIEMPRE tienen todo.
// Supervisores y agentes empiezan con todo activo (salvo los defaultOff, como Facebook); el admin puede
// prender/apagar funciones una por una.
// Se guarda solo lo que el admin cambió (permissions = { campaigns: false, ... }).

const PERMISSIONS = [
  { key: 'campaigns',      group: 'Envíos',     label: 'Campañas de WhatsApp',      description: 'Crear, iniciar y ver campañas masivas y a grupos.' },
  { key: 'statuses',       group: 'Envíos',     label: 'Estados de WhatsApp',       description: 'Publicar y programar estados.' },
  { key: 'mediaLibrary',   group: 'Envíos',     label: 'Imágenes con IA',           description: 'Crear imágenes con IA, subir imágenes a la biblioteca y usarlas en estados y redes.' },
  { key: 'calls',          group: 'Envíos',     label: 'Llamadas',                  description: 'Campañas de llamadas y audios.' },
  { key: 'sms',            group: 'Envíos',     label: 'SMS',                       description: 'Enviar SMS masivos, ver el saldo y comprar recargas.' },
  { key: 'contacts',       group: 'Contactos',  label: 'Contactos',                 description: 'Ver el directorio de contactos y sincronizar el teléfono.' },
  { key: 'contactsExport', group: 'Contactos',  label: 'Descargar contactos',       description: 'Exportar todos los contactos a CSV.' },
  { key: 'groups',         group: 'Contactos',  label: 'Grupos de WhatsApp',        description: 'Ver, sincronizar y exportar los grupos y sus integrantes.' },
  { key: 'contactsDelete', group: 'Contactos',  label: 'Eliminar contactos',        description: 'Borrar contactos y sus conversaciones.' },
  { key: 'crm',            group: 'Ventas',     label: 'CRM',                       description: 'Tablero CRM y enviar contactos a una etapa.' },
  { key: 'orders',         group: 'Ventas',     label: 'Pedidos',                   description: 'Ver y gestionar pedidos.' },
  { key: 'quickReplies',   group: 'Atención',   label: 'Crear y editar respuestas rápidas', description: 'Crear plantillas para el chat (usarlas siempre se puede).' },
  { key: 'transferChats',  group: 'Atención',   label: 'Transferir chats',          description: 'Pasar conversaciones a otro agente o departamento.' },
  { key: 'reports',        group: 'Gestión',    label: 'Reportes',                  description: 'Ver reportes y métricas.' },
  { key: 'history',        group: 'Gestión',    label: 'Historial',                 description: 'Ver y exportar el historial completo de mensajes.' },
  { key: 'management',     group: 'Gestión',    label: 'Gestión de ventas',         description: 'Ver la gestión (ventas, cotizaciones, cierres). Sin admin, solo ve la suya.' },
  // Agenda y Movimientos son personales del dueño (sus finanzas, comprobantes y citas): apagados por defecto para
  // agentes y supervisores; el admin los prende a quien corresponda.
  { key: 'agenda',         group: 'Gestión',    label: 'Agenda',                    description: 'Ver y gestionar la agenda (calendario y recordatorios).', defaultOff: true },
  { key: 'finanzas',       group: 'Gestión',    label: 'Movimientos',               description: 'Ver y registrar movimientos de dinero, balances y reportes.', defaultOff: true },
  { key: 'bot',            group: 'Automatización', label: 'Bot de flujos',         description: 'Ver y editar el flujo del bot.' },
  { key: 'aiAgents',       group: 'Automatización', label: 'Agentes de IA',         description: 'Configurar y probar agentes de IA.' },
  { key: 'developers',     group: 'Automatización', label: 'API y desarrolladores', description: 'Portal de API y webhooks.' },
  // Apagado por defecto: da acceso a publicar y responder con la cuenta de Facebook/Instagram de la empresa.
  { key: 'facebook',       group: 'Redes sociales', label: 'Facebook e Instagram',  description: 'Usar el módulo Facebook / Instagram: publicar, programar, Messenger, CRM y avisos.', defaultOff: true }
];

const KEYS = PERMISSIONS.map((p) => p.key);
// Permisos que un agente/supervisor NO tiene hasta que el admin los prende.
const DEFAULT_OFF = new Set(PERMISSIONS.filter((p) => p.defaultOff).map((p) => p.key));
const ALWAYS_FULL = ['SUPERADMIN', 'OWNER', 'ADMIN'];

function isRestrictable(role) { return !ALWAYS_FULL.includes(role); }

// Mapa completo { key: boolean } de lo que el usuario puede hacer.
function effectivePermissions(user) {
  const map = {};
  const stored = user && user.permissions && typeof user.permissions === 'object' ? user.permissions : {};
  const full = !user || !isRestrictable(user.role);
  for (const key of KEYS) map[key] = full ? true : DEFAULT_OFF.has(key) ? stored[key] === true : stored[key] !== false;
  return map;
}

// Valida lo que envía el admin y devuelve solo claves conocidas con booleanos.
function normalizePermissionsInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  for (const key of KEYS) if (typeof input[key] === 'boolean') out[key] = input[key];
  return out;
}

function requirePermission(key) {
  const { HttpError } = require('./errors');
  return (req, _res, next) => {
    if (!req.auth) return next(new HttpError(401, 'No autenticado'));
    if (req.auth.permissions && req.auth.permissions[key] === false) {
      return next(new HttpError(403, 'Tu administrador no habilitó esta función para tu usuario'));
    }
    next();
  };
}

// Lo que se guarda: solo lo que difiere del valor por defecto (false en los normales, true en los defaultOff).
function storedPermissions(input) {
  return Object.fromEntries(Object.entries(input || {}).filter(([key, value]) => (DEFAULT_OFF.has(key) ? value === true : value === false)));
}

module.exports = { PERMISSIONS, KEYS, DEFAULT_OFF, effectivePermissions, normalizePermissionsInput, storedPermissions, requirePermission, isRestrictable };
