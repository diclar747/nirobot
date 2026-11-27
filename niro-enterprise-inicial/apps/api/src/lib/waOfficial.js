// WhatsApp OFICIAL (Meta Cloud API). Módulo separado del WhatsApp Baileys.
// Cada cliente conecta su número por Embedded Signup; las campañas se cobran de la billetera (lib/wallet) por categoría.
// Si faltan las credenciales de Meta (app + token), isConfigured() = false y las acciones devuelven un error claro.
const { prisma } = require('./prisma');
const { HttpError } = require('./errors');
const { emitToOrg } = require('./realtime');
const wallet = require('./wallet');
const crypto = require('crypto');
const payload = require('./waOfficialPayload');

const GRAPH_VERSION = process.env.WA_META_GRAPH_VERSION || 'v21.0';
const GRAPH_BASE = `https://graph.facebook.com/${GRAPH_VERSION}`;
const APP_ID = () => process.env.WA_META_APP_ID || '';
const APP_SECRET = () => process.env.WA_META_APP_SECRET || '';
const VERIFY_TOKEN = () => process.env.WA_META_WEBHOOK_VERIFY_TOKEN || '';
const CONFIG_ID = () => process.env.WA_META_CONFIG_ID || '';
const SEND_DELAY_MS = Number(process.env.WA_META_SEND_DELAY_MS ?? 250);

function isConfigured() { return Boolean(APP_ID() && APP_SECRET()); }
// Datos NO secretos que el front necesita para el Embedded Signup (nunca el App Secret ni tokens).
function publicConfig() { return { appId: APP_ID(), configId: CONFIG_ID(), graphVersion: GRAPH_VERSION, embeddedReady: Boolean(isConfigured() && CONFIG_ID() && VERIFY_TOKEN()), coexistence: true, webhookConfigured: Boolean(VERIFY_TOKEN()), billingMode: process.env.WA_META_BILLING_MODE || 'customer'  }; }

// ---------------------------------------------------------------- Graph API
// Errores de Meta que el cliente puede resolver: se muestran en castellano y con el paso a seguir.
const NOT_REGISTERED = 133010;
const META_ERRORS_ES = {
  133010: 'El número todavía no está activado en WhatsApp Cloud API. Activalo con tu PIN en WhatsApp Oficial → Resumen.',
  133005: 'El PIN no coincide con la verificación en dos pasos de este número. Usá el PIN que ya tiene o cambialo en WhatsApp Manager (Números de teléfono → Verificación en dos pasos).',
  133006: 'Meta todavía no verificó este número. Terminá la verificación por SMS o llamada en WhatsApp Manager y volvé a intentar.',
  133016: 'Demasiados intentos de activación seguidos. Esperá unos minutos y volvé a intentar.',
  133004: 'El servidor de Meta no está disponible en este momento. Volvé a intentar en unos minutos.',
  131030: 'Este número de destino no está en la lista de prueba de Meta. Agregalo en WhatsApp Manager o pasá la app a modo Live.',
  131031: 'Meta bloqueó la cuenta de WhatsApp Business. Revisá los avisos en WhatsApp Manager.',
  131042: 'Hay un problema con el método de pago de la cuenta de WhatsApp en Meta. Revisalo en el Business Manager.',
  131047: 'Pasaron más de 24 h desde el último mensaje de este contacto: solo se le puede escribir con una plantilla.',
  131026: 'Meta no pudo entregar el mensaje a este número (puede que no use WhatsApp).',
  132001: 'La plantilla no existe en Meta para este idioma. Sincronizá las plantillas.',
  132000: 'La cantidad de variables no coincide con la plantilla aprobada.',
};
// Rechazos al crear plantillas (vienen con code 100 y un error_subcode).
const META_SUBCODES_ES = {
  2388024: 'Ya existe una plantilla con ese nombre en ese idioma. Cambiá el nombre (por ejemplo, agregale _2).',
  2388023: 'Meta todavía está borrando una plantilla con ese nombre. Usá otro nombre o esperá unas semanas.',
  2388299: 'Las variables no pueden ir al principio ni al final del mensaje. Agregá texto antes y después.',
  2388293: 'Hay demasiadas variables para lo corto del mensaje. Agregá más texto fijo o usá menos variables.',
  2388040: 'Uno de los textos supera el largo permitido por Meta.',
  2388047: 'El formato del encabezado no es válido. Revisá el texto o el archivo de ejemplo.',
  2388072: 'El cuerpo del mensaje tiene un formato que Meta no acepta (revisá saltos de línea seguidos, emojis o caracteres especiales).',
  2388019: 'Se alcanzó el máximo de plantillas de la cuenta de WhatsApp. Borrá las que no uses.',
};
// El número tiene que estar registrado (activado) en la Cloud API para poder enviar. Un número agregado por
// Embedded Signup o a mano queda "PENDING" / platform_type NOT_APPLICABLE hasta que se llama a /register con un PIN.
function needsRegistration(account) {
  return Boolean(account) && account.isCoexistence !== true && Boolean(account.platformType) && account.platformType !== 'CLOUD_API';
}
const NOT_REGISTERED_MSG = META_ERRORS_ES[NOT_REGISTERED];

async function graph(method, path, { token, body = null, params = null } = {}) {
  let url = `${GRAPH_BASE}${path.startsWith('/') ? path : `/${path}`}`;
  if (params) url += `?${new URLSearchParams(params).toString()}`;
  const res = await fetch(url, {
    method, signal: AbortSignal.timeout(30000),
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = data?.error?.code;
    const sub = data?.error?.error_subcode;
    const msg = META_SUBCODES_ES[sub] ? `${META_SUBCODES_ES[sub]} (#${sub})`
      : META_ERRORS_ES[code] ? `${META_ERRORS_ES[code]} (#${code})`
      : (data?.error?.error_user_msg || data?.error?.message || `Meta respondió ${res.status}`);
    throw Object.assign(new HttpError(res.status === 401 ? 502 : 400, msg), { metaError: data?.error || null, metaRejected: true });
  }
  return data;
}

// ---------------------------------------------------------------- Embedded Signup / alta de número
// El front abre el Embedded Signup de Meta y nos manda el code + wabaId + phoneNumberId. Acá se canjea el code por
// un token del negocio del cliente, se registra el número y se suscribe el webhook. Queda guardado por organización.
async function onboardAccount(organizationId, { code, wabaId, phoneNumberId, accessToken: providedToken, coexistence = false }) {
  let accessToken = providedToken || null;
  // Modo Embedded Signup: canjear el code por el token del negocio del cliente.
  // Modo directo (pruebas con tu propio número): se pega el token (System User) y se omite el canje.
  if (!accessToken) {
    if (!isConfigured()) throw new HttpError(503, 'WhatsApp Oficial todavía no está configurado (falta la app de Meta).');
    if (!code) throw new HttpError(400, 'Falta el código (code) de Meta, o pegá un token de acceso.');
    // El flujo del SDK a veces exige redirect_uri vacío al canjear el code. Probamos sin, y si falla, con vacío.
    let tokenRes = await graph('GET', '/oauth/access_token', { params: { client_id: APP_ID(), client_secret: APP_SECRET(), code } }).catch((e) => ({ __err: e }));
    if (tokenRes && tokenRes.__err) {
      tokenRes = await graph('GET', '/oauth/access_token', { params: { client_id: APP_ID(), client_secret: APP_SECRET(), code, redirect_uri: '' } }).catch(() => { throw tokenRes.__err; });
    }
    accessToken = tokenRes.access_token;
    if (!accessToken) throw new HttpError(400, 'Meta no devolvió el token de acceso.');
  }
  // Never guess the first number when the customer granted access to several assets.
  if (!wabaId) {
    const dbg = await graph('GET', '/debug_token', { token: `${APP_ID()}|${APP_SECRET()}`, params: { input_token: accessToken } });
    const ids = [...new Set((dbg.data?.granular_scopes || []).filter(s => /whatsapp_business/.test(s.scope)).flatMap(s => s.target_ids || []))];
    if (ids.length !== 1) throw new HttpError(400, 'Meta no identificó una cuenta única. Volvé a conectar y seleccioná el número del cliente.');
    wabaId = ids[0];
  }
  if (!/^\d+$/.test(String(wabaId)) || (phoneNumberId && !/^\d+$/.test(String(phoneNumberId)))) throw new HttpError(400, 'Los identificadores de Meta no son válidos.');
  const phones = await graph('GET', `/${wabaId}/phone_numbers`, { token: accessToken, params: { fields: 'id,display_phone_number,verified_name,quality_rating', limit: '100' } });
  if (!phoneNumberId && phones.data?.length === 1) phoneNumberId = phones.data[0].id;
  const phone = phones.data?.find(p => p.id === phoneNumberId);
  if (!phone) throw new HttpError(400, 'Seleccioná un número que pertenezca a la cuenta de WhatsApp autorizada.');
  const details = await graph('GET', `/${phoneNumberId}`, { token: accessToken, params: { fields: 'is_on_biz_app,platform_type' } });
  if (coexistence && details.is_on_biz_app !== true) throw new HttpError(409, 'Meta no confirmó la coexistencia con WhatsApp Business. No elimines la app; revisá la elegibilidad del número y la configuración de Embedded Signup.');
  const existing = await prisma.waOfficialAccount.findUnique({ where: { phoneNumberId } });
  if (existing && existing.organizationId !== organizationId) throw new HttpError(409, 'Este número ya pertenece a otra empresa de Niro. Contactá soporte para revisar la vinculación.');
  // Subscription failure must not be displayed as a successful connection.
  await graph('POST', `/${wabaId}/subscribed_apps`, { token: accessToken });
  const data = { wabaId, displayPhone: phone.display_phone_number || null, verifiedName: phone.verified_name || null,
    qualityRating: phone.quality_rating || null, isCoexistence: details.is_on_biz_app === true, platformType: details.platform_type || null, lastVerifiedAt: new Date(), status: 'connected', accessToken, connectedAt: new Date() };
  const account = existing
    ? await prisma.waOfficialAccount.update({ where: { id: existing.id }, data })
    : await prisma.waOfficialAccount.create({ data: { ...data, organizationId, phoneNumberId } });
  emitToOrg(organizationId, 'wa-official:account', { account: sanitizeAccount(account) });
  // El número recién vinculado todavía no envía: se activa en la Cloud API acá mismo, sin pedirle nada al cliente.
  if (needsRegistration(account)) {
    try { return await registerPhone(organizationId); }
    catch (error) { console.warn('[wa-oficial] no se pudo activar el número automáticamente:', error.message); }
  }
  return account;
}

async function getAccount(organizationId) {
  return prisma.waOfficialAccount.findFirst({ where: { organizationId }, orderBy: { connectedAt: 'desc' } });
}

async function refreshAccount(account) {
  if (!account?.accessToken) throw new HttpError(409, 'Reconectá tu cuenta de Meta.');
  try {
    const phone = await graph('GET', `/${account.phoneNumberId}`, { token: account.accessToken, params: { fields: 'display_phone_number,verified_name,quality_rating,is_on_biz_app,platform_type' } });
    const subscribed = await graph('GET', `/${account.wabaId}/subscribed_apps`, { token: account.accessToken });
    const appSubscribed = subscribed.data?.some(row => String(row.whatsapp_business_api_data?.id) === APP_ID());
    return await prisma.waOfficialAccount.update({ where: { id: account.id }, data: {
      displayPhone: phone.display_phone_number || account.displayPhone, verifiedName: phone.verified_name || account.verifiedName,
      qualityRating: phone.quality_rating || null, isCoexistence: phone.is_on_biz_app === true, platformType: phone.platform_type || null,
      status: appSubscribed ? 'connected' : 'pending', lastVerifiedAt: new Date(),
    } });
  } catch (error) {
    if (error.metaError?.code === 190) {
      await prisma.waOfficialAccount.update({ where: { id: account.id }, data: { status: 'disconnected', lastVerifiedAt: new Date() } });
      throw new HttpError(409, 'El token de Meta venció o fue revocado. Reconectá el número para volver a enviar.');
    }
    throw error;
  }
}

// Activa el número en la Cloud API (POST /{phone}/register). Meta exige un PIN de 6 dígitos, que queda como
// verificación en dos pasos del número. El Embedded Signup NO activa el número: lo tiene que hacer la plataforma.
// Sin PIN del cliente, Niro genera uno y lo guarda (para volver a activarlo si hiciera falta). Solo si el número ya
// tenía una verificación en dos pasos con otro PIN (#133005) hace falta que el cliente escriba el suyo.
function randomPin() { return String(crypto.randomInt(0, 1000000)).padStart(6, '0'); }

async function registerPhone(organizationId, pin) {
  const account = await getAccount(organizationId);
  if (!account?.accessToken) throw new HttpError(409, 'Primero conectá tu número de WhatsApp Oficial.');
  const typed = String(pin ?? '').replace(/\s/g, '');
  if (typed && !/^\d{6}$/.test(typed)) throw new HttpError(400, 'El PIN tiene que ser de 6 números.');
  const code = typed || account.registrationPin || randomPin();
  try {
    await graph('POST', `/${account.phoneNumberId}/register`, { token: account.accessToken, body: { messaging_product: 'whatsapp', pin: code } });
  } catch (error) {
    if (!typed && error.metaError?.code === 133005) {
      throw Object.assign(new HttpError(409, 'Este número ya tenía una verificación en dos pasos con otro PIN. Escribí ese PIN para activarlo (o cambialo en WhatsApp Manager → Números de teléfono → Verificación en dos pasos).'), { pinRequired: true });
    }
    throw error;
  }
  await prisma.waOfficialAccount.update({ where: { id: account.id }, data: { registrationPin: code } });
  let fresh = await refreshAccount(account).catch(() => account);
  // Meta confirmó el registro; si todavía no actualizó platform_type, no volvemos a pedir la activación.
  if (needsRegistration(fresh)) fresh = await prisma.waOfficialAccount.update({ where: { id: account.id }, data: { platformType: 'CLOUD_API', lastVerifiedAt: new Date() } });
  emitToOrg(organizationId, 'wa-official:account', { account: sanitizeAccount(fresh) });
  return fresh;
}

function sanitizeAccount(a) {
  if (!a) return null;
  return { id: a.id, wabaId: a.wabaId, phoneNumberId: a.phoneNumberId, displayPhone: a.displayPhone, verifiedName: a.verifiedName, qualityRating: a.qualityRating, messagingLimit: a.messagingLimit, status: a.status, connectedAt: a.connectedAt, isCoexistence: a.isCoexistence, platformType: a.platformType, lastVerifiedAt: a.lastVerifiedAt, needsRegistration: needsRegistration(a) };
}

// ---------------------------------------------------------------- Plantillas
function countVars(bodyText) {
  const m = String(bodyText || '').match(/\{\{\s*\d+\s*\}\}/g);
  return m ? new Set(m.map((x) => x.replace(/\D/g, ''))).size : 0;
}

// Ejemplos genéricos para las variables (Meta exige un ejemplo por variable al enviar a aprobación).
const VAR_EXAMPLES = ['Juan', 'CNID', 'Gs. 99.000', 'octubre', 'https://niro.com.py', '10%', 'tu pedido'];
function varExamples(count) { return Array.from({ length: count }, (_, i) => VAR_EXAMPLES[i] || `ejemplo${i + 1}`); }

// Arma el array de componentes de Meta a partir de los campos del builder (encabezado, cuerpo, pie, botones).
function buildComponents({ header, bodyText, footer, buttons }) {
  const components = [];
  if (header && header.format) {
    const fmt = String(header.format).toUpperCase();
    if (fmt === 'TEXT' && header.text) {
      const hc = { type: 'HEADER', format: 'TEXT', text: String(header.text).slice(0, 60) };
      const hv = (String(header.text).match(/\{\{\s*\d+\s*\}\}/g) || []).length;
      if (hv) hc.example = { header_text: [varExamples(hv)[0]] };
      components.push(hc);
    } else if (['IMAGE', 'VIDEO', 'DOCUMENT'].includes(fmt) && header.mediaHandle) {
      components.push({ type: 'HEADER', format: fmt, example: { header_handle: [header.mediaHandle] } });
    }
  }
  const body = { type: 'BODY', text: bodyText };
  const bvars = countVars(bodyText);
  if (bvars) body.example = { body_text: [varExamples(bvars)] };
  components.push(body);
  if (footer) components.push({ type: 'FOOTER', text: String(footer).slice(0, 60) });
  const btns = (buttons || []).map((b) => {
    const t = String(b.type || '').toUpperCase();
    const text = String(b.text || '').slice(0, 25);
    if (!text) return null;
    if (t === 'URL' && b.url) return { type: 'URL', text, url: String(b.url).slice(0, 2000), ...(String(b.url).includes('{{1}}') ? { example: [String(b.url).replace('{{1}}', 'ejemplo')] } : {}) };
    if (t === 'PHONE_NUMBER' && b.phone) return { type: 'PHONE_NUMBER', text, phone_number: String(b.phone) };
    if (t === 'QUICK_REPLY') return { type: 'QUICK_REPLY', text };
    return null;
  }).filter(Boolean).slice(0, 3);
  if (btns.length) components.push({ type: 'BUTTONS', buttons: btns });
  return components;
}

// Sube un archivo (imagen/video/documento) a Meta para usarlo como encabezado de una plantilla. Devuelve el "handle".
async function uploadTemplateMedia(organizationId, { buffer, fileName, mimeType }) {
  const account = await getAccount(organizationId);
  if (!account?.accessToken) throw new HttpError(409, 'Primero conectá tu número de WhatsApp Oficial.');
  if (!APP_ID() || !APP_SECRET()) throw new HttpError(503, 'Para subir imágenes/videos falta configurar la app de Meta (App ID + Secret) en el servidor.');
  payload.validateMedia({ buffer, mimeType });
  const appToken = account.accessToken;
  // 1) Iniciar la sesión de subida.
  const startUrl = `${GRAPH_BASE}/${APP_ID()}/uploads?file_name=${encodeURIComponent(fileName)}&file_length=${buffer.length}&file_type=${encodeURIComponent(mimeType)}&access_token=${encodeURIComponent(appToken)}`;
  const startRes = await fetch(startUrl, { method: 'POST', signal: AbortSignal.timeout(30000) });
  const startData = await startRes.json().catch(() => ({}));
  if (!startRes.ok || !startData.id) throw new HttpError(400, startData?.error?.message || 'Meta no inició la subida.');
  // 2) Subir los bytes.
  const upRes = await fetch(`${GRAPH_BASE}/${startData.id}`, { method: 'POST', headers: { Authorization: `OAuth ${appToken}`, file_offset: '0' }, signal: AbortSignal.timeout(60000), body: buffer });
  const upData = await upRes.json().catch(() => ({}));
  if (!upRes.ok || !upData.h) throw new HttpError(400, upData?.error?.message || 'Meta no aceptó el archivo.');
  return upData.h;
}

// Crea la plantilla en Meta y la guarda. La categoría final la define Meta (puede recategorizar).
async function createTemplate(organizationId, input) {
  const account = await getAccount(organizationId);
  if (!account) throw new HttpError(409, 'Primero conectá tu número de WhatsApp Oficial.');
  if (!account.accessToken) throw new HttpError(409, 'La conexión de tu número no tiene token válido; reconectá el número.');
  const name = String(input.name || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 512);
  const language = String(input.language || 'es').trim();
  const category = ['MARKETING', 'UTILITY', 'AUTHENTICATION'].includes(String(input.category || '').toUpperCase()) ? String(input.category).toUpperCase() : 'MARKETING';
  const bodyText = String(input.bodyText || '').trim();
  if (name.length < 2 || bodyText.length < 3) throw new HttpError(400, 'Completá el nombre y el texto de la plantilla.');
  payload.validateTemplate({ ...input, name, language, category, bodyText });
  const components = buildComponents({ header: input.header, bodyText, footer: input.footer, buttons: input.buttons });
  const metaRes = await graph('POST', `/${account.wabaId}/message_templates`, { token: account.accessToken, body: { name, language, category, components } });
  const tpl = await prisma.waOfficialTemplate.create({ data: {
    organizationId, accountId: account.id, metaTemplateId: metaRes.id ? String(metaRes.id) : null,
    name, language, category: category.toLowerCase(), status: String(metaRes.status || 'PENDING').toUpperCase(),
    bodyText, components, variablesCount: countVars(bodyText), createdByUserId: input.userId || null,
  } });
  emitToOrg(organizationId, 'wa-official:template', { template: tpl });
  return tpl;
}

async function listTemplates(organizationId) {
  // Solo las plantillas del número ACTUALMENTE conectado. Si no, se mezclan las de números
  // viejos/desconectados y el usuario ve plantillas que no puede usar ni sincronizar.
  const account = await getAccount(organizationId);
  if (!account) return [];
  return prisma.waOfficialTemplate.findMany({ where: { organizationId, accountId: account.id }, orderBy: { createdAt: 'desc' } });
}

// Sincroniza el estado (aprobada/rechazada) y la categoría FINAL desde Meta.
async function syncTemplates(organizationId) {
  const account = await getAccount(organizationId);
  if (!account?.accessToken) throw new HttpError(409, 'Conectá tu número primero.');
  let after;
  do {
  const data = await graph('GET', `/${account.wabaId}/message_templates`, { token: account.accessToken, params: { fields: 'name,status,category,id,language,components', limit: '200', ...(after ? { after } : {}) } });
  for (const t of data.data || []) {
    const bodyComp = Array.isArray(t.components) ? t.components.find((c) => String(c.type).toUpperCase() === 'BODY') : null;
    const bodyText = bodyComp?.text || '';
    const common = {
      status: String(t.status || 'PENDING').toUpperCase(),
      category: String(t.category || 'marketing').toLowerCase(),
      metaTemplateId: t.id ? String(t.id) : null,
      language: t.language || 'es',
    };
    const existing = await prisma.waOfficialTemplate.findFirst({ where: { organizationId, accountId: account.id, name: t.name, language: t.language || 'es' } });
    if (existing) {
      await prisma.waOfficialTemplate.update({ where: { id: existing.id }, data: { ...common, bodyText, components: t.components || [], variablesCount: countVars(bodyText) } });
    } else {
      // Plantilla que ya existía en Meta (ej. hello_world): la traemos para poder usarla desde Niro.
      await prisma.waOfficialTemplate.create({ data: {
        organizationId, accountId: account.id, name: t.name, ...common,
        bodyText, components: Array.isArray(t.components) ? t.components : null, variablesCount: countVars(bodyText),
      } });
    }
  }
  after = data.paging?.next ? data.paging?.cursors?.after : null;
  } while (after);
  emitToOrg(organizationId, 'wa-official:templates-synced', {});
}

// ---------------------------------------------------------------- opt-in
async function setOptIn(organizationId, phone, { source = 'manual', status = 'OPTED_IN' } = {}) {
  const p = String(phone).replace(/[^\d]/g, '');
  if (!/^[1-9]\d{6,14}$/.test(p)) throw new HttpError(400, 'Número inválido para el consentimiento.');
  return prisma.waOptIn.upsert({ where: { organizationId_phone: { organizationId, phone: p } }, update: { status, source, consentAt: new Date() }, create: { organizationId, phone: p, status, source } });
}
async function isOptedIn(organizationId, phone) {
  const p = String(phone).replace(/[^\d]/g, '');
  const row = await prisma.waOptIn.findUnique({ where: { organizationId_phone: { organizationId, phone: p } } });
  return Boolean(row && row.status === 'OPTED_IN');
}

// ---------------------------------------------------------------- envío de un mensaje de plantilla
async function sendTemplateMessage(account, { to, templateName, language, components = [], reference }) {
  return graph('POST', `/${account.phoneNumberId}/messages`, { token: account.accessToken, body: {
    messaging_product: 'whatsapp', ...(reference ? { biz_opaque_callback_data: reference } : {}), to: String(to).replace(/[^\d]/g, ''),
    type: 'template', template: { name: templateName, language: { code: language || 'es' }, ...(components.length ? { components } : {}) },
  } });
}

// ---------------------------------------------------------------- campañas
const runningCampaigns = new Set();

async function createCampaign(organizationId, userId, input) {
  const requestKey = typeof input.requestKey === 'string' && /^[a-zA-Z0-9-]{16,80}$/.test(input.requestKey) ? input.requestKey : null;
  if (!requestKey) throw new HttpError(400, 'Falta la clave de la solicitud. Actualizá Niro y volvé a intentar.');
  const existing = await prisma.waOfficialCampaign.findUnique({ where: { organizationId_requestKey: { organizationId, requestKey } } });
  if (existing) return existing;
  const account = await getAccount(organizationId);
  if (!account || account.status !== 'connected') throw new HttpError(409, 'Primero conectá tu número de WhatsApp Oficial.');
  if (needsRegistration(account)) throw new HttpError(409, NOT_REGISTERED_MSG);
  const template = await prisma.waOfficialTemplate.findFirst({ where: { organizationId, id: input.templateId } });
  if (!template) throw new HttpError(400, 'Elegí una plantilla.');
  if (template.status !== 'APPROVED') throw new HttpError(409, 'La plantilla todavía no está aprobada por Meta.');
  if (template.accountId !== account.id) throw new HttpError(409, 'La plantilla pertenece a otro número. Sincronizá las plantillas del número actual.');
  const recipients = payload.normalizeRecipients(input.recipients, template, input.options || {});
  const unitPrice = await wallet.priceFor('WHATSAPP', template.category);
  // Create the campaign and its queue atomically.
  const campaign = await prisma.$transaction(async tx => {
    const campaign = await tx.waOfficialCampaign.create({ data: {
      organizationId, requestKey, accountId: account.id, templateId: template.id, name: String(input.name || 'Campaña').slice(0, 120),
      category: template.category, unitPrice, totalCount: recipients.length, status: 'DRAFT', createdByUserId: userId || null,
    } });
    await tx.waOfficialMessage.createMany({ data: recipients.map(r => ({ organizationId, campaignId: campaign.id, phone: r.phone, category: template.category, status: 'QUEUED', variables: r.variables })) });
    return campaign;
  }).catch(async error => {
    if (error.code === 'P2002') { const found = await prisma.waOfficialCampaign.findUnique({ where: { organizationId_requestKey: { organizationId, requestKey } } }); if (found) return found; }
    throw error;
  });
  return campaign;
}

// Costo estimado de una campaña (para mostrar antes de enviar).
async function estimateCampaign(organizationId, { templateId, count }) {
  const template = await prisma.waOfficialTemplate.findFirst({ where: { organizationId, id: templateId } });
  if (!template || template.status !== 'APPROVED') throw new HttpError(400, 'Elegí una plantilla aprobada.');
  if (!Number.isInteger(count) || count < 1 || count > 20000) throw new HttpError(400, 'Cantidad de destinatarios inválida.');
  const category = template.category;
  const unitPrice = await wallet.priceFor('WHATSAPP', category);
  return { unitPrice, category, count, total: unitPrice * Math.max(0, count) };
}

// Corre la campaña: por cada destinatario con opt-in, cobra la billetera y envía. Si el envío falla, devuelve el cobro.
async function runCampaign(campaignId) {
  if (runningCampaigns.has(campaignId)) return;
  runningCampaigns.add(campaignId);
  try {
    const campaign = await prisma.waOfficialCampaign.findUnique({ where: { id: campaignId } });
    if (!campaign || !['DRAFT', 'PAUSED'].includes(campaign.status)) return;
    const account = await prisma.waOfficialAccount.findUnique({ where: { id: campaign.accountId } });
    const template = campaign.templateId ? await prisma.waOfficialTemplate.findUnique({ where: { id: campaign.templateId } }) : null;
    if (!account?.accessToken || !template || template.status !== 'APPROVED') { await prisma.waOfficialCampaign.update({ where: { id: campaignId }, data: { status: 'FAILED' } }); return; }
    // Número sin activar: no se gasta ningún destinatario; la campaña queda como está para mandarla después de activarlo.
    if (needsRegistration(account)) { emitToOrg(campaign.organizationId, 'wa-official:campaign', { campaignId, status: campaign.status, reason: 'not-registered' }); return; }
    const claimed = await prisma.waOfficialCampaign.updateMany({ where: { id: campaignId, status: { in: ['DRAFT', 'PAUSED'] } }, data: { status: 'SENDING', startedAt: new Date() } });
    if (!claimed.count) return;
    for (;;) {
      const fresh = await prisma.waOfficialCampaign.findUnique({ where: { id: campaignId } });
      if (!fresh || fresh.status === 'PAUSED' || fresh.status === 'CANCELLED') break;
      const job = await prisma.waOfficialMessage.findFirst({ where: { campaignId, status: 'QUEUED' }, orderBy: { createdAt: 'asc' } });
      if (!job) break;
      // opt-in obligatorio
      if (!(await isOptedIn(campaign.organizationId, job.phone))) {
        await prisma.waOfficialMessage.update({ where: { id: job.id }, data: { status: 'FAILED', errorMessage: 'Sin opt-in: no se puede enviar (regla de Meta).' } });
        await prisma.waOfficialCampaign.update({ where: { id: campaignId }, data: { failedCount: { increment: 1 } } });
        continue;
      }
      let components;
      try {
        const vars = Array.isArray(job.variables) ? job.variables : [];
        components = Array.isArray(job.variables?.components) ? job.variables.components : payload.buildSendComponents(template, vars);
      } catch (error) { await wallet.failOfficialMessage(job.id, error.message); continue; }
      try {
        if (!(await wallet.chargeOfficialMessage(campaign, job))) continue;
      } catch (error) {
        await prisma.waOfficialCampaign.update({ where: { id: campaignId }, data: { status: 'PAUSED' } });
        emitToOrg(campaign.organizationId, 'wa-official:campaign', { campaignId, status: 'PAUSED', reason: error.code || 'charge-error' });
        break;
      }
      let metaId;
      try {
        const response = await sendTemplateMessage(account, { to: job.phone, templateName: template.name, language: template.language, components, reference: job.id });
        metaId = response?.messages?.[0]?.id;
        if (!metaId) throw new Error('Meta no devolvió la confirmación del envío.');
      } catch (error) {
        if (error.metaRejected && error.metaError?.code === NOT_REGISTERED) {
          // Problema del número, no del destinatario: no se descarta a nadie. Se pausa hasta activar el número.
          await wallet.requeueOfficialMessage(job.id);
          try { await prisma.waOfficialAccount.update({ where: { id: account.id }, data: { platformType: 'NOT_APPLICABLE' } }); } catch { /* el estado se corrige al refrescar */ }
          await prisma.waOfficialCampaign.update({ where: { id: campaignId }, data: { status: 'PAUSED' } });
          emitToOrg(campaign.organizationId, 'wa-official:campaign', { campaignId, status: 'PAUSED', reason: 'not-registered' });
          break;
        }
        if (error.metaRejected) {
          await wallet.failOfficialMessage(job.id, error.message);
        } else {
          // A timeout can occur AFTER Meta accepted the message. Never retry or refund blindly.
          await prisma.waOfficialMessage.updateMany({ where: { id: job.id, status: 'PROCESSING' }, data: { status: 'UNKNOWN', errorMessage: 'Envío por verificar: se perdió la confirmación de Meta. No se reenvía automáticamente.' } });
          await prisma.waOfficialCampaign.update({ where: { id: campaignId }, data: { status: 'PAUSED' } });
          break;
        }
      }
      if (metaId) {
        await prisma.$transaction(async tx => {
          const updated = await tx.waOfficialMessage.updateMany({ where: { id: job.id, status: 'PROCESSING' }, data: { status: 'SENT', metaMessageId: metaId, sentAt: new Date() } });
          if (updated.count) await tx.waOfficialCampaign.update({ where: { id: campaignId }, data: { sentCount: { increment: 1 } } });
        });
      }
      emitToOrg(campaign.organizationId, 'wa-official:campaign', { campaignId });
      if (SEND_DELAY_MS) await new Promise((r) => setTimeout(r, SEND_DELAY_MS));
    }
    const left = await prisma.waOfficialMessage.count({ where: { campaignId, status: { in: ['QUEUED', 'PROCESSING', 'UNKNOWN'] } } });
    if (left === 0) {
      const sent = await prisma.waOfficialMessage.count({ where: { campaignId, status: { in: ['SENT', 'DELIVERED', 'READ'] } } });
      const finalStatus = sent === 0 ? 'FAILED' : 'COMPLETED';
      await prisma.waOfficialCampaign.update({ where: { id: campaignId }, data: { status: finalStatus, completedAt: new Date() } });
    }
    emitToOrg(campaign.organizationId, 'wa-official:campaign', { campaignId });
  } catch (error) {
    await prisma.waOfficialCampaign.updateMany({ where: { id: campaignId, status: 'SENDING' }, data: { status: 'PAUSED' } }).catch(() => {});
    throw error;
  } finally {
    runningCampaigns.delete(campaignId);
  }
}

// ---------------------------------------------------------------- webhook de Meta
function verifyWebhook(query) {
  if (VERIFY_TOKEN() && query['hub.mode'] === 'subscribe' && query['hub.verify_token'] === VERIFY_TOKEN()) return query['hub.challenge'];
  return null;
}

async function recordCampaignReply(value, incoming) {
  const sent = await prisma.waOfficialMessage.findFirst({ where: { metaMessageId: incoming.context.id }, include: { campaign: { include: { account: true } } } });
  if (!sent || sent.phone !== incoming.from || sent.campaign?.account?.phoneNumberId !== value.metadata?.phone_number_id) return;
  const text = incoming.button?.text || incoming.interactive?.button_reply?.title || incoming.interactive?.list_reply?.title || incoming.text?.body;
  if (!text) return;
  await prisma.waOfficialReply.upsert({ where: { metaMessageId: incoming.id }, update: {}, create: {
    metaMessageId: incoming.id, messageId: sent.id, phone: incoming.from, text: String(text).slice(0, 4096),
    payload: incoming.button?.payload || incoming.interactive?.button_reply?.id || incoming.interactive?.list_reply?.id || null,
  } });
  emitToOrg(sent.organizationId, 'wa-official:message', { id: sent.id });
}

// Actualiza estados de mensajes (enviado/entregado/leído/fallido) y de plantillas desde los eventos de Meta.
async function handleWebhookEvent(body) {
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      const inboxAccount = (value.messages || []).length && value.metadata?.phone_number_id
        ? await prisma.waOfficialAccount.findUnique({ where: { phoneNumberId: String(value.metadata.phone_number_id) } })
        : null;
      for (const incoming of value.messages || []) {
        if (!incoming.id || !incoming.from) continue;
        // Respuesta a una campaña: queda registrada en el historial de esa campaña.
        if (incoming.context?.id) await recordCampaignReply(value, incoming).catch((err) => console.error('[wa-oficial] respuesta de campaña', err.message));
        // Todo mensaje entrante va a la bandeja (y al bot). En segundo plano: Meta necesita el 200 rápido y reintenta
        // si tardamos; el guardado no duplica (se identifica por el id del mensaje de Meta).
        if (inboxAccount && inboxAccount.status !== 'disconnected') {
          require('./waOfficialInbox').handleInbound(inboxAccount, value, incoming).catch((err) => console.error('[wa-oficial] mensaje entrante', err.message));
        }
      }
      // estados de mensajes
      for (const st of value.statuses || []) {
        const map = { sent: 'SENT', delivered: 'DELIVERED', read: 'READ', failed: 'FAILED' };
        const status = map[st.status] || null;
        if (!status || !st.id) continue;
        const msg = await prisma.waOfficialMessage.findFirst({ where: { OR: [{ metaMessageId: String(st.id) }, ...(st.biz_opaque_callback_data ? [{ id: String(st.biz_opaque_callback_data) }] : [])] }, include: { campaign: { include: { account: true } } } });
        if (!msg) { await require('./waOfficialInbox').applyStatus(st).catch(() => false); continue; }
        if (msg.campaign?.account?.phoneNumberId !== value.metadata?.phone_number_id) continue;
        const ranks = { QUEUED: 0, SENT: 1, DELIVERED: 2, READ: 3 };
        if (msg.status === 'READ' || (status !== 'FAILED' && (ranks[status] || 0) <= (ranks[msg.status] || 0))) continue;
        if (status === 'FAILED' && ['DELIVERED', 'READ'].includes(msg.status)) continue;
        if (status === 'FAILED') { await wallet.failOfficialMessage(msg.id, st.errors?.[0]?.title || 'Fallido en Meta'); emitToOrg(msg.organizationId, 'wa-official:message', { id: msg.id, status }); continue; }
        if (msg.status === 'FAILED') continue;
        const data = { status, metaMessageId: String(st.id), errorMessage: null };
        if (status === 'DELIVERED') data.deliveredAt = new Date();
        if (status === 'READ') data.readAt = new Date();
        if (status === 'FAILED') data.errorMessage = st.errors?.[0]?.title || 'Fallido en Meta';
        await prisma.$transaction(async tx => {
          const updated = await tx.waOfficialMessage.updateMany({ where: { id: msg.id, status: msg.status }, data });
          if (updated.count && ['PROCESSING', 'UNKNOWN'].includes(msg.status) && msg.campaignId) await tx.waOfficialCampaign.update({ where: { id: msg.campaignId }, data: { sentCount: { increment: 1 } } });
        });
        emitToOrg(msg.organizationId, 'wa-official:message', { id: msg.id, status });
      }
      // estado de plantillas
      if (change.field === 'message_template_status_update') {
        await prisma.waOfficialTemplate.updateMany({
          where: { metaTemplateId: value.message_template_id ? String(value.message_template_id) : '__none__' },
          data: { status: String(value.event || 'PENDING').toUpperCase(), ...(value.reason ? { rejectionReason: String(value.reason) } : {}) },
        }).catch(() => {});
      }
    }
  }
}

module.exports = {
  isConfigured, publicConfig, GRAPH_VERSION, GRAPH_BASE, graph,
  onboardAccount, getAccount, refreshAccount, sanitizeAccount, registerPhone, needsRegistration, NOT_REGISTERED_MSG,
  createTemplate, listTemplates, syncTemplates, uploadTemplateMedia,
  setOptIn, isOptedIn,
  createCampaign, estimateCampaign, runCampaign,
  verifyWebhook, verifySignature, handleWebhookEvent, VERIFY_TOKEN, uploadCampaignMedia,
};

function verifySignature(rawBody, signature) {
  if (!APP_SECRET() || !Buffer.isBuffer(rawBody) || !/^sha256=[a-f0-9]{64}$/.test(signature || '')) return false;
  const expected = crypto.createHmac('sha256', APP_SECRET()).update(rawBody).digest();
  return crypto.timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'));
}
async function uploadCampaignMedia(organizationId, file) {
  const account = await getAccount(organizationId);
  if (!account?.accessToken) throw new HttpError(409, 'Conectá tu número primero.');
  const type = payload.validateMedia(file);
  const form = new FormData();
  form.set('messaging_product', 'whatsapp'); form.set('type', file.mimeType);
  form.set('file', new Blob([file.buffer], { type: file.mimeType }), file.fileName);
  const res = await fetch(`${GRAPH_BASE}/${account.phoneNumberId}/media`, { method: 'POST', headers: { Authorization: `Bearer ${account.accessToken}` }, body: form, signal: AbortSignal.timeout(60000) });
  const data = await res.json();
  if (!res.ok || !data.id) throw new HttpError(400, data.error?.message || 'Meta no aceptó el archivo.');
  return { id: data.id, type, filename: file.fileName };
}
