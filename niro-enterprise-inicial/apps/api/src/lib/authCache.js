// Cachés muy cortas de lo que se consulta en CADA pedido autenticado (usuario de la sesión y estado del plan de su
// organización). Con muchas pestañas abiertas eran 3-4 consultas a la base antes de llegar a la ruta.
// Se vacían solas ante cualquier escritura en usuarios u organizaciones (ver lib/prisma.js) y al activar un pago.
const USER_TTL_MS = 3000;
const ORG_TTL_MS = 10000;
const MAX_ENTRIES = 5000;
const users = new Map();
const orgs = new Map();

function get(map, key, ttl) {
  const hit = map.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  return undefined;
}
function set(map, key, value) {
  if (map.size >= MAX_ENTRIES) map.clear();
  map.set(key, { at: Date.now(), value });
}

async function authUser(prisma, userId) {
  const cached = get(users, userId, USER_TTL_MS);
  if (cached !== undefined) return cached;
  const user = await prisma.user.findUnique({ where: { id: userId }, include: { organization: { select: { active: true } } } });
  set(users, userId, user);
  return user;
}

async function orgBilling(prisma, organizationId) {
  const cached = get(orgs, organizationId, ORG_TTL_MS);
  if (cached !== undefined) return cached;
  const org = await prisma.organization.findUnique({ where: { id: organizationId }, select: { id: true, createdAt: true, trialEndsAt: true, paidUntil: true, billingExempt: true } });
  set(orgs, organizationId, org);
  return org;
}

function clearAll() { users.clear(); orgs.clear(); }

module.exports = { authUser, orgBilling, clearAll };
