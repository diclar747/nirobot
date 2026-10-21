// Mi perfil (nombre, teléfono y foto) y fotos de perfil del equipo. Cada persona edita lo suyo;
// propietario y administrador también pueden ponerle o quitarle la foto a cualquiera de la empresa.
const express = require('express');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { requireAuth, requireCsrf, requireOrgContext, requireRole } = require('../middleware/auth');
const { upload } = require('../middleware/upload');
const { HttpError } = require('../lib/errors');
const { audit } = require('../lib/audit');
const { saveFile, resolvePath } = require('../lib/storage');
const { extensionFor, normalizeMimeType } = require('../lib/attachments');
const { userAvatarUrl } = require('../lib/userAvatars');

const router = express.Router();
router.use(requireAuth, requireOrgContext);

const AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const AVATAR_MAX_BYTES = 5 * 1024 * 1024;

router.get('/avatar/:orgId/:file', (req, res, next) => {
  if (req.params.orgId !== req.auth.organizationId) return next(new HttpError(404, 'Imagen no encontrada'));
  let filePath;
  try {
    filePath = resolvePath(`${req.params.orgId}/${req.params.file}`);
  } catch {
    return next(new HttpError(404, 'Imagen no encontrada'));
  }
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(filePath, (err) => { if (err && !res.headersSent) next(new HttpError(404, 'Imagen no encontrada')); });
});

async function loadProfile(userId) {
  return prisma.user.findUnique({ where: { id: userId }, include: { organization: { select: { whatsappAvatarKey: true } } } });
}

function present(user) {
  return { id: user.id, name: user.name, email: user.email, phone: user.phone || null, role: user.role, avatarUrl: userAvatarUrl(user, user.organization), partnerVerified: Boolean(user.partnerVerifiedAt) };
}

router.get('/', async (req, res, next) => {
  try {
    res.json({ profile: present(await loadProfile(req.auth.userId)) });
  } catch (err) {
    next(err);
  }
});

const profileSchema = z.object({
  name: z.string().trim().min(2, 'El nombre debe tener al menos 2 letras').max(80).optional(),
  phone: z.string().trim().regex(/^\+?\d{6,15}$/, 'Teléfono inválido: solo números, con código de país').nullable().optional()
});

router.patch('/', requireCsrf, async (req, res, next) => {
  try {
    const data = profileSchema.parse(req.body || {});
    if (data.phone === '') data.phone = null;
    const user = await prisma.user.update({ where: { id: req.auth.userId }, data, include: { organization: { select: { whatsappAvatarKey: true } } } });
    await audit(prisma, { organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: 'profile.updated', entityType: 'User', entityId: user.id, metadata: data });
    res.json({ profile: present(user) });
  } catch (err) {
    if (err instanceof z.ZodError) return next(new HttpError(400, err.issues[0]?.message || 'Datos inválidos'));
    next(err);
  }
});

async function setAvatar(req, targetId, file) {
  if (file) {
    const mimeType = normalizeMimeType(file.mimetype);
    if (!AVATAR_TYPES.has(mimeType)) throw new HttpError(400, 'La foto tiene que ser JPG, PNG, WEBP o GIF');
    if (file.size > AVATAR_MAX_BYTES) throw new HttpError(400, 'La foto no puede superar 5 MB');
  }
  const avatarKey = file ? await saveFile(req.auth.organizationId, file.buffer, extensionFor(normalizeMimeType(file.mimetype))) : null;
  const user = await prisma.user.update({ where: { id: targetId }, data: { avatarKey }, include: { organization: { select: { whatsappAvatarKey: true } } } });
  await audit(prisma, { organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: file ? 'user.avatar_set' : 'user.avatar_removed', entityType: 'User', entityId: targetId, metadata: {} });
  return present(user);
}

router.post('/avatar', requireCsrf, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new HttpError(400, 'Falta la foto');
    res.json({ profile: await setAvatar(req, req.auth.userId, req.file) });
  } catch (err) {
    next(err);
  }
});

router.delete('/avatar', requireCsrf, async (req, res, next) => {
  try {
    res.json({ profile: await setAvatar(req, req.auth.userId, null) });
  } catch (err) {
    next(err);
  }
});

// Un administrador le pone o quita la foto a alguien del equipo (a otro propietario, solo un propietario).
async function assertCanManage(req, targetId) {
  const target = await prisma.user.findFirst({ where: { id: targetId, organizationId: req.auth.organizationId }, select: { id: true, role: true } });
  if (!target) throw new HttpError(404, 'Usuario no encontrado');
  if (target.role === 'OWNER' && target.id !== req.auth.userId && req.auth.role !== 'OWNER') throw new HttpError(403, 'Solo un propietario puede cambiar la foto de otro propietario');
  return target;
}

router.post('/users/:id/avatar', requireRole('OWNER', 'ADMIN'), requireCsrf, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw new HttpError(400, 'Falta la foto');
    const target = await assertCanManage(req, req.params.id);
    res.json({ profile: await setAvatar(req, target.id, req.file) });
  } catch (err) {
    next(err);
  }
});

router.delete('/users/:id/avatar', requireRole('OWNER', 'ADMIN'), requireCsrf, async (req, res, next) => {
  try {
    const target = await assertCanManage(req, req.params.id);
    res.json({ profile: await setAvatar(req, target.id, null) });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
