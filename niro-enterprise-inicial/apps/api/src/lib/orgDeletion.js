// Eliminar un cliente COMPLETO (lo hace solo el superadmin, desde «Clientes y cobros»). No se puede deshacer.
// Se va todo lo que es de esa cuenta: sus datos en la base (usuarios, contactos, chats, campañas, tableros, pagos…),
// sus archivos, su WhatsApp vinculado (se quita el dispositivo del teléfono) y su panel de Facebook / Instagram.
// Lo único que se conserva es lo que le pertenece a OTRA cuenta: las comisiones que un socio ya ganó por haberlo
// traído, y un renglón en la auditoría que dice quién eliminó a quién.
const fsp = require('fs/promises');
const path = require('path');
const { prisma } = require('./prisma');
const { HttpError } = require('./errors');
const storage = require('./storage');

const SAFE_ID = /^[A-Za-z0-9_-]{8,64}$/;
// Carpetas de archivos de una organización dentro del almacenamiento: sus adjuntos y medios, la documentación de su
// solicitud de socio y los comprobantes de sus retiros.
const storageDirs = (organizationId) => [organizationId, `partner-docs/${organizationId}`, `partner-receipts/${organizationId}`];
const inProgress = new Set();

const digitsOf = (value) => String(value || '').replace(/\D/g, '');
const plain = (value) => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

async function dirStats(dir) {
  let count = 0;
  let bytes = 0;
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return { count, bytes }; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { const inner = await dirStats(full); count += inner.count; bytes += inner.bytes; continue; }
    try { bytes += (await fsp.stat(full)).size; count += 1; } catch { /* se borró mientras se contaba */ }
  }
  return { count, bytes };
}

// Lo que se va a borrar, para que el superadmin lo vea ANTES de confirmar.
async function summary(organizationId) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId },
    select: { id: true, name: true, active: true, facebookEnabled: true, affiliateEnabled: true, callAccounts: { select: { phoneNumber: true }, orderBy: { createdAt: 'asc' }, take: 1 } }
  });
  if (!org) throw new HttpError(404, 'Organización no encontrada');
  const where = { organizationId };
  const [users, contacts, conversations, messages, campaigns, crmCards, payments, paid, referrals, ownCommissions, keptCommissions] = await Promise.all([
    prisma.user.count({ where }),
    prisma.contact.count({ where }),
    prisma.conversation.count({ where }),
    prisma.message.count({ where: { conversation: where } }),
    prisma.campaign.count({ where }),
    prisma.crmCard.count({ where }),
    prisma.billingPayment.count({ where }),
    prisma.billingPayment.aggregate({ where: { ...where, status: 'paid' }, _sum: { amount: true }, _count: true }),
    prisma.organization.count({ where: { referredByOrgId: organizationId } }),
    prisma.affiliateCommission.count({ where: { affiliateOrgId: organizationId } }),
    prisma.affiliateCommission.count({ where: { referredOrgId: organizationId, affiliateOrgId: { not: organizationId } } })
  ]);
  let files = { count: 0, bytes: 0 };
  if (SAFE_ID.test(organizationId)) {
    for (const key of storageDirs(organizationId)) {
      const part = await dirStats(storage.resolvePath(key));
      files = { count: files.count + part.count, bytes: files.bytes + part.bytes };
    }
  }
  const auto = /^niro\s+(\d{8,})$/i.exec(org.name.trim());
  const phone = digitsOf(org.callAccounts[0] && org.callAccounts[0].phoneNumber) || (auto ? auto[1] : null);
  return {
    id: org.id, name: org.name, active: org.active, phone,
    // Hay una eliminación en curso (una cuenta muy grande puede tardar más que el pedido que la inició).
    deleting: inProgress.has(organizationId),
    // Lo que hay que escribir para confirmar: el número si la cuenta no tiene nombre de empresa, si no el nombre.
    confirmWith: auto && phone ? phone : org.name,
    whatsappLinked: require('./whatsapp').hasStoredSession(organizationId),
    facebook: Boolean(org.facebookEnabled),
    counts: {
      users, contacts, conversations, messages, campaigns, crmCards, files: files.count, fileBytes: files.bytes,
      payments, paidPayments: paid._count, paidTotal: paid._sum.amount || 0,
      // Clientes que trajo como socio (quedan sin socio) y comisiones propias (se borran con él).
      referrals, ownCommissions,
      // Comisiones que OTRO socio ganó por este cliente: se conservan.
      keptCommissions
    }
  };
}

function matchesConfirmation(info, confirm) {
  const typed = String(confirm || '');
  if (!typed.trim()) return false;
  if (plain(typed) === plain(info.name) || plain(typed) === plain(info.confirmWith)) return true;
  const digits = digitsOf(typed);
  return Boolean(info.phone) && digits.length >= 8 && digits === info.phone;
}

async function remove(organizationId, { actorUserId = null, confirm } = {}) {
  const info = await summary(organizationId);
  if (!matchesConfirmation(info, confirm)) throw new HttpError(400, 'Lo que escribiste no coincide con la cuenta. No se eliminó nada.');
  if (await prisma.user.count({ where: { organizationId, role: 'SUPERADMIN' } })) {
    throw new HttpError(409, 'Esta cuenta tiene al administrador de la plataforma: no se puede eliminar.');
  }
  if (inProgress.has(organizationId)) throw new HttpError(409, 'Esta cuenta ya se está eliminando. Esperá unos segundos.');
  inProgress.add(organizationId);
  const warnings = [];
  const restore = () => prisma.organization.update({ where: { id: organizationId }, data: { active: info.active } }).catch(() => {});
  try {
    // 1. Se apaga: nadie entra y sus pestañas abiertas se cortan. Todavía se puede volver atrás.
    await prisma.organization.update({ where: { id: organizationId }, data: { active: false } });
    require('./orgServices').clearServicesCache(organizationId);
    require('./realtime').disconnectOrg(organizationId);

    // 2. Su panel de Facebook / Instagram. Si no se puede borrar ahora, no se elimina nada: mejor reintentar
    //    que dejar una sesión de Facebook guardada de una cuenta que ya no existe.
    try {
      const panel = await require('./facebookPanel').purge(organizationId);
      if (panel.legacy) warnings.push('Esta cuenta usaba el panel de Facebook original, que no se borra automáticamente: quedó apagado y sin acceso, con sus datos guardados.');
    } catch (err) {
      console.error(`[orgDeletion] ${organizationId}: panel de Facebook sin borrar:`, err.message || err);
      await restore();
      throw new HttpError(424, 'No se pudo borrar su panel de Facebook / Instagram, así que no se eliminó nada. Probá de nuevo en un minuto.');
    }

    // 3. Su WhatsApp: se quita el dispositivo del teléfono y se descarta lo que estaba en cola.
    await require('./whatsapp').forgetOrganization(organizationId)
      .catch((err) => console.error(`[orgDeletion] ${organizationId}: WhatsApp sin desvincular:`, err.message || err));

    // 4. Sus datos en la base, todo junto o nada.
    try {
      await prisma.$transaction(async (tx) => {
        // Lo que ganó OTRO socio por traer a este cliente es plata de ese socio: se conserva, ya sin el cliente.
        await tx.affiliateCommission.updateMany({ where: { referredOrgId: organizationId, affiliateOrgId: { not: organizationId } }, data: { referredOrgId: null } });
        // El historial de llamadas no se borra en cascada (está protegido mientras la cuenta existe): va primero.
        await tx.callAttempt.deleteMany({ where: { account: { organizationId } } });
        await tx.callDirectRecord.deleteMany({ where: { organizationId } });
        await tx.callCampaign.deleteMany({ where: { organizationId } });
        await tx.crmCard.deleteMany({ where: { organizationId } });
        await tx.auditLog.deleteMany({ where: { organizationId } });
        await tx.organization.delete({ where: { id: organizationId } });
        await tx.auditLog.create({
          data: {
            organizationId: null, actorUserId, action: 'organization.deleted', entityType: 'Organization', entityId: organizationId,
            metadata: { name: info.name, phone: info.phone, counts: info.counts }
          }
        });
      }, { timeout: 10 * 60 * 1000, maxWait: 20000 });
    } catch (err) {
      console.error(`[orgDeletion] ${organizationId}: no se pudo borrar de la base:`, err);
      await restore();
      throw new HttpError(500, 'No se pudo eliminar la cuenta: sus datos en Niro quedaron intactos, pero su WhatsApp quedó desvinculado y su panel de Facebook borrado. Probá de nuevo.');
    }
  } finally {
    inProgress.delete(organizationId);
  }

  // 5. Lo que queda fuera de la base: archivos y credenciales. La cuenta ya no existe, así que un error acá no
  //    frena nada: se avisa para revisarlo a mano.
  require('./orgServices').clearServicesCache(organizationId);
  require('./billing').clearBlockedCache(organizationId);
  require('./realtime').disconnectOrg(organizationId);
  try {
    if (!SAFE_ID.test(organizationId)) throw new Error('identificador fuera de formato');
    for (const key of storageDirs(organizationId)) await fsp.rm(storage.resolvePath(key), { recursive: true, force: true });
    require('./whatsapp').purgeStoredSessions(organizationId);
  } catch (err) {
    console.error(`[orgDeletion] ${organizationId}: archivos sin borrar:`, err.message || err);
    warnings.push('La cuenta se eliminó, pero no se pudieron borrar todos sus archivos del servidor.');
  }
  console.log(`[orgDeletion] cuenta ${organizationId} eliminada por ${actorUserId || 'sistema'}`);
  return { deleted: true, id: organizationId, name: info.name, phone: info.phone, counts: info.counts, warnings };
}

module.exports = { summary, remove, matchesConfirmation };
