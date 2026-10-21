// Servicios habilitados por cliente (los define el superadmin en "Clientes y cobros"):
// WhatsApp, Facebook/Instagram o ambos. Todos los clientes entran con el QR de WhatsApp; la sesión de
// WhatsApp de un cliente solo-Facebook sirve para identificarlo, no para atender chats.
const { prisma } = require('./prisma');

const TTL_MS = 30 * 1000; // se consulta en cada mensaje entrante: caché corta
const cache = new Map();

function fromOrg(org) {
  return { whatsapp: org ? org.whatsappEnabled !== false : true, facebook: Boolean(org && org.facebookEnabled), affiliate: Boolean(org && org.affiliateEnabled) };
}

async function servicesFor(organizationId) {
  if (!organizationId) return { whatsapp: true, facebook: false, affiliate: false };
  const hit = cache.get(organizationId);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.services;
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { whatsappEnabled: true, facebookEnabled: true, affiliateEnabled: true } });
  const services = fromOrg(org);
  cache.set(organizationId, { at: Date.now(), services });
  return services;
}

function clearServicesCache(organizationId) {
  if (organizationId) cache.delete(organizationId);
  else cache.clear();
}

// Rutas de /api/org que un cliente SIN WhatsApp puede usar igual: su cuenta, su equipo, su plan, avisos,
// Facebook y el estado de la sesión de WhatsApp (la usa para ingresar y para el cierre automático).
const OPEN_WITHOUT_WHATSAPP = ['/facebook', '/affiliate', '/media-library', '/billing', '/push', '/users', '/permissions', '/departments', '/notices', '/presence', '/whatsapp/status', '/whatsapp/logout', '/settings', '/profile'];

function whatsappOnlyPath(path) {
  if (path === '/' || path === '') return false; // datos de la organización
  return !OPEN_WITHOUT_WHATSAPP.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

// Middleware para /api/org: si el cliente no tiene WhatsApp habilitado, las funciones de WhatsApp
// responden 403 con code SERVICE_DISABLED.
function whatsappServiceGate(req, res, next) {
  if (!req.auth || !req.auth.organizationId || !whatsappOnlyPath(req.path)) return next();
  servicesFor(req.auth.organizationId)
    .then((services) => {
      if (services.whatsapp) return next();
      res.status(403).json({ error: 'Tu cuenta no tiene habilitado el servicio de WhatsApp. Consultá con Niro para sumarlo.', code: 'SERVICE_DISABLED' });
    })
    .catch(next);
}

module.exports = { servicesFor, clearServicesCache, fromOrg, whatsappServiceGate, whatsappOnlyPath, OPEN_WITHOUT_WHATSAPP };
