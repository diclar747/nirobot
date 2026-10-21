const express = require('express');
const { requirePermission } = require('../lib/permissions');
const { prisma } = require('../lib/prisma');
const { audit } = require('../lib/audit');
const { z } = require('zod');
const { requireAuth, requireRole, requireCsrf, requireOrgContext } = require('../middleware/auth');
const { contactSchema } = require('../validation/conversations.validation');
const { HttpError } = require('../lib/errors');
const { resolvePath } = require('../lib/storage');
const { contactAvatarUrlFor } = require('../lib/avatars');
const { csvCell } = require('../lib/csv');
const crmBoards = require('../lib/crmBoards');
const crmSegments = require('../lib/crmSegments');
const contactImport = require('../lib/contactImport');
const multer = require('multer');

// Archivo de una importación (.csv, .txt o .xlsx): se lee en memoria y no se guarda.
const importUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: contactImport.MAX_FILE_BYTES, files: 1 } });

const router = express.Router();

const CONSENT_STATUSES = ['UNKNOWN', 'GRANTED', 'DENIED', 'REVOKED'];
const CONSENT_ROLES = ['OWNER', 'ADMIN', 'SUPERVISOR'];
const optionalDate = z.union([z.string().datetime({ offset: true }), z.string().min(8).max(40), z.null()]).optional();
const updateContactSchema = z.object({
  name: z.string().max(120).nullable().optional(),
  phone: z.string().min(3).max(40).nullable().optional(),
  email: z.string().email().max(200).nullable().optional().or(z.literal('')),
  tags: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
  avatarUrl: z.string().url().max(500).nullable().optional(),
  callConsentStatus: z.enum(CONSENT_STATUSES).optional(),
  callConsentAt: optionalDate,
  callConsentSource: z.string().max(200).nullable().optional(),
  callOptedOutAt: optionalDate,
  callOptOutSource: z.string().max(200).nullable().optional()
}).strict();

router.use(requireAuth, requireOrgContext);

router.get('/avatar/:orgId/:file', (req, res, next) => {
  if (req.params.orgId !== req.auth.organizationId) return next(new HttpError(404, 'Imagen no encontrada'));
  let filePath;
  try {
    filePath = resolvePath(`${req.params.orgId}/${req.params.file}`);
  } catch {
    return next(new HttpError(404, 'Imagen no encontrada'));
  }
  res.sendFile(filePath, (err) => { if (err && !res.headersSent) next(new HttpError(404, 'Imagen no encontrada')); });
});

router.get('/', async (req, res, next) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const requestedLimit = Number(req.query.limit);
    const limit = Number.isFinite(requestedLimit) ? Math.min(500, Math.max(1, Math.trunc(requestedLimit))) : 100;
    // Filtro por línea de WhatsApp (multicanal): vacío/'all' = todas; 'default' = la línea por defecto
    // (conversaciones con lineId null, incluido todo el historial previo al multicanal); otro valor = ese lineId.
    // El contacto se incluye si tiene al menos una conversación de WhatsApp en esa línea.
    const line = typeof req.query.line === 'string' ? req.query.line : '';
    const lineFilter = !line || line === 'all'
      ? {}
      : { conversations: { some: { channel: 'whatsapp', ...(line === 'default' ? { lineId: null } : { lineId: String(line) }) } } };
    const where = {
      organizationId: req.auth.organizationId,
      ...lineFilter,
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { phone: { contains: q, mode: 'insensitive' } },
              { email: { contains: q, mode: 'insensitive' } }
            ]
          }
        : {})
    };
    const contacts = await prisma.contact.findMany({ where, orderBy: { createdAt: 'desc' }, take: limit });
    res.json({ contacts });
  } catch (err) {
    next(err);
  }
});

router.post('/', requireCsrf, async (req, res, next) => {
  try {
    const data = contactSchema.parse(req.body);
    const contact = await prisma.contact.create({ data: { ...data, organizationId: req.auth.organizationId } });
    await audit(prisma, {
      organizationId: req.auth.organizationId,
      actorUserId: req.auth.userId,
      action: 'contact.created',
      entityType: 'Contact',
      entityId: contact.id
    });
    res.status(201).json({ contact });
  } catch (err) {
    next(err);
  }
});


// La etapa del CRM de un contacto se calcula en lib/crmSegments (igual que el tablero), nunca leyendo la etiqueta
// cruda: una conversación sin etiqueta de etapa también está en una columna, la que le toca por su estado.
// El filtro acepta un segmento ("crm:embudo:clientes", "crm:etapa:<id>") o el nombre/clave de una etapa del embudo.
function segmentOfParam(value) {
  if (crmSegments.isSegment(value)) return value;
  const key = crmSegments.funnelKeyOf(value);
  return key ? crmSegments.funnelSegment(key) : null;
}

async function contactWhere(req) {
  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  const tag = typeof req.query.tag === 'string' ? req.query.tag.trim() : '';
  const stage = typeof req.query.stage === 'string' ? req.query.stage.trim() : '';
  const and = [];
  if (q) {
    // Los teléfonos se guardan con código de país: buscar «0985 768…» tiene que encontrar «595985768…».
    const local = q.replace(/\D/g, '').replace(/^0+/, '');
    and.push({ OR: [{ name: { contains: q, mode: 'insensitive' } }, { phone: { contains: q } }, ...(local.length >= 5 && local !== q ? [{ phone: { contains: local } }] : []), { email: { contains: q, mode: 'insensitive' } }] });
  }
  if (tag) and.push({ tags: { has: tag } });
  if (stage) {
    const segment = segmentOfParam(stage);
    // Otra etiqueta de conversación (Bot, Derivado…) se sigue buscando como texto.
    and.push(segment ? { id: { in: await crmSegments.contactIdsIn(req.auth.organizationId, [segment]) } } : { conversations: { some: { tags: { has: stage } } } });
  }
  if (req.query.named === '1') and.push({ name: { not: null } }, { NOT: { name: '' } });
  // Filtro por línea de WhatsApp (multicanal): vacío/'all' = todas; 'default' = la línea por defecto
  // (conversaciones con lineId null, incluido el historial previo al multicanal); otro valor = ese lineId.
  // El contacto entra si tiene al menos una conversación de WhatsApp en esa línea.
  const line = typeof req.query.line === 'string' ? req.query.line : '';
  if (line && line !== 'all') {
    and.push({ conversations: { some: { channel: 'whatsapp', ...(line === 'default' ? { lineId: null } : { lineId: String(line) }) } } });
  }
  return { organizationId: req.auth.organizationId, ...(and.length ? { AND: and } : {}) };
}

// Directorio paginado para el dashboard de contactos.
router.get('/directory', requirePermission('contacts'), async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 24));
    const where = await contactWhere(req);
    const [total, rows, allTags, withName, withPhone] = await Promise.all([
      prisma.contact.count({ where }),
      prisma.contact.findMany({
        where, skip: (page - 1) * limit, take: limit,
        orderBy: [{ name: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }],
        include: { conversations: { select: { id: true, tags: true, status: true, updatedAt: true }, orderBy: { updatedAt: 'desc' }, take: 1 } }
      }),
      prisma.contact.findMany({ where: { organizationId: req.auth.organizationId }, select: { tags: true } }),
      prisma.contact.count({ where: { organizationId: req.auth.organizationId, name: { not: null }, NOT: { name: '' } } }),
      prisma.contact.count({ where: { organizationId: req.auth.organizationId, phone: { not: null } } })
    ]);
    const tags = Array.from(new Set(allTags.flatMap((c) => c.tags))).sort((a, b) => a.localeCompare(b));
    const totalAll = await prisma.contact.count({ where: { organizationId: req.auth.organizationId } });
    const crm = await crmSegments.overview(req.auth.organizationId, { contactIds: rows.map((c) => c.id) });
    const segmentById = new Map(crm.segments.map((segment) => [segment.id, segment]));
    res.json({
      contacts: rows.map((c) => {
        const item = crm.byContact.get(c.id);
        const funnel = item && item.funnelKey ? segmentById.get(crmSegments.funnelSegment(item.funnelKey)) : null;
        const placed = item ? [...item.segments].map((id) => segmentById.get(id)).filter((segment) => segment && segment.kind === 'custom') : [];
        return {
          id: c.id, name: c.name, phone: c.phone, email: c.email, avatarUrl: contactAvatarUrlFor(c.avatarUrl), tags: c.tags, createdAt: c.createdAt,
          conversationId: c.conversations[0]?.id || null,
          // Etapa del embudo (con el nombre y color actuales) y tarjetas en tableros propios.
          crmStage: funnel ? { key: funnel.systemKey, name: funnel.stageName, color: funnel.color } : null,
          crmBoards: placed.map((segment) => ({ boardId: segment.boardId, boardName: segment.boardName, stageId: segment.stageId, stageName: segment.stageName, color: segment.color }))
        };
      }),
      total, page, limit, pages: Math.max(1, Math.ceil(total / limit)), tags, segments: crm.segments, stats: { total: totalAll, withName, withPhone }
    });
  } catch (err) { next(err); }
});

// Descarga de TODOS los contactos (CSV compatible con Excel).
router.get('/export.csv', requirePermission('contactsExport'), async (req, res, next) => {
  try {
    const rows = await prisma.contact.findMany({
      where: { organizationId: req.auth.organizationId },
      orderBy: [{ name: { sort: 'asc', nulls: 'last' } }, { createdAt: 'desc' }],
    });
    const crm = await crmSegments.overview(req.auth.organizationId);
    const segmentById = new Map(crm.segments.map((segment) => [segment.id, segment]));
    // "Tableros" va al final para no mover las columnas de quien ya usa este archivo.
    const lines = ['Nombre,Teléfono,Email,Etiquetas,Etapa CRM,Creado,Tableros'];
    for (const c of rows) {
      const item = crm.byContact.get(c.id);
      const funnel = item && item.funnelKey ? segmentById.get(crmSegments.funnelSegment(item.funnelKey)) : null;
      const placed = item ? [...item.segments].map((id) => segmentById.get(id)).filter((segment) => segment && segment.kind === 'custom').map((segment) => `${segment.boardName}: ${segment.stageName}`) : [];
      lines.push([c.name, c.phone ? `+${c.phone.replace(/^\+/, '')}` : '', c.email, c.tags.join(' | '), funnel ? funnel.stageName : '', c.createdAt.toISOString(), placed.join(' | ')].map(csvCell).join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="contactos-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(`﻿${lines.join('\r\n')}`);
  } catch (err) { next(err); }
});

// Importar contactos: primero la vista previa (qué números se entendieron, cuáles ya existen, cuáles están mal) y
// después la carga. La lista llega pegada como texto o como archivo; importar nunca envía mensajes ni avisos.
router.post('/import/preview', requirePermission('contacts'), requireCsrf, importUpload.single('file'), async (req, res, next) => {
  try {
    const text = req.file ? contactImport.textFromFile(req.file.buffer, req.file.originalname) : String((req.body && req.body.text) || '');
    if (!text.trim()) throw new HttpError(400, 'Pegá la lista de números o elegí un archivo.');
    res.json(await contactImport.preview(req.auth.organizationId, text));
  } catch (err) { next(err); }
});

router.post('/import', requirePermission('contacts'), requireCsrf, async (req, res, next) => {
  try {
    const body = z.object({
      recipients: z.array(z.object({ phone: z.string().min(6).max(40), name: z.string().max(160).nullable().optional() })).min(1).max(contactImport.MAX_ROWS),
      tags: z.array(z.string().max(60)).max(10).default([]),
      segment: z.string().max(80).nullable().optional(),
      moveExisting: z.boolean().default(false)
    }).parse(req.body || {});
    if (body.segment && req.auth.permissions && req.auth.permissions.crm === false) {
      throw new HttpError(403, 'Tu administrador no habilitó el CRM para tu usuario: importá sin elegir una etapa.');
    }
    const result = await contactImport.run(req.auth.organizationId, body, { id: req.auth.userId });
    await audit(prisma, {
      organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: 'contact.imported', entityType: 'Contact', entityId: null,
      metadata: { total: result.total, created: result.created, existing: result.existing, tags: result.tags, stage: result.stage ? result.stage.label : null, moveExisting: body.moveExisting }
    });
    res.json(result);
  } catch (err) { next(err); }
});

// Enviar un contacto a una etapa del embudo de ventas (crea la conversación si todavía no existe). Acepta el nombre
// de la etiqueta ("Clientes") o la clave ("clientes"). Con moveId es un movimiento hecho a mano: si esa etapa tiene
// su aviso activado, el contacto lo recibe, igual que al arrastrar la tarjeta en el tablero.
router.post('/:id/crm', requirePermission('crm'), requireCsrf, async (req, res, next) => {
  try {
    const target = crmBoards.FUNNEL_STAGES.find((item) => item.key === crmSegments.funnelKeyOf(req.body?.stage));
    if (!target) throw new HttpError(400, 'Etapa de CRM inválida');
    const stage = target.tag;
    const moveId = typeof req.body?.moveId === 'string' && req.body.moveId.length >= 4 ? req.body.moveId.slice(0, 80) : null;
    const contact = await prisma.contact.findFirst({ where: { id: req.params.id, organizationId: req.auth.organizationId } });
    if (!contact) throw new HttpError(404, 'Contacto no encontrado');
    const before = await prisma.conversation.findFirst({ where: { contactId: contact.id, organizationId: req.auth.organizationId }, orderBy: { updatedAt: 'desc' } });
    let conversation;
    if (!before) {
      conversation = await prisma.conversation.create({ data: { organizationId: req.auth.organizationId, contactId: contact.id, channel: 'whatsapp', status: target.status || 'OPEN', tags: [stage] } });
    } else {
      const tags = [...before.tags.filter((t) => !crmSegments.isStageTag(t)), stage];
      // Si estaba archivada con «Limpiar tablero», enviarla a una etapa la vuelve a mostrar en el tablero.
      conversation = await prisma.conversation.update({ where: { id: before.id }, data: { tags, crmArchivedAt: null, ...(target.status ? { status: target.status } : {}) } });
    }
    await audit(prisma, { organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: 'contact.sent_to_crm', entityType: 'Contact', entityId: contact.id, metadata: { stage } });
    let notification = null;
    if (moveId) {
      const user = await prisma.user.findUnique({ where: { id: req.auth.userId }, select: { id: true, name: true } });
      notification = await crmBoards.notifyFunnelMove({ organizationId: req.auth.organizationId, before, after: { ...conversation, contact }, actor: user || { id: req.auth.userId, name: null }, moveId })
        .catch((err) => { console.error('[crm] aviso de etapa', err.message); return null; });
    }
    try {
      const full = await prisma.conversation.findUnique({ where: { id: conversation.id }, include: require('../lib/conversations').CONVERSATION_INCLUDE });
      const { sanitizeConversation } = require('../lib/conversations');
      require('../lib/realtime').emitToOrg(req.auth.organizationId, 'conversation:updated', { conversation: sanitizeConversation(full) });
    } catch { /* el tablero se actualiza al recargar */ }
    res.json({ conversationId: conversation.id, crmStage: stage, ...(notification ? { crmNotification: notification } : {}) });
  } catch (err) { next(err); }
});

router.delete('/:id', requirePermission('contactsDelete'), requireCsrf, async (req, res, next) => {
  try {
    const existing = await prisma.contact.findFirst({ where: { id: req.params.id, organizationId: req.auth.organizationId } });
    if (!existing) throw new HttpError(404, 'Contacto no encontrado');
    await prisma.contact.delete({ where: { id: existing.id } });
    await audit(prisma, { organizationId: req.auth.organizationId, actorUserId: req.auth.userId, action: 'contact.deleted', entityType: 'Contact', entityId: existing.id, metadata: { name: existing.name, phone: existing.phone } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

router.get('/:id', async (req, res, next) => {
  try {
    const contact = await prisma.contact.findFirst({
      where: { id: req.params.id, organizationId: req.auth.organizationId },
      include: {
        conversations: { orderBy: { updatedAt: 'desc' }, take: 5 },
        orders: { orderBy: { createdAt: 'desc' }, take: 5 }
      }
    });
    if (!contact) throw new HttpError(404, 'Contacto no encontrado');
    res.json({ contact });
  } catch (err) {
    next(err);
  }
});

router.patch('/:id', requireCsrf, async (req, res, next) => {
  try {
    const existing = await prisma.contact.findFirst({
      where: { id: req.params.id, organizationId: req.auth.organizationId }
    });
    if (!existing) throw new HttpError(404, 'Contacto no encontrado');

    const { name, phone, email, tags, avatarUrl, callConsentStatus, callConsentAt, callConsentSource, callOptedOutAt, callOptOutSource } = updateContactSchema.parse(req.body);
    // Call consent is a legal record: agents may not grant it or clear an opt-out.
    const touchesConsent = [callConsentStatus, callConsentAt, callConsentSource, callOptedOutAt, callOptOutSource].some((value) => typeof value !== 'undefined');
    if (touchesConsent && !CONSENT_ROLES.includes(req.auth.role)) {
      throw new HttpError(403, 'Solo un supervisor o administrador puede modificar el consentimiento de llamadas');
    }
    const data = {};
    if (typeof name !== 'undefined') data.name = name;
    if (typeof phone !== 'undefined') data.phone = phone;
    if (typeof email !== 'undefined') data.email = email || null;
    if (Array.isArray(tags)) data.tags = tags;
    if (typeof avatarUrl !== 'undefined') data.avatarUrl = avatarUrl;
    if (typeof callConsentStatus !== 'undefined') data.callConsentStatus = callConsentStatus;
    if (typeof callConsentAt !== 'undefined') data.callConsentAt = callConsentAt ? new Date(callConsentAt) : null;
    if (typeof callConsentSource !== 'undefined') data.callConsentSource = callConsentSource;
    if (typeof callOptedOutAt !== 'undefined') data.callOptedOutAt = callOptedOutAt ? new Date(callOptedOutAt) : null;
    if (typeof callOptOutSource !== 'undefined') data.callOptOutSource = callOptOutSource;

    const contact = await prisma.contact.update({
      where: { id: existing.id },
      data
    });

    await audit(prisma, {
      organizationId: req.auth.organizationId,
      actorUserId: req.auth.userId,
      action: 'contact.updated',
      entityType: 'Contact',
      entityId: contact.id,
      metadata: data
    });

    res.json({ contact });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
