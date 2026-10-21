const express = require('express');
const { requirePermission } = require('../lib/permissions');
const { requireAuth, requireRole, requireCsrf, requireOrgContext } = require('../middleware/auth');
const { HttpError } = require('../lib/errors');
const whatsapp = require('../lib/whatsapp');
const lines = require('../lib/whatsappLines');
const billing = require('../lib/billing');
const { prisma } = require('../lib/prisma');

const router = express.Router();

router.use(requireAuth, requireOrgContext);

router.get('/status', (req, res) => {
  res.json(whatsapp.getStatus(req.auth.organizationId));
});

// ---------- Multicanal: líneas de WhatsApp (Dashboard de Conexiones) ----------
// Combina el registro de cada línea (nombre, número, orden) con su estado EN VIVO (conectado/conectando/
// desconectado/QR, avatar, errores). El estado vive en memoria en whatsapp.js y se emite por socket
// ('whatsapp:line_status'); acá se arma la foto inicial que pide el dashboard al abrir.
function lineView(line) {
  const status = whatsapp.getStatus(line.sessionKey) || {};
  return {
    id: line.id,
    name: line.name,
    phone: status.phone || line.phone || null,
    isDefault: line.isDefault,
    position: line.position,
    status: status.status || 'disconnected',
    qr: status.qr || null,
    avatarUrl: status.avatarUrl || null,
    profileName: status.profileName || null,
    lastError: status.lastError || null,
    needsRelink: status.needsRelink || false,
    needsManualReconnect: status.needsManualReconnect || false,
    neverConnected: status.neverConnected || false
  };
}

router.get('/lines', async (req, res, next) => {
  try {
    const organizationId = req.auth.organizationId;
    // Garantiza la línea por defecto (cuentas creadas después de la migración, o Facebook que habilitó WhatsApp).
    await lines.getOrCreateDefaultLine(organizationId);
    const [all, limit] = await Promise.all([
      lines.listLines(organizationId),
      billing.lineLimitInfo(organizationId)
    ]);
    // Un AGENTE solo ve las líneas que atiende (User.lineIds). Vacío = todas (igual que la visibilidad de chats).
    // El dueño/admin/supervisor (role != AGENT) siempre ven todas, para poder gestionar las conexiones.
    // La línea por defecto se identifica por su id = organizationId, que es justo lo que se guarda en lineIds.
    let visible = all;
    if (req.auth.role === 'AGENT') {
      const me = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { lineIds: true } });
      const ids = Array.isArray(me?.lineIds) ? me.lineIds : [];
      if (ids.length) visible = all.filter((l) => ids.includes(l.id));
    }
    res.json({ lines: visible.map(lineView), limit });
  } catch (err) { next(err); }
});

router.post('/lines', requireCsrf, requireRole('OWNER', 'ADMIN'), async (req, res, next) => {
  try {
    const organizationId = req.auth.organizationId;
    await lines.getOrCreateDefaultLine(organizationId);
    // Valida el tope del plan ANTES de crear, para dar el mensaje claro ("tu plan permite N líneas…").
    await billing.assertCanAddLine(organizationId);
    const line = await lines.createLine(organizationId, { name: req.body?.name });
    await whatsapp.connect(line.sessionKey, { organizationId, lineId: line.id, isDefault: false, fresh: true });
    res.status(201).json({ line: lineView(line) });
  } catch (err) { next(err); }
});

// Reconectar una línea (resume credenciales; con body.fresh = true fuerza un QR nuevo).
router.post('/lines/:id/connect', requireCsrf, requireRole('OWNER', 'ADMIN'), async (req, res, next) => {
  try {
    const organizationId = req.auth.organizationId;
    const line = await lines.getLine(organizationId, req.params.id);
    if (!line) throw new HttpError(404, 'Línea no encontrada');
    await whatsapp.connect(line.sessionKey, { organizationId, lineId: line.id, isDefault: line.isDefault, fresh: !!req.body?.fresh });
    res.json({ line: lineView(line) });
  } catch (err) { next(err); }
});

// Detener (suspender) una línea sin desvincular el teléfono: las credenciales quedan para reconectar.
router.post('/lines/:id/suspend', requireCsrf, requireRole('OWNER', 'ADMIN'), async (req, res, next) => {
  try {
    const organizationId = req.auth.organizationId;
    const line = await lines.getLine(organizationId, req.params.id);
    if (!line) throw new HttpError(404, 'Línea no encontrada');
    await whatsapp.suspendLine(line.sessionKey);
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Renombrar una línea (nombre visible en el dashboard y arriba del chat).
router.patch('/lines/:id', requireCsrf, requireRole('OWNER', 'ADMIN'), async (req, res, next) => {
  try {
    const line = await lines.renameLine(req.auth.organizationId, req.params.id, req.body?.name);
    res.json({ line: lineView(line) });
  } catch (err) { next(err); }
});

// Eliminar una línea manualmente: desvincula el teléfono, borra la sesión del disco y quita el registro.
// La línea PRINCIPAL (por defecto) no se puede eliminar: es la base de la organización y el historial previo la referencia.
router.delete('/lines/:id', requireCsrf, requireRole('OWNER', 'ADMIN'), async (req, res, next) => {
  try {
    const organizationId = req.auth.organizationId;
    const line = await lines.getLine(organizationId, req.params.id);
    if (!line) throw new HttpError(404, 'Línea no encontrada');
    if (line.isDefault) throw new HttpError(409, 'No se puede eliminar la línea principal. Podés detenerla o reconectarla, pero no quitarla.');
    await whatsapp.disconnect(line.sessionKey);
    await require('../lib/prisma').prisma.whatsappLine.delete({ where: { id: line.id } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.get('/sessions', (req, res) => {
  res.json({ sessions: whatsapp.listSessions(req.auth.organizationId) });
});

router.post('/sync-contacts', requireCsrf, requirePermission('contacts'), async (req, res, next) => {
  try {
    if (!(await require('../lib/whatsappSync').isEnabled(req.auth.organizationId, 'contacts'))) {
      throw new HttpError(403, 'Activá “Descargar contactos” en Configuración → Sincronización con WhatsApp para importar la libreta.');
    }
    const result = await whatsapp.syncContacts(req.auth.organizationId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/sync-avatars', requireCsrf, requirePermission('contacts'), async (req, res, next) => {
  if (!(await require('../lib/whatsappSync').isEnabled(req.auth.organizationId, 'avatars'))) {
    return next(new HttpError(403, 'Activá “Descargar avatares” en Configuración → Sincronización con WhatsApp.'));
  }
  // Runs in the background (it is throttled on purpose); answer immediately.
  whatsapp.backfillAvatars(req.auth.organizationId).catch(() => {});
  res.status(202).json({ started: true });
});

router.post('/connect', requireCsrf, requireRole('OWNER', 'ADMIN'), async (req, res, next) => {
  try {
    const status = await whatsapp.connect(req.auth.organizationId, { fresh: true });
    res.json(status);
  } catch (err) {
    next(err);
  }
});

router.post('/disconnect', requireCsrf, requireRole('OWNER', 'ADMIN'), async (req, res, next) => {
  try {
    await whatsapp.disconnect(req.auth.organizationId);
    res.json({ status: 'disconnected', qr: null, phone: null });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
