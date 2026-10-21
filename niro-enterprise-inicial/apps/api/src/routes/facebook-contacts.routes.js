// Puente interno panel de Facebook/Instagram → contactos de Niro. Cuando la IA del panel detecta un prospecto en un
// comentario o en Messenger (y la persona dejó su teléfono), el panel lo manda acá con sus etiquetas: queda como
// contacto de la empresa en Niro, etiquetado, para hacerle seguimiento por WhatsApp.
const express = require('express');
const { z } = require('zod');
const { prisma } = require('../lib/prisma');
const { HttpError } = require('../lib/errors');
const { audit } = require('../lib/audit');
const { internalAuth } = require('./facebook-whatsapp.routes');

const router = express.Router();
router.use(internalAuth);

const schema = z.object({
  phone: z.string().min(6).max(40),
  name: z.string().max(200).optional(),
  email: z.string().max(200).optional(),
  tags: z.array(z.string().min(1).max(40)).max(12).optional()
});

// Teléfono con código de país, solo dígitos (como los guarda WhatsApp). Un número local ("0981 123 456") se completa
// con el código del país de la empresa (por defecto Paraguay, 595).
function internationalPhone(raw) {
  let digits = String(raw || '').replace(/[^0-9]/g, '');
  const country = String(process.env.DEFAULT_COUNTRY_CODE || '595').replace(/[^0-9]/g, '') || '595';
  if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = country + digits.slice(1);
  else if (digits.length <= 9) digits = country + digits;
  if (!/^\d{8,15}$/.test(digits)) throw new HttpError(400, 'El teléfono no es válido');
  return digits;
}

router.post('/', async (req, res, next) => {
  try {
    const data = schema.parse(req.body || {});
    const phone = internationalPhone(data.phone);
    const tags = [...new Set((data.tags || []).map((tag) => tag.trim()).filter(Boolean))];
    const existing = await prisma.contact.findFirst({ where: { organizationId: req.organizationId, phone } });
    // Un contacto que ya existe conserva su nombre y sus etiquetas: solo se suman las nuevas.
    const contact = existing
      ? await prisma.contact.update({ where: { id: existing.id }, data: { name: existing.name || data.name || null, email: existing.email || data.email || null, tags: [...new Set([...(existing.tags || []), ...tags])] } })
      : await prisma.contact.create({ data: { organizationId: req.organizationId, phone, name: data.name || null, email: data.email || null, tags } });
    await audit(prisma, { organizationId: req.organizationId, actorUserId: null, action: existing ? 'contact.tagged_from_facebook' : 'contact.created_from_facebook', entityType: 'Contact', entityId: contact.id, metadata: { tags } });
    res.status(existing ? 200 : 201).json({ contact: { id: contact.id, name: contact.name, phone: contact.phone, tags: contact.tags }, created: !existing });
  } catch (err) { next(err); }
});

module.exports = router;
