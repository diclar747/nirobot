// Puente interno panel de Facebook/Instagram → WhatsApp de Niro. En "Crear publicación" del panel se puede
// elegir también el Estado de WhatsApp y grupos de WhatsApp: el panel llama acá (server-a-servidor, con la
// contraseña técnica y la organización en X-Niro-Org) y se usa la MISMA conexión de WhatsApp de la organización.
const express = require('express');
const { prisma } = require('../lib/prisma');
const { HttpError } = require('../lib/errors');
const panel = require('../lib/facebookPanel');
const whatsapp = require('../lib/whatsapp');
const statusPosts = require('../lib/statusPosts');
const { statusUpload } = require('../lib/statusMedia');
const { upload } = require('../middleware/upload');
const { servicesFor } = require('../lib/orgServices');
const billing = require('../lib/billing');

const router = express.Router();
const ORG_ID = /^[A-Za-z0-9_-]{8,64}$/;
const STATUS_TEXT_MAX = 700;
const STATUS_WAIT_MS = 300000; // un estado a todos los contactos tarda de 1 a 5 min

async function internalAuth(req, _res, next) {
  try {
    if (!panel.isInternal(req)) throw new HttpError(403, 'No autorizado');
    const organizationId = String(req.get('x-niro-org') || '');
    if (!ORG_ID.test(organizationId)) throw new HttpError(400, 'Falta la organización');
    const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { active: true } });
    if (!org || !org.active) throw new HttpError(403, 'Organización inactiva');
    const services = await servicesFor(organizationId);
    if (!services.facebook) throw new HttpError(403, 'Facebook / Instagram no está habilitado para esta organización');
    if (await billing.isBlocked(organizationId)) throw new HttpError(403, 'El plan de la organización está vencido');
    req.organizationId = organizationId;
    req.whatsappEnabled = services.whatsapp === true;
    next();
  } catch (err) {
    next(err);
  }
}
router.use(internalAuth);

function requireWhatsapp(req, _res, next) {
  if (!req.whatsappEnabled) return next(new HttpError(403, 'WhatsApp no está habilitado para esta organización'));
  if (whatsapp.getStatus(req.organizationId).status !== 'connected') {
    return next(new HttpError(409, 'WhatsApp no está conectado. Reconectá la línea en Niro para publicar.'));
  }
  next();
}

// Estado de la conexión y grupos donde participa la cuenta conectada (para armar la lista de destinos).
router.get('/state', async (req, res, next) => {
  try {
    if (!req.whatsappEnabled) return res.json({ enabled: false, connected: false, phone: null, groups: [] });
    const status = whatsapp.getStatus(req.organizationId);
    const connected = status.status === 'connected';
    let groups = [];
    let groupsError = null;
    if (connected) {
      try {
        groups = (await whatsapp.listGroups(req.organizationId)).map((group) => ({ id: group.id, name: group.name, size: group.size, canSend: group.canSend !== false }));
      } catch (err) {
        groupsError = err.message || 'No se pudieron leer los grupos';
      }
    }
    res.json({ enabled: true, connected, phone: status.phone || null, groups, groupsError });
  } catch (err) {
    next(err);
  }
});

async function waitForStatusPost(postId) {
  const limit = Date.now() + STATUS_WAIT_MS;
  for (;;) {
    const post = await prisma.whatsappStatusPost.findUnique({ where: { id: postId } });
    if (!post) throw new HttpError(404, 'La publicación del estado desapareció');
    if (post.status === 'published') return post;
    if (post.status === 'failed') throw new HttpError(502, post.errorMessage || 'WhatsApp no publicó el estado');
    // Falló el primer intento y statusPosts lo dejó para reintentar solo más tarde: el panel ya se entera del
    // error, así que se cancela ese reintento automático para que no salga duplicado si la persona reintenta.
    if (post.status === 'scheduled' && post.errorMessage) {
      await prisma.whatsappStatusPost.update({ where: { id: post.id }, data: { status: 'failed', nextAttemptAt: null } });
      throw new HttpError(502, post.errorMessage);
    }
    if (Date.now() > limit) throw new HttpError(504, 'WhatsApp sigue procesando el estado: revisalo en Niro → Estados WhatsApp antes de reintentar.');
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

function cut(text, max) {
  const value = String(text || '').trim();
  return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
}

// Estado (historia de 24 h) de WhatsApp para todos los contactos. Texto, o imagen/video con texto.
router.post('/status', requireWhatsapp, statusUpload.single('file'), async (req, res, next) => {
  try {
    const file = req.file || null;
    const text = cut(req.body.text, STATUS_TEXT_MAX);
    const contentType = !file ? 'text' : String(file.mimetype).startsWith('video/') ? 'video' : 'image';
    if (contentType === 'text' && !text) throw new HttpError(400, 'Escribí el texto del estado');
    const { post } = await statusPosts.createPost({
      organizationId: req.organizationId,
      createdByUserId: null,
      data: {
        contentType,
        textContent: contentType === 'text' ? text : undefined,
        caption: contentType !== 'text' && text ? text : undefined,
        audienceType: 'ALL', audienceTags: [], audienceContactIds: [], mode: 'NOW'
      },
      file
    });
    const done = await waitForStatusPost(post.id);
    res.status(201).json({ ok: true, post: statusPosts.sanitizePost(done) });
  } catch (err) {
    next(err);
  }
});

// Mensaje a un grupo de WhatsApp: solo grupos donde participa la cuenta conectada.
router.post('/group', requireWhatsapp, upload.single('file'), async (req, res, next) => {
  try {
    const jid = String(req.body.groupId || '');
    if (!/@g\.us$/.test(jid)) throw new HttpError(400, 'Grupo de WhatsApp inválido');
    const groups = await whatsapp.listGroups(req.organizationId);
    const group = groups.find((item) => item.id === jid);
    if (!group) throw new HttpError(404, 'Ese grupo ya no está entre los de la cuenta de WhatsApp conectada');
    if (group.canSend === false) throw new HttpError(409, `En "${group.name}" solo escriben los administradores`);
    const text = String(req.body.text || '').trim().slice(0, 4000);
    const file = req.file || null;
    if (!file && !text) throw new HttpError(400, 'Escribí el texto del mensaje');
    const waMessageId = file
      ? await whatsapp.sendMedia(req.organizationId, jid, { buffer: file.buffer, mimetype: file.mimetype, fileName: file.originalname, caption: text || undefined })
      : await whatsapp.sendText(req.organizationId, jid, text);
    res.status(201).json({ ok: true, waMessageId, group: { id: group.id, name: group.name } });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.internalAuth = internalAuth;
