const { z } = require('zod');

const EVENT_CATEGORY = ['MEETING', 'MEDICATION', 'TASK', 'OTHER'];
const EVENT_STATUS = ['SCHEDULED', 'DONE', 'CANCELLED'];

// Minutos antes del evento para avisar (0 = a la hora). Hasta 10 avisos por evento.
const reminderOffsets = z.array(z.number().int().min(0).max(525600)).max(10);

const createEventSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().max(2000).optional(),
  category: z.enum(EVENT_CATEGORY).default('OTHER'),
  startAt: z.string().datetime({ offset: true }),
  endAt: z.string().datetime({ offset: true }).optional(),
  allDay: z.boolean().optional().default(false),
  location: z.string().max(200).optional(),
  reminders: reminderOffsets.optional()
});

const updateEventSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
  category: z.enum(EVENT_CATEGORY).optional(),
  startAt: z.string().datetime({ offset: true }).optional(),
  endAt: z.string().datetime({ offset: true }).nullable().optional(),
  allDay: z.boolean().optional(),
  location: z.string().max(200).nullable().optional(),
  status: z.enum(EVENT_STATUS).optional(),
  reminders: reminderOffsets.optional()
}).refine((d) => Object.keys(d).length > 0, { message: 'No hay cambios para aplicar' });

module.exports = { createEventSchema, updateEventSchema, EVENT_CATEGORY, EVENT_STATUS };
