const { z } = require('zod');

const speedProfiles = ['CONSERVATIVE', 'BALANCED', 'PERFORMANCE', 'HIGH_PERFORMANCE'];

const createCampaignSchema = z.object({
  name: z.string().min(1).max(150),
  message: z.string().min(1).max(4000),
  tagFilter: z.array(z.string().trim().min(1).max(60)).max(40).default([]),
  contactIds: z.array(z.string().min(1).max(80)).max(10000).default([]),
  // Lista pegada (número + nombre opcional): el servidor vuelve a normalizar cada número y crea los contactos que falten.
  manualRecipients: z.array(z.object({
    phone: z.string().trim().min(6).max(40),
    name: z.string().trim().max(120).nullable().optional()
  })).max(10000).default([]),
  groupJids: z.array(z.string().regex(/^[\w.-]+@g\.us$/)).max(500).default([]),
  sendLine: z.string().trim().max(500).nullable().optional(),
  campaignType: z.enum(['DIRECT', 'SCHEDULED']).optional(),
  speedProfile: z.enum(speedProfiles).default('BALANCED'),
  messagesPerHour: z.number().int().min(1).max(100).optional(),
  ratePerMinute: z.number().int().min(1).max(120).optional(),
  scheduledAt: z.string().datetime().optional()
}).superRefine((data, ctx) => {
  if (data.tagFilter.length === 0 && data.contactIds.length === 0 && data.groupJids.length === 0 && data.manualRecipients.length === 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['audience'], message: 'Seleccioná al menos una etiqueta, un contacto, un grupo o pegá una lista de números' });
  }
  if ((data.campaignType === 'SCHEDULED' || data.scheduledAt) && !data.scheduledAt) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['scheduledAt'], message: 'Una campaña programada necesita fecha y hora' });
  }
});

module.exports = { createCampaignSchema, speedProfiles };
