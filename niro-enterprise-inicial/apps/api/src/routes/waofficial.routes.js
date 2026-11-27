// WhatsApp OFICIAL (Meta Cloud API): conexión del número, plantillas, opt-in y campañas (/api/org/wa-official).
// Además el webhook público de Meta (verificación + eventos) en /api/wa-official/webhook.
const express = require('express');
const multer = require('multer');
const { prisma } = require('../lib/prisma');
const { requireAuth, requireRole, requireCsrf, requireOrgContext } = require('../middleware/auth');
const wa = require('../lib/waOfficial');

const router = express.Router();
router.use(requireAuth, requireOrgContext);
const MANAGERS = requireRole('OWNER', 'ADMIN');
const mediaUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 16 * 1024 * 1024 } });

// Estado del módulo: si Meta está configurado, el número conectado y los totales.
router.get('/', async (req, res, next) => {
  try {
    const orgId = req.auth.organizationId;
    let account = await wa.getAccount(orgId);
    let connectionError = null;
    if (account && (!account.lastVerifiedAt || Date.now() - new Date(account.lastVerifiedAt).getTime() > 300000)) {
      try { account = await wa.refreshAccount(account); } catch (error) { connectionError = error.message; account = await wa.getAccount(orgId); }
    }
    const [templates, campaigns, optIns] = await Promise.all([
      prisma.waOfficialTemplate.count({ where: { organizationId: orgId, ...(account ? { accountId: account.id } : {}) } }),
      prisma.waOfficialCampaign.count({ where: { organizationId: orgId } }),
      prisma.waOptIn.count({ where: { organizationId: orgId, status: 'OPTED_IN' } }),
    ]);
    res.json({ connectionError, configured: wa.isConfigured(), meta: wa.publicConfig(), account: wa.sanitizeAccount(account), counts: { templates, campaigns, optIns } });
  } catch (err) { next(err); }
});

// El número de Meta como "línea" para la bandeja (chip) y para el uso de cada número en el bot. null si no hay.
router.get('/line', async (req, res, next) => {
  try { res.json({ line: await require('../lib/waOfficialInbox').metaLine(req.auth.organizationId) }); } catch (err) { next(err); }
});

// Alta del número por Embedded Signup: el front manda code + wabaId + phoneNumberId.
router.post('/connect', MANAGERS, requireCsrf, async (req, res, next) => {
  try {
    const account = await wa.onboardAccount(req.auth.organizationId, { code: req.body?.code, wabaId: req.body?.wabaId, phoneNumberId: req.body?.phoneNumberId, accessToken: req.body?.accessToken, coexistence: req.body?.coexistence === true });
    res.status(201).json({ account: wa.sanitizeAccount(account) });
  } catch (err) { next(err); }
});

// Activa el número en la Cloud API. Sin PIN, Niro usa uno propio; el PIN del cliente solo hace falta si el número
// ya tenía verificación en dos pasos (la respuesta lo indica con code PIN_REQUIRED).
router.post('/register', MANAGERS, requireCsrf, async (req, res, next) => {
  try {
    const account = await wa.registerPhone(req.auth.organizationId, req.body?.pin);
    res.json({ account: wa.sanitizeAccount(account) });
  } catch (err) {
    if (err.pinRequired) return res.status(409).json({ error: err.message, code: 'PIN_REQUIRED' });
    next(err);
  }
});

router.post('/refresh', MANAGERS, requireCsrf, async (req, res, next) => {
  try {
    const account = await wa.getAccount(req.auth.organizationId);
    res.json({ account: wa.sanitizeAccount(account ? await wa.refreshAccount(account) : null) });
  } catch (err) { next(err); }
});

// ---- Plantillas ----
router.get('/templates', async (req, res, next) => {
  try { res.json({ templates: await wa.listTemplates(req.auth.organizationId) }); } catch (err) { next(err); }
});
router.post('/templates', MANAGERS, requireCsrf, async (req, res, next) => {
  try {
    const tpl = await wa.createTemplate(req.auth.organizationId, { ...req.body, userId: req.auth.userId });
    res.status(201).json({ template: tpl });
  } catch (err) { next(err); }
});
router.post('/templates/sync', MANAGERS, requireCsrf, async (req, res, next) => {
  try { await wa.syncTemplates(req.auth.organizationId); res.json({ templates: await wa.listTemplates(req.auth.organizationId) }); } catch (err) { next(err); }
});
// Sube una imagen/video/documento para usarlo como encabezado de una plantilla. Devuelve el "handle" de Meta.
router.post('/templates/media', MANAGERS, requireCsrf, mediaUpload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Falta el archivo' });
    const handle = await wa.uploadTemplateMedia(req.auth.organizationId, { buffer: req.file.buffer, fileName: req.file.originalname || 'media', mimeType: req.file.mimetype });
    res.json({ handle });
  } catch (err) { next(err); }
});

router.post('/campaigns/media', MANAGERS, requireCsrf, mediaUpload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'Falta el archivo.' });
    const media = await wa.uploadCampaignMedia(req.auth.organizationId, { buffer: req.file.buffer, fileName: req.file.originalname || 'archivo', mimeType: req.file.mimetype });
    res.json({ media });
  } catch (err) { next(err); }
});
router.post('/campaigns/:id/pause', MANAGERS, requireCsrf, async (req, res, next) => {
  try {
    const result = await prisma.waOfficialCampaign.updateMany({ where: { id: req.params.id, organizationId: req.auth.organizationId, status: 'SENDING' }, data: { status: 'PAUSED' } });
    if (!result.count) return res.status(409).json({ error: 'La campaña no está en curso.' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ---- Opt-in ----
router.get('/opt-in', async (req, res, next) => {
  try {
    const rows = await prisma.waOptIn.findMany({ where: { organizationId: req.auth.organizationId }, orderBy: { consentAt: 'desc' }, take: 500 });
    res.json({ optIns: rows });
  } catch (err) { next(err); }
});
router.post('/opt-in', MANAGERS, requireCsrf, async (req, res, next) => {
  try {
    const phones = Array.isArray(req.body?.phones) ? req.body.phones : [];
    const source = String(req.body?.source || 'import');
    let added = 0;
    for (const p of phones.slice(0, 20000)) { if (await wa.setOptIn(req.auth.organizationId, p, { source })) added += 1; }
    res.json({ added });
  } catch (err) { next(err); }
});

// ---- Campañas ----
router.get('/campaigns', async (req, res, next) => {
  try {
    const orgId = req.auth.organizationId;
    const page = Math.max(1, Number(req.query.page) || 1);
    const take = Math.min(200, Math.max(1, Number(req.query.take) || 100));
    const q = String(req.query.q || '').trim();
    const statusF = String(req.query.status || '').trim().toUpperCase();
    // Las fechas del filtro son días de Paraguay ("2026-11-15"). Antes se tomaban como días UTC y las campañas
    // de las 21:00 a las 24:00 caían en el día siguiente.
    const pyDay = (value, plusDays = 0) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
      if (!m) return value ? new Date(String(value)) : null;
      return require('../lib/finance').zonedToUtc(+m[1], +m[2], +m[3] + plusDays, 0, 0);
    };
    const from = pyDay(req.query.from);
    const toDayEnd = req.query.to ? pyDay(req.query.to, 1) : null; // hasta el comienzo del día siguiente (sin incluirlo)
    const where = {
      organizationId: orgId,
      ...(q ? { name: { contains: q, mode: 'insensitive' } } : {}),
      ...(statusF && statusF !== 'ALL' ? { status: statusF } : {}),
      ...((from && !Number.isNaN(from.getTime())) || (toDayEnd && !Number.isNaN(toDayEnd.getTime())) ? { createdAt: {
        ...(from && !Number.isNaN(from.getTime()) ? { gte: from } : {}),
        ...(toDayEnd && !Number.isNaN(toDayEnd.getTime()) ? { lt: toDayEnd } : {}),
      } } : {}),
    };
    const [total, rows] = await Promise.all([
      prisma.waOfficialCampaign.count({ where }),
      prisma.waOfficialCampaign.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * take, take, include: { template: { select: { name: true, category: true } } } }),
    ]);
    res.json({ campaigns: rows, total, page, pages: Math.max(1, Math.ceil(total / take)) });
  } catch (err) { next(err); }
});
router.post('/campaigns/estimate', requireCsrf, async (req, res, next) => {
  try { res.json(await wa.estimateCampaign(req.auth.organizationId, { templateId: req.body?.templateId, count: Number(req.body?.count) || 0 })); } catch (err) { next(err); }
});
router.post('/campaigns', MANAGERS, requireCsrf, async (req, res, next) => {
  try {
    const campaign = await wa.createCampaign(req.auth.organizationId, req.auth.userId, req.body || {});
    if (req.body?.startNow) wa.runCampaign(campaign.id).catch((e) => console.error('[wa-oficial] campaña falló', e.message));
    res.status(201).json({ campaign });
  } catch (err) { next(err); }
});
router.post('/campaigns/:id/send', MANAGERS, requireCsrf, async (req, res, next) => {
  try {
    const campaign = await prisma.waOfficialCampaign.findFirst({ where: { id: req.params.id, organizationId: req.auth.organizationId } });
    if (!campaign) return res.status(404).json({ error: 'Campaña no encontrada' });
    if (!['DRAFT', 'PAUSED'].includes(campaign.status)) return res.status(409).json({ error: 'Solo se pueden iniciar borradores o reanudar campañas pausadas.' });
    const account = await prisma.waOfficialAccount.findUnique({ where: { id: campaign.accountId } });
    if (wa.needsRegistration(account)) return res.status(409).json({ error: wa.NOT_REGISTERED_MSG });
    wa.runCampaign(campaign.id).catch((e) => console.error('[wa-oficial] campaña falló', e.message));
    res.status(202).json({ ok: true });
  } catch (err) { next(err); }
});
router.get('/campaigns/:id', async (req, res, next) => {
  try {
    const campaign = await prisma.waOfficialCampaign.findFirst({ where: { id: req.params.id, organizationId: req.auth.organizationId }, include: { template: true } });
    if (!campaign) return res.status(404).json({ error: 'Campaña no encontrada' });
    const messages = await prisma.waOfficialMessage.findMany({ where: { campaignId: campaign.id }, orderBy: { createdAt: 'asc' }, take: 1000, include: { replies: { orderBy: { receivedAt: 'desc' }, take: 10 } } });
    res.json({ campaign, messages });
  } catch (err) { next(err); }
});

// ============ Webhook público de Meta (sin auth): verificación + eventos ============
const webhook = express.Router();
webhook.get('/', (req, res) => {
  const challenge = wa.verifyWebhook(req.query);
  if (challenge) return res.status(200).send(challenge);
  return res.sendStatus(403);
});
webhook.post('/', async (req, res) => {
  if (!wa.verifySignature(req.rawBody, req.get('x-hub-signature-256'))) return res.sendStatus(401);
  try { await wa.handleWebhookEvent(req.body); res.sendStatus(200); }
  catch (err) { console.error('[wa-oficial] webhook error', err.message); res.sendStatus(500); }
});

module.exports = { router, webhook };
