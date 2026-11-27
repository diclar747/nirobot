const express = require('express');
const { requirePermission } = require('../lib/permissions');
const { prisma } = require('../lib/prisma');
const { requireAuth, requireCsrf, requireOrgContext } = require('../middleware/auth');
const { HttpError } = require('../lib/errors');
const { createEventSchema, updateEventSchema } = require('../validation/agenda.validation');

const router = express.Router();

router.use(requireAuth, requireOrgContext);
router.use(requirePermission('agenda'));

// Filas de recordatorio (ver agendaReminders.buildEventReminders). targetPhone = número del chat contigo mismo
// de la línea personal (o la por defecto); si WhatsApp está caído queda null y se resuelve al mandar.
async function buildReminders(organizationId, startAt, allDay, offsets) {
  const targetPhone = await require('../lib/whatsapp').getReminderPhone(organizationId).catch(() => null);
  return require('../lib/agendaReminders').buildEventReminders(organizationId, startAt, allDay, offsets, targetPhone);
}

// Lista por rango [from, to) (ISO). Sin rango: próximos y recientes (30 días hacia atrás / 90 adelante).
router.get('/', async (req, res, next) => {
  try {
    const now = new Date();
    const from = req.query.from ? new Date(String(req.query.from)) : new Date(now.getTime() - 30 * 86400000);
    const to = req.query.to ? new Date(String(req.query.to)) : new Date(now.getTime() + 90 * 86400000);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new HttpError(400, 'Rango de fechas inválido');
    const events = await prisma.calendarEvent.findMany({
      where: { organizationId: req.auth.organizationId, startAt: { gte: from, lt: to } },
      include: { reminders: { orderBy: { fireAt: 'asc' } } },
      orderBy: { startAt: 'asc' }
    });
    res.json({ events });
  } catch (err) { next(err); }
});

router.post('/', requireCsrf, async (req, res, next) => {
  try {
    const data = createEventSchema.parse(req.body);
    const startAt = new Date(data.startAt);
    const event = await prisma.calendarEvent.create({
      data: {
        organizationId: req.auth.organizationId,
        createdByUserId: req.auth.userId,
        title: data.title,
        description: data.description || null,
        category: data.category,
        startAt,
        endAt: data.endAt ? new Date(data.endAt) : null,
        allDay: !!data.allDay,
        location: data.location || null,
        source: 'WEB',
        reminders: { create: await buildReminders(req.auth.organizationId, startAt, !!data.allDay, data.reminders || []) }
      },
      include: { reminders: { orderBy: { fireAt: 'asc' } } }
    });
    res.status(201).json({ event });
  } catch (err) { next(err); }
});

router.patch('/:id', requireCsrf, async (req, res, next) => {
  try {
    const data = updateEventSchema.parse(req.body);
    const existing = await prisma.calendarEvent.findFirst({ where: { id: req.params.id, organizationId: req.auth.organizationId } });
    if (!existing) throw new HttpError(404, 'Actividad no encontrada');

    const patch = {};
    for (const key of ['title', 'category', 'allDay', 'status']) if (data[key] !== undefined) patch[key] = data[key];
    for (const key of ['description', 'location']) if (data[key] !== undefined) patch[key] = data[key] || null;
    if (data.startAt !== undefined) patch.startAt = new Date(data.startAt);
    if (data.endAt !== undefined) patch.endAt = data.endAt ? new Date(data.endAt) : null;

    // Si cambió la hora o los avisos, se regeneran los recordatorios pendientes.
    const startAt = patch.startAt || existing.startAt;
    const allDay = patch.allDay !== undefined ? patch.allDay : existing.allDay;
    // También al reactivar una actividad cancelada/hecha: sus avisos se habían cerrado.
    const reopened = data.status === 'SCHEDULED' && existing.status !== 'SCHEDULED';
    const regen = data.reminders !== undefined || data.startAt !== undefined || data.allDay !== undefined || reopened;
    // Los avisos se leen ANTES de borrar los pendientes: antes se leían después y, al cambiar solo la hora,
    // la actividad se quedaba sin avisos (solo sobrevivían los ya mandados).
    let rows = [];
    if (regen) {
      const offsets = data.reminders !== undefined
        ? data.reminders
        : [...new Set((await prisma.eventReminder.findMany({ where: { eventId: existing.id } })).map((r) => r.offsetMinutes))];
      rows = (await buildReminders(req.auth.organizationId, startAt, allDay, offsets)).map((r) => ({ ...r, eventId: existing.id }));
    }

    const event = await prisma.$transaction(async (tx) => {
      await tx.calendarEvent.update({ where: { id: existing.id }, data: patch });
      if (regen) {
        await tx.eventReminder.deleteMany({ where: { eventId: existing.id, status: { in: ['PENDING', 'FAILED'] } } });
        if (rows.length) await tx.eventReminder.createMany({ data: rows });
      }
      return tx.calendarEvent.findUnique({ where: { id: existing.id }, include: { reminders: { orderBy: { fireAt: 'asc' } } } });
    });
    res.json({ event });
  } catch (err) { next(err); }
});

router.delete('/:id', requireCsrf, async (req, res, next) => {
  try {
    const existing = await prisma.calendarEvent.findFirst({ where: { id: req.params.id, organizationId: req.auth.organizationId } });
    if (!existing) throw new HttpError(404, 'Actividad no encontrada');
    await prisma.calendarEvent.delete({ where: { id: existing.id } });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

module.exports = router;
