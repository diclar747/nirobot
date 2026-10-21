// Biblioteca de imágenes: /api/org/media-library. Generar con IA, subir, aprobar y usar en Estados de WhatsApp.
const express = require('express');
const multer = require('multer');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { audit } = require('../lib/audit');
const { HttpError } = require('../lib/errors');
const { requirePermission } = require('../lib/permissions');
const { requireAuth, requireCsrf, requireOrgContext } = require('../middleware/auth');
const { resolvePath } = require('../lib/storage');
const media = require('../lib/mediaLibrary');

const router = express.Router();
router.use(requireAuth, requireOrgContext, requirePermission('mediaLibrary'));

const MAX_UPLOAD_MB = 15;
const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(String(file.mimetype).toLowerCase())) return cb(null, true);
    cb(new HttpError(400, 'Solo se permiten imágenes JPG, PNG o WebP'));
  }
});
function uploadMany(req, res, next) {
  imageUpload.array('files', 10)(req, res, (err) => {
    if (err instanceof multer.MulterError) return next(new HttpError(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400, err.code === 'LIMIT_FILE_SIZE' ? `Cada imagen puede pesar hasta ${MAX_UPLOAD_MB} MB` : 'No se pudo subir la imagen'));
    next(err);
  });
}

// Aprobar una imagen para publicarla: propietario, administrador o supervisor (no un agente).
const APPROVERS = ['SUPERADMIN', 'OWNER', 'ADMIN', 'SUPERVISOR'];
const canApprove = (req) => APPROVERS.includes(req.auth.role);

router.get('/', async (req, res, next) => {
  try {
    const q = req.query;
    const approved = q.approved === 'true' ? true : q.approved === 'false' ? false : undefined;
    const source = q.source === 'ai' || q.source === 'upload' ? q.source : undefined;
    const format = media.FORMATS[q.format] ? q.format : undefined;
    const [assets, brand, usage] = await Promise.all([
      media.list(req.auth.organizationId, { approved, source, format, limit: q.limit, before: typeof q.before === 'string' ? q.before : undefined }),
      media.getBrand(req.auth.organizationId),
      media.usage(req.auth.organizationId)
    ]);
    const formats = Object.entries(media.FORMATS).map(([key, f]) => ({ key, label: f.label, hint: f.hint, size: f.size }));
    res.json({ assets: assets.map(media.sanitize), brand, usage, formats, canApprove: canApprove(req), aiConfigured: require('../lib/niroAi').isConfigured() });
  } catch (err) { next(err); }
});

router.put('/brand', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({
      businessName: z.string().max(80).optional(), colors: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/)).max(5).optional(),
      style: z.string().max(300).optional(), tone: z.string().max(200).optional(), avoid: z.string().max(300).optional()
    }).parse(req.body || {});
    const brand = await media.saveBrand(req.auth.organizationId, body);
    await audit(prisma, { organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: 'media.brand_updated', entityType: 'OrganizationSettings', entityId: req.auth.organizationId });
    res.json({ brand });
  } catch (err) { next(err); }
});

router.post('/generate', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({
      prompt: z.string().trim().min(5, 'Describí la imagen con un poco más de detalle').max(1500),
      format: z.enum(['square', 'vertical', 'horizontal']).default('square'),
      title: z.string().max(120).optional(),
      useBrand: z.boolean().default(true)
    }).parse(req.body || {});
    const asset = await media.generate(req.auth.organizationId, req.auth.userId, body);
    await audit(prisma, { organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: 'media.generated', entityType: 'MediaAsset', entityId: asset.id, metadata: { format: asset.format, cost: asset.cost === null ? null : Number(asset.cost) } });
    res.status(201).json({ asset: media.sanitize(asset), usage: await media.usage(req.auth.organizationId) });
  } catch (err) { next(err); }
});

router.post('/upload', requireCsrf, uploadMany, async (req, res, next) => {
  try {
    const files = req.files || [];
    if (!files.length) throw new HttpError(400, 'Elegí una imagen');
    const assets = [];
    for (const file of files) assets.push(await media.saveUpload(req.auth.organizationId, req.auth.userId, file, { title: files.length === 1 ? req.body.title : '' }));
    await audit(prisma, { organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: 'media.uploaded', entityType: 'MediaAsset', entityId: assets[0].id, metadata: { count: assets.length } });
    res.status(201).json({ assets: assets.map(media.sanitize) });
  } catch (err) { next(err); }
});

router.get('/:id/file', async (req, res, next) => {
  try {
    const asset = await media.findOwned(req.auth.organizationId, req.params.id);
    res.setHeader('Content-Type', asset.mimeType);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    if (req.query.download === '1') res.setHeader('Content-Disposition', `attachment; filename="${(asset.title || 'imagen').replace(/[^\w\- áéíóúñÁÉÍÓÚÑ]/g, '').slice(0, 60) || 'imagen'}${asset.mimeType === 'image/png' ? '.png' : asset.mimeType === 'image/webp' ? '.webp' : '.jpg'}"`);
    res.sendFile(resolvePath(asset.storageKey), (err) => { if (err && !res.headersSent) next(new HttpError(404, 'Archivo no encontrado')); });
  } catch (err) { next(err); }
});

router.patch('/:id', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ title: z.string().max(120).optional(), approved: z.boolean().optional() }).parse(req.body || {});
    if (body.approved !== undefined && !canApprove(req)) throw new HttpError(403, 'Solo un supervisor o administrador puede aprobar imágenes');
    const asset = await media.update(req.auth.organizationId, req.params.id, body, req.auth.userId);
    if (body.approved !== undefined) await audit(prisma, { organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: body.approved ? 'media.approved' : 'media.unapproved', entityType: 'MediaAsset', entityId: asset.id });
    res.json({ asset: media.sanitize(asset) });
  } catch (err) { next(err); }
});

router.delete('/:id', requireCsrf, async (req, res, next) => {
  try {
    const asset = await media.remove(req.auth.organizationId, req.params.id);
    await audit(prisma, { organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: 'media.deleted', entityType: 'MediaAsset', entityId: asset.id });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Publicar una imagen aprobada como Estado de WhatsApp (ahora o programado), a todos los contactos.
router.post('/:id/whatsapp-status', requireCsrf, async (req, res, next) => {
  try {
    if (req.auth.permissions && req.auth.permissions.statuses === false) throw new HttpError(403, 'Tu administrador no habilitó los Estados de WhatsApp para tu usuario');
    if (!(await require('../lib/orgServices').servicesFor(req.auth.organizationId)).whatsapp) throw new HttpError(403, 'WhatsApp no está habilitado para tu empresa');
    const body = z.object({ caption: z.string().max(700).optional(), mode: z.enum(['NOW', 'SCHEDULED']).default('NOW'), scheduledAt: z.string().min(10).optional() }).parse(req.body || {});
    const { asset, file } = await media.fileForPublish(req.auth.organizationId, req.params.id);
    const posts = require('../lib/statusPosts');
    const { post, audience } = await posts.createPost({
      organizationId: req.auth.organizationId, createdByUserId: req.auth.userId, file,
      data: { contentType: 'image', caption: body.caption, audienceType: 'ALL', audienceTags: [], audienceContactIds: [], mode: body.mode, scheduledAt: body.scheduledAt }
    });
    await media.markUsed(asset.id);
    await audit(prisma, { organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: 'status_post.created', entityType: 'WhatsappStatusPost', entityId: post.id, metadata: { mode: body.mode, contentType: 'image', audience: audience.count, mediaAssetId: asset.id } });
    res.status(201).json({ post: posts.sanitizePost(post) });
  } catch (err) { next(err); }
});

module.exports = router;
