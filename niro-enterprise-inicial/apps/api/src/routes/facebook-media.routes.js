// Puente interno panel de Facebook/Instagram → biblioteca de imágenes de Niro. El composer del panel lista las
// imágenes APROBADAS de la empresa y descarga la elegida para adjuntarla a la publicación.
const express = require('express');
const { HttpError } = require('../lib/errors');
const { resolvePath } = require('../lib/storage');
const media = require('../lib/mediaLibrary');
const { internalAuth } = require('./facebook-whatsapp.routes');

const router = express.Router();
router.use(internalAuth);

router.get('/', async (req, res, next) => {
  try {
    const assets = await media.list(req.organizationId, { approved: true, limit: 60 });
    res.json({ assets: assets.map((a) => ({ id: a.id, title: a.title, format: a.format, width: a.width, height: a.height, mimeType: a.mimeType, source: a.source, createdAt: a.createdAt })) });
  } catch (err) { next(err); }
});

router.get('/:id/file', async (req, res, next) => {
  try {
    const asset = await media.findOwned(req.organizationId, req.params.id);
    if (!asset.approved) throw new HttpError(409, 'La imagen no está aprobada');
    res.setHeader('Content-Type', asset.mimeType);
    res.sendFile(resolvePath(asset.storageKey), (err) => { if (err && !res.headersSent) next(new HttpError(404, 'Archivo no encontrado')); });
  } catch (err) { next(err); }
});

// El panel avisa cuando la imagen se usó en una publicación (para el contador de la biblioteca).
router.post('/:id/used', async (req, res, next) => {
  try {
    const asset = await media.findOwned(req.organizationId, req.params.id);
    await media.markUsed(asset.id);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

module.exports = router;
