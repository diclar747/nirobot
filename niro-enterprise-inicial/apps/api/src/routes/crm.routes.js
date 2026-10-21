// Tableros del CRM: /api/org/crm. Todo queda dentro de la empresa de la sesión (cada consulta filtra por organización).
//  · Ver tableros y mover tarjetas: quien tiene el permiso "CRM".
//  · Crear o renombrar tableros y etapas, escribir los mensajes, prender avisos, mover en bloque y limpiar o
//    restaurar: solo propietario y administrador.
const express = require('express');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { audit } = require('../lib/audit');
const { HttpError } = require('../lib/errors');
const { requireAuth, requireRole, requireCsrf, requireOrgContext } = require('../middleware/auth');
const { requirePermission } = require('../lib/permissions');
const boards = require('../lib/crmBoards');
const notifications = require('../lib/crmNotifications');
const whatsapp = require('../lib/whatsapp');

const router = express.Router();
router.use(requireAuth, requireOrgContext, requirePermission('crm'));
const admin = requireRole('OWNER', 'ADMIN');

const org = (req) => req.auth.organizationId;
async function actorOf(req) {
  const user = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { id: true, name: true } });
  return user || { id: req.auth.userId, name: null };
}
const log = (req, action, entityType, entityId, metadata) => audit(prisma, { organizationId: org(req), actorUserId: req.auth.userId, action, entityType, entityId, metadata });

// Tableros con sus etapas, y lo que necesita el editor de avisos: interruptor general, cuenta que envía y variables.
router.get('/boards', async (req, res, next) => {
  try {
    const [list, enabled, organization] = await Promise.all([
      boards.listBoards(org(req)), notifications.globalEnabled(org(req)),
      prisma.organization.findUnique({ where: { id: org(req) }, select: { name: true } })
    ]);
    const status = whatsapp.getStatus(org(req));
    res.json({
      boards: list,
      notifications: {
        enabled, variables: notifications.VARIABLES, maxLength: notifications.MAX_LENGTH, businessName: organization ? organization.name : '',
        account: { channel: 'whatsapp', connected: Boolean(status && status.status === 'connected'), phone: status && status.phone ? `+${String(status.phone).replace(/\D/g, '')}` : null }
      },
      canManage: ['OWNER', 'ADMIN'].includes(req.auth.role)
    });
  } catch (err) { next(err); }
});

router.post('/boards', admin, requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ name: z.string().max(80), stages: z.array(z.string().max(60)).min(2).max(12) }).parse(req.body || {});
    const board = await boards.createBoard(org(req), body, req.auth.userId);
    await log(req, 'crm.board_created', 'CrmBoard', board.id, { name: board.name, stages: board.stages.map((s) => s.name) });
    res.status(201).json({ board });
  } catch (err) { next(err); }
});

router.patch('/boards/:id', admin, requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ name: z.string().max(80).optional(), notifyEnabled: z.boolean().optional() }).refine((v) => Object.keys(v).length > 0, { message: 'No hay cambios para aplicar' }).parse(req.body || {});
    const { board, cancelled } = await boards.updateBoard(org(req), req.params.id, body);
    await log(req, body.notifyEnabled === undefined ? 'crm.board_renamed' : body.notifyEnabled ? 'crm.board_notifications_on' : 'crm.board_notifications_off', 'CrmBoard', board.id, { ...body, cancelled });
    res.json({ board, cancelled });
  } catch (err) { next(err); }
});

router.delete('/boards/:id', admin, requireCsrf, async (req, res, next) => {
  try {
    const board = await boards.deleteBoard(org(req), req.params.id);
    await log(req, 'crm.board_deleted', 'CrmBoard', board.id, { name: board.name });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.post('/boards/:id/stages', admin, requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ name: z.string().max(60), color: z.string().max(9).optional() }).parse(req.body || {});
    const stage = await boards.addStage(org(req), req.params.id, body);
    await log(req, 'crm.stage_created', 'CrmBoardStage', stage.id, { name: stage.name });
    res.status(201).json({ stage });
  } catch (err) { next(err); }
});

router.post('/boards/:id/stages/reorder', admin, requireCsrf, async (req, res, next) => {
  try {
    const { stageIds } = z.object({ stageIds: z.array(z.string()).min(2).max(12) }).parse(req.body || {});
    res.json({ board: await boards.reorderStages(org(req), req.params.id, stageIds) });
  } catch (err) { next(err); }
});

router.patch('/stages/:id', admin, requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({
      name: z.string().max(60).optional(), color: z.string().max(9).optional(), notifyEnabled: z.boolean().optional(),
      notifyOnce: z.boolean().optional(), messageTemplate: z.string().max(4000).optional()
    }).refine((v) => Object.keys(v).length > 0, { message: 'No hay cambios para aplicar' }).parse(req.body || {});
    const { stage, cancelled } = await boards.updateStage(org(req), req.params.id, body);
    await log(req, 'crm.stage_updated', 'CrmBoardStage', stage.id, { changed: Object.keys(body), notifyEnabled: stage.notifyEnabled, cancelled });
    res.json({ stage, cancelled });
  } catch (err) { next(err); }
});

router.delete('/stages/:id', admin, requireCsrf, async (req, res, next) => {
  try {
    const stage = await boards.deleteStage(org(req), req.params.id);
    await log(req, 'crm.stage_deleted', 'CrmBoardStage', stage.id, { name: stage.name });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// Vista previa del mensaje de una etapa con datos de ejemplo (no envía nada).
router.post('/stages/:id/preview', admin, requireCsrf, async (req, res, next) => {
  try {
    const { template } = z.object({ template: z.string().max(4000) }).parse(req.body || {});
    const stage = await prisma.crmBoardStage.findFirst({ where: { id: req.params.id, organizationId: org(req) }, include: { board: { select: { name: true } } } });
    if (!stage) throw new HttpError(404, 'Etapa no encontrada');
    const organization = await prisma.organization.findUnique({ where: { id: org(req) }, select: { name: true } });
    res.json(notifications.preview({ template, boardName: stage.board.name, stageName: stage.name, businessName: organization ? organization.name : '' }));
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- Embudo de ventas (sus tarjetas son las conversaciones)
// Un agente ve en el tablero las mismas conversaciones que en su bandeja.
const chatAccess = require('../lib/chatAccess');
const visibilityOf = async (req) => (req.auth.role !== 'AGENT' ? {} : chatAccess.agentVisibilityWhere(await chatAccess.agentAccess(org(req), req.auth.userId)));

// Totales reales por etapa + la primera página de cada columna.
router.get('/funnel', async (req, res, next) => {
  try {
    const visibility = await visibilityOf(req);
    const [counts, pages] = await Promise.all([
      boards.funnelCounts(org(req), visibility),
      Promise.all(boards.FUNNEL_STAGES.map((stage) => boards.funnelPage(org(req), stage.key, { visibility })))
    ]);
    res.json({ counts, conversations: pages.flat(), pageSize: boards.FUNNEL_PAGE });
  } catch (err) { next(err); }
});

router.get('/funnel/counts', async (req, res, next) => {
  try { res.json({ counts: await boards.funnelCounts(org(req), await visibilityOf(req)) }); } catch (err) { next(err); }
});

// Más tarjetas de una columna («Ver más»).
router.get('/funnel/:stage', async (req, res, next) => {
  try {
    res.json({ conversations: await boards.funnelPage(org(req), String(req.params.stage), { skip: req.query.skip, visibility: await visibilityOf(req) }), pageSize: boards.FUNNEL_PAGE });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- Tarjetas
router.get('/boards/:id/cards', async (req, res, next) => {
  try { res.json({ cards: await boards.listCards(org(req), req.params.id) }); } catch (err) { next(err); }
});

router.post('/boards/:id/cards', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({
      contactId: z.string().min(1), stageId: z.string().min(1).optional(), orderId: z.string().min(1).nullable().optional(),
      title: z.string().max(160).optional(), notify: z.boolean().optional(), moveId: z.string().max(80).optional()
    }).parse(req.body || {});
    const result = await boards.createCard(org(req), req.params.id, body, await actorOf(req));
    await log(req, 'crm.card_created', 'CrmCard', result.card.id, { boardId: req.params.id, stageId: result.card.stageId, notify: body.notify === true });
    require('../lib/realtime').emitToOrg(org(req), 'crm:card', { boardId: req.params.id, cardId: result.card.id });
    res.status(201).json(result);
  } catch (err) { next(err); }
});

// En qué tableros propios está cada contacto (para las etiquetas de la bandeja de conversaciones).
router.get('/placements', async (req, res, next) => {
  try { res.json({ placements: await boards.placements(org(req)) }); } catch (err) { next(err); }
});

// Desde el chat: enviar el contacto a una etapa de un tablero. Crea su tarjeta o mueve la que ya tiene.
router.post('/boards/:id/place', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ contactId: z.string().min(1), conversationId: z.string().min(1).nullable().optional(), stageId: z.string().min(1), moveId: z.string().min(4).max(80) }).parse(req.body || {});
    const result = await boards.place(org(req), req.params.id, body, await actorOf(req));
    if (result.moved) {
      await log(req, result.created ? 'crm.card_created' : 'crm.card_moved', 'CrmCard', result.card.id, { boardId: req.params.id, to: result.card.stageId, from: result.fromStageId || null, fromChat: true, notification: result.notification ? result.notification.status : null });
      require('../lib/realtime').emitToOrg(org(req), 'crm:card', { boardId: req.params.id, cardId: result.card.id });
    }
    res.status(result.created ? 201 : 200).json(result);
  } catch (err) { next(err); }
});

router.patch('/cards/:id', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ title: z.string().max(160).nullable().optional(), orderId: z.string().min(1).nullable().optional() }).refine((v) => Object.keys(v).length > 0, { message: 'No hay cambios para aplicar' }).parse(req.body || {});
    res.json({ card: await boards.updateCard(org(req), req.params.id, body) });
  } catch (err) { next(err); }
});

// Arrastrar una tarjeta a otra etapa. moveId identifica el gesto: repetir el mismo pedido no duplica el aviso.
router.post('/cards/:id/move', requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ stageId: z.string().min(1), moveId: z.string().min(4).max(80) }).parse(req.body || {});
    const result = await boards.moveCard(org(req), req.params.id, body, await actorOf(req));
    if (result.moved) {
      await log(req, 'crm.card_moved', 'CrmCard', result.card.id, { from: result.fromStageId, to: result.card.stageId, notification: result.notification ? result.notification.status : null });
      require('../lib/realtime').emitToOrg(org(req), 'crm:card', { boardId: result.card.boardId, cardId: result.card.id });
    }
    res.json(result);
  } catch (err) { next(err); }
});

// Mover todas las tarjetas de una etapa a otra: hay que indicar expresamente si se notifica (notify true o false).
router.post('/boards/:id/bulk-move', admin, requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ fromStageId: z.string().min(1), toStageId: z.string().min(1), notify: z.boolean() }).parse(req.body || {});
    const result = await boards.bulkMove(org(req), req.params.id, body, await actorOf(req));
    await log(req, 'crm.cards_bulk_moved', 'CrmBoard', req.params.id, { ...body, ...result });
    require('../lib/realtime').emitToOrg(org(req), 'crm:card', { boardId: req.params.id, cardId: null });
    res.json(result);
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- Limpiar (archivar) y restaurar
const scopeSchema = z.object({ scope: z.enum(['board', 'stage', 'before']), stageId: z.string().optional(), before: z.string().max(10).optional() });

router.get('/boards/:id/archive-count', admin, async (req, res, next) => {
  try {
    const options = scopeSchema.parse({ scope: req.query.scope, stageId: req.query.stageId || undefined, before: req.query.before || undefined });
    res.json({ count: await boards.archiveCount(org(req), req.params.id, options) });
  } catch (err) { next(err); }
});

router.post('/boards/:id/archive', admin, requireCsrf, async (req, res, next) => {
  try {
    const options = scopeSchema.extend({ confirm: z.literal(true) }).parse(req.body || {});
    const result = await boards.archive(org(req), req.params.id, options, req.auth.userId);
    await log(req, 'crm.board_cleaned', 'CrmBoard', result.board.id, { board: result.board.name, scope: result.scope, stage: result.stage, before: options.before || null, archived: result.count, cancelledNotifications: result.cancelled });
    require('../lib/realtime').emitToOrg(org(req), 'crm:card', { boardId: result.board.id, cardId: null });
    res.json({ archived: result.count, cancelledNotifications: result.cancelled });
  } catch (err) { next(err); }
});

router.get('/boards/:id/archived', admin, async (req, res, next) => {
  try { res.json(await boards.listArchived(org(req), req.params.id)); } catch (err) { next(err); }
});

router.post('/boards/:id/restore', admin, requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({ ids: z.array(z.string()).max(2000).optional(), all: z.boolean().optional() }).parse(req.body || {});
    const result = await boards.restore(org(req), req.params.id, body);
    await log(req, 'crm.cards_restored', 'CrmBoard', result.board.id, { board: result.board.name, restored: result.count, all: body.all === true });
    require('../lib/realtime').emitToOrg(org(req), 'crm:card', { boardId: result.board.id, cardId: null });
    res.json({ restored: result.count });
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------- Historial de avisos
router.get('/notifications', async (req, res, next) => {
  try {
    const { cardId, conversationId, boardId, status } = req.query;
    if (!cardId && !conversationId && !['OWNER', 'ADMIN'].includes(req.auth.role)) throw new HttpError(400, 'Indicá la tarjeta o la conversación.');
    res.json({ notifications: await notifications.list(org(req), { cardId: cardId ? String(cardId) : undefined, conversationId: conversationId ? String(conversationId) : undefined, boardId: boardId ? String(boardId) : undefined, status: status ? String(status) : undefined, take: req.query.take }) });
  } catch (err) { next(err); }
});

// Qué tarjetas del tablero tienen su último aviso pendiente o fallido (para marcarlas en la columna).
router.get('/boards/:id/notification-flags', async (req, res, next) => {
  try {
    const board = await boards.loadBoard(org(req), req.params.id);
    res.json({ flags: await notifications.flags(org(req), board.id) });
  } catch (err) { next(err); }
});

// Reintentar un aviso fallido: se reutiliza el mismo registro (no crea otro envío).
router.post('/notifications/:id/retry', requireCsrf, async (req, res, next) => {
  try {
    const notification = await notifications.retry(org(req), req.params.id);
    await log(req, 'crm.notification_retried', 'CrmStageNotification', notification.id, { status: notification.status });
    res.json({ notification });
  } catch (err) { next(err); }
});

module.exports = router;
