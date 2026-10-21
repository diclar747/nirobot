// Datos de la página pública (niro.com.py): planes reales de la base, reglas del programa de socios y el
// formulario "Solicitar una demostración". Sin sesión: todo lo que sale de acá es información pública.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const billing = require('../lib/billing');

const router = express.Router();

const MODULES = ['whatsapp', 'social', 'combined'];
const publicPlan = (p) => ({ id: p.id, name: p.name, description: p.description, priceGs: p.priceGs, maxAgents: p.maxAgents, maxLines: p.maxLines, modules: MODULES.includes(p.modules) ? p.modules : 'whatsapp', features: p.features, popular: p.popular });

router.get('/plans', async (_req, res, next) => {
  try {
    const plans = await prisma.plan.findMany({ where: { active: true }, orderBy: [{ sortOrder: 'asc' }, { priceGs: 'asc' }] });
    const policy = await require('../lib/affiliates').policy().catch(() => null);
    res.set('Cache-Control', 'public, max-age=120');
    res.json({ plans: plans.map(publicPlan), trialHours: billing.TRIAL_HOURS, planDays: billing.PLAN_DAYS, partner: policy ? { rate: policy.rate, holdDays: policy.holdDays, minPayoutGs: policy.minPayoutGs, renewals: policy.renewals } : null });
  } catch (err) { next(err); }
});

// Un navegador puede mandar pocas solicitudes por hora: frena bots sin molestar a una persona real.
const demoLimiter = rateLimit({ windowMs: 60 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false, message: { error: 'Recibimos varias solicitudes desde tu conexión. Probá de nuevo en un rato o escribinos por WhatsApp.' } });

const demoSchema = z.object({
  name: z.string().trim().min(2, 'Escribí tu nombre').max(80),
  company: z.string().trim().max(120).optional().or(z.literal('')),
  phone: z.string().trim().max(30).refine((v) => /^\d{7,15}$/.test(v.replace(/[^\d]/g, '')), 'Escribí un número de WhatsApp válido'),
  email: z.string().trim().email('El correo no es válido').max(160).optional().or(z.literal('')),
  interest: z.enum(['whatsapp', 'social', 'combined']).default('combined'),
  message: z.string().trim().max(1000).optional().or(z.literal('')),
  // Campo trampa: invisible para personas; si viene lleno es un bot.
  website: z.string().max(200).optional()
});

router.post('/demo', demoLimiter, async (req, res, next) => {
  try {
    const data = demoSchema.parse(req.body || {});
    if (data.website) return res.status(201).json({ ok: true });
    // Número local paraguayo (0981 123 456) → internacional (595981123456), para abrir el chat de WhatsApp.
    let digits = data.phone.replace(/\D/g, '');
    if (/^0\d{9}$/.test(digits)) digits = `595${digits.slice(1)}`;
    const phone = `+${digits}`;
    // El mismo teléfono dos veces en el día = el mismo pedido (doble clic, recarga): no se duplica.
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const existing = await prisma.demoRequest.findFirst({ where: { phone, createdAt: { gte: since } } });
    if (existing) return res.status(201).json({ ok: true, id: existing.id, duplicate: true });
    const demo = await prisma.demoRequest.create({
      data: { name: data.name, company: data.company || null, phone, email: data.email || null, interest: data.interest, message: data.message || null, ip: String(req.ip || '').slice(0, 64) || null }
    });
    // Aviso al superadmin en tiempo real (si tiene el panel abierto).
    try {
      const admins = await prisma.user.findMany({ where: { role: 'SUPERADMIN', active: true }, select: { id: true } });
      for (const admin of admins) require('../lib/realtime').emitToUser(admin.id, 'demo:new', { id: demo.id, name: demo.name });
    } catch { /* sin socket no pasa nada */ }
    res.status(201).json({ ok: true, id: demo.id });
  } catch (err) { next(err); }
});

module.exports = router;
