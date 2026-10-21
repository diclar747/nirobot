// Solicitud para ser socio. El menú «Socios» muestra una pantalla distinta según el estado:
//   none → formulario · submitted → en revisión · needs_changes → corregir · rejected → motivo (puede volver a pedir)
//   approved → panel completo · suspended → aprobada pero con el programa suspendido por la administración.
// Aprobar la solicitud es lo ÚNICO que habilita el programa (Organization.affiliateEnabled): verifica la identidad
// del titular (estrella «Socio verificado»). La membresía (plan al día) es un estado aparte: ver affiliates.planOk.
const { prisma } = require('./prisma');
const { HttpError } = require('./errors');
const billing = require('./billing');
const storage = require('./storage');
const { extensionFor, normalizeMimeType, safeDownloadName } = require('./attachments');

const DOCUMENT_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/pdf']);
const DOCUMENT_MAX_BYTES = 8 * 1024 * 1024;
// Fuera de la carpeta de la organización: la ruta de fotos de perfil sirve cualquier archivo de esa carpeta a
// cualquier miembro, y el documento de identidad solo lo pueden abrir el titular y el superadmin.
const DOCUMENT_DIR = 'partner-docs';

// Al cambiar el texto de los términos o de las declaraciones hay que cambiar la versión: una solicitud aceptada
// con una versión anterior no se puede aprobar (se le piden correcciones para que acepte la vigente).
const TERMS_VERSION = '2026-10-05';
const DECLARATIONS = [
  { key: 'adult_authentic', text: 'Declaro ser mayor de 18 años y que mis datos y documento de identidad son auténticos.' },
  { key: 'terms_privacy', text: 'Solicito mi incorporación al programa de socios y acepto sus términos y la política de privacidad de Niro.' },
  { key: 'membership_rule', text: 'Entiendo que, si mi membresía no está activa cuando se confirma el pago de un referido, perderé la comisión de ese pago y no podré recuperarla al renovar posteriormente.' }
];

function terms(rate) {
  return {
    version: TERMS_VERSION,
    title: 'Términos del programa de socios de Niro',
    sections: [
      { title: '1. Requisitos de participación', paragraphs: [
        'Para solicitar la incorporación al programa de socios de Niro, la persona debe ser mayor de 18 años, contar con una cuenta personal y proporcionar información verdadera, completa y actualizada.',
        'La solicitud debe incluir nombre, apellido, fecha de nacimiento, número de documento, dirección, teléfono y una copia legible del documento de identidad. Estos datos deben coincidir con los registrados en su perfil.'
      ] },
      { title: '2. Solicitud y aprobación', paragraphs: [
        'El envío de la solicitud no habilita automáticamente la condición de socio. La administración de Niro revisará la información y podrá aprobarla, solicitar correcciones o rechazarla, comunicando el motivo correspondiente.',
        'La participación requiere la aprobación administrativa, la verificación de identidad y la aceptación de estos términos y de los términos generales de Niro.'
      ] },
      { title: '3. Identificación del socio verificado', paragraphs: [
        'Las cuentas aprobadas mostrarán un distintivo de “Socio verificado”. Este distintivo identifica su incorporación al programa y la verificación de su cuenta. No acredita por sí mismo que su membresía esté vigente.'
      ] },
      { title: '4. Comisiones', paragraphs: [
        `El socio podrá recibir una comisión del ${rate}% sobre el importe comisionable de los pagos confirmados de membresías y renovaciones de clientes atribuidos a su enlace o código de referido, conforme a las condiciones comerciales del programa.`,
        'La comisión corresponde a ventas del servicio efectivamente pagadas. El registro gratuito de una persona o el envío de una solicitud no generan comisión.'
      ] },
      { title: '5. Requisito de membresía activa', paragraphs: [
        'Para generar una comisión, el socio debe estar aprobado, verificado y al día con su membresía en el momento en que se confirme el pago de su referido.',
        'Si su membresía está vencida, suspendida por falta de pago o inactiva en ese momento, perderá la comisión correspondiente a ese pago.',
        'Esa comisión no quedará pendiente, no se acumulará y no se recuperará mediante una renovación o reactivación posterior. La reactivación permitirá generar comisiones sobre futuros pagos que cumplan las condiciones del programa.',
        'El vencimiento posterior de una membresía no elimina las comisiones válidamente generadas mientras el socio cumplía los requisitos.'
      ] },
      { title: '6. Información de identidad', paragraphs: [
        'La documentación presentada se utilizará para revisar la identidad y administrar la participación en el programa, conforme a la política de privacidad de Niro.',
        'El documento de identidad no se mostrará públicamente. Su acceso estará restringido al titular y al personal autorizado para su revisión y gestión.'
      ] },
      { title: '7. Conducta comercial', paragraphs: [
        'El socio deberá presentar las funciones, precios y condiciones de Niro de manera veraz. No podrá prometer ingresos garantizados, atribuir al sistema funciones inexistentes ni presentarse como representante legal de la empresa.',
        'La condición de socio comercial o afiliado no otorga participación en la propiedad de Niro ni facultades para asumir compromisos en nombre de la empresa.'
      ] },
      { title: '8. Aceptación', paragraphs: [
        'Al solicitar su incorporación, la persona declara que ha leído y comprendido estos términos, que la información presentada es verdadera y que entiende que la generación de comisiones está condicionada a mantener activa su membresía.'
      ] }
    ],
    declarations: DECLARATIONS
  };
}

const normName = (value) => String(value || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9ñ ]/g, ' ').replace(/\s+/g, ' ').trim();
const normPhone = (value) => String(value || '').replace(/\D/g, '');
const cleanText = (value, max) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);

function ageOn(birthDate, now = new Date()) {
  let age = now.getUTCFullYear() - birthDate.getUTCFullYear();
  const m = now.getUTCMonth() - birthDate.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < birthDate.getUTCDate())) age -= 1;
  return age;
}

// Diferencias entre la solicitud y el perfil del titular (lo que hay que corregir antes de enviar).
function profileMismatches(profile, data) {
  const out = [];
  if (normName(profile.name) !== normName(data.fullName)) out.push({ field: 'name', label: 'Nombre y apellido', profile: profile.name || null, application: data.fullName });
  if (normPhone(profile.phone) !== normPhone(data.phone)) out.push({ field: 'phone', label: 'Teléfono', profile: profile.phone || null, application: data.phone });
  return out;
}

function parseApplication(body) {
  const fullName = cleanText(body.fullName, 120);
  if (fullName.split(' ').filter((part) => part.length >= 2).length < 2) throw new HttpError(400, 'Escribí tu nombre y apellido completos.');
  const documentNumber = cleanText(body.documentNumber, 30).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (documentNumber.length < 5 || documentNumber.length > 20) throw new HttpError(400, 'El número de documento no es válido.');
  const rawBirth = String(body.birthDate || '').trim();
  const birthDate = /^\d{4}-\d{2}-\d{2}$/.test(rawBirth) ? new Date(`${rawBirth}T00:00:00.000Z`) : null;
  if (!birthDate || Number.isNaN(birthDate.getTime()) || birthDate.toISOString().slice(0, 10) !== rawBirth) throw new HttpError(400, 'Indicá tu fecha de nacimiento.');
  const age = ageOn(birthDate);
  if (age < 18) throw new HttpError(400, 'Para ser socio tenés que ser mayor de 18 años.');
  if (age > 110) throw new HttpError(400, 'Revisá tu fecha de nacimiento.');
  const address = cleanText(body.address, 200);
  if (address.length < 8) throw new HttpError(400, 'Escribí tu dirección completa (calle, número, ciudad).');
  const phoneDigits = normPhone(body.phone);
  if (phoneDigits.length < 6 || phoneDigits.length > 15) throw new HttpError(400, 'El teléfono no es válido: solo números, con código de país.');
  return { fullName, documentNumber, birthDate, address, phone: `+${phoneDigits}` };
}

function parseDeclarations(raw, now) {
  let accepted = raw;
  if (typeof raw === 'string') { try { accepted = JSON.parse(raw); } catch { accepted = raw.split(','); } }
  const keys = new Set(Array.isArray(accepted) ? accepted.map(String) : []);
  const missing = DECLARATIONS.filter((d) => !keys.has(d.key));
  if (missing.length) throw new HttpError(400, 'Tenés que aceptar todas las declaraciones y los términos del programa para enviar la solicitud.');
  return DECLARATIONS.map((d) => ({ key: d.key, text: d.text, acceptedAt: now.toISOString() }));
}

function checkDocument(file) {
  const mimeType = normalizeMimeType(file.mimetype);
  if (!DOCUMENT_TYPES.has(mimeType)) throw new HttpError(400, 'La copia del documento tiene que ser una foto (JPG, PNG, WEBP) o un PDF.');
  if (file.size > DOCUMENT_MAX_BYTES) throw new HttpError(400, 'La copia del documento no puede superar 8 MB.');
  return mimeType;
}

function membershipOf(org, now = new Date()) {
  const access = billing.accessFor(org, now);
  const active = access.state === 'active' || access.state === 'exempt';
  const endsAt = access.state === 'active' ? access.paidUntil : null;
  return { active, state: access.state, endsAt, daysLeft: endsAt ? Math.max(0, Math.ceil((endsAt.getTime() - now.getTime()) / 86400000)) : null };
}

function stateOf(org, application) {
  if (!application) return 'none';
  if (application.status === 'approved') return org.affiliateEnabled ? 'approved' : 'suspended';
  return application.status;
}

const EVENT_LABEL = {
  submitted: 'Solicitud enviada', resubmitted: 'Solicitud corregida y reenviada', needs_changes: 'Se pidieron correcciones',
  rejected: 'Solicitud rechazada', approved: 'Solicitud aprobada', suspended: 'Programa suspendido', reactivated: 'Programa reactivado'
};
const presentEvent = (event, { withActor = false } = {}) => ({
  id: event.id, type: event.type, label: EVENT_LABEL[event.type] || event.type, note: event.note, createdAt: event.createdAt,
  ...(withActor ? { actor: event.actorName || null, actorUserId: event.actorUserId || null } : {})
});

function presentOwn(application) {
  return {
    id: application.id, status: application.status,
    fullName: application.fullName, documentNumber: application.documentNumber, birthDate: application.birthDate.toISOString().slice(0, 10),
    address: application.address, phone: application.phone,
    document: application.documentKey ? { name: application.documentName, mime: application.documentMime, size: application.documentSize, url: '/api/org/affiliate/application/document' } : null,
    termsVersion: application.termsVersion, termsAcceptedAt: application.termsAcceptedAt,
    submittedAt: application.submittedAt, reviewedAt: application.reviewedAt, reviewNote: application.reviewNote
  };
}

// Lo que ve el menú «Socios» de quien entra. Los datos personales y el documento solo se le muestran al titular.
async function stateFor(org, user, rate) {
  const application = await prisma.partnerApplication.findUnique({ where: { organizationId: org.id }, include: { events: { orderBy: { createdAt: 'asc' } } } });
  const state = stateOf(org, application);
  const isApplicant = Boolean(application && application.userId === user.id);
  const applicant = application && !isApplicant ? await prisma.user.findUnique({ where: { id: application.userId }, select: { name: true } }) : null;
  return {
    state,
    // Quién puede completar o corregir: nadie mientras se revisa o ya está aprobada; el titular si piden correcciones;
    // cualquier dueño o administrador si no hay solicitud o fue rechazada.
    canSubmit: state === 'none' || state === 'rejected' || (state === 'needs_changes' && isApplicant),
    isApplicant,
    application: application
      ? isApplicant
        ? { ...presentOwn(application), events: application.events.map((e) => presentEvent(e)) }
        : { id: application.id, status: application.status, submittedAt: application.submittedAt, reviewedAt: application.reviewedAt, applicantName: applicant?.name || null, reviewNote: application.status === 'rejected' ? application.reviewNote : null }
      : null,
    termsCurrent: application ? application.termsVersion === TERMS_VERSION : null,
    membership: membershipOf(org),
    profile: { name: user.name, phone: user.phone || null, email: user.email },
    terms: terms(rate)
  };
}

// Enviar la solicitud (o corregirla y reenviarla). `file` es la copia del documento; al corregir se puede conservar la anterior.
async function submit(org, user, body, file) {
  const existing = await prisma.partnerApplication.findUnique({ where: { organizationId: org.id } });
  const state = stateOf(org, existing);
  if (state === 'approved' || state === 'suspended') throw new HttpError(409, 'Tu cuenta ya tiene una solicitud de socio aprobada.');
  if (state === 'submitted') throw new HttpError(409, 'Tu solicitud ya está en revisión. Te avisamos cuando haya una respuesta.');
  if (state === 'needs_changes' && existing.userId !== user.id) throw new HttpError(403, 'Solo la persona que envió la solicitud puede corregirla.');

  const data = parseApplication(body);
  const now = new Date();
  if (String(body.termsVersion || '') !== TERMS_VERSION) throw new HttpError(409, 'Los términos del programa se actualizaron. Recargá la página, leelos de nuevo y volvé a aceptar.');
  const declarations = parseDeclarations(body.declarations, now);
  const sameApplicant = Boolean(existing && existing.userId === user.id);
  const keepDocument = !file && sameApplicant && existing.documentKey && storage.existsSync(existing.documentKey);
  if (!file && !keepDocument) throw new HttpError(400, 'Adjuntá una copia legible de tu documento de identidad.');
  const mimeType = file ? checkDocument(file) : null;

  // Los datos tienen que coincidir con el perfil: si no, se corrige la solicitud o (con syncProfile) el perfil.
  const mismatches = profileMismatches({ name: user.name, phone: user.phone }, data);
  const syncProfile = body.syncProfile === true || body.syncProfile === 'true';
  if (mismatches.length && !syncProfile) {
    throw Object.assign(new HttpError(409, 'Tus datos no coinciden con los de tu perfil. Corregilos o actualizá tu perfil con los datos de la solicitud.'), { code: 'PROFILE_MISMATCH', data: { mismatches } });
  }

  const documentKey = file ? await storage.saveFile(`${DOCUMENT_DIR}/${org.id}`, file.buffer, extensionFor(mimeType)) : existing.documentKey;
  const fields = {
    userId: user.id, status: 'submitted', ...data,
    ...(file ? { documentKey, documentMime: mimeType, documentName: safeDownloadName(file.originalname), documentSize: file.size } : {}),
    termsVersion: TERMS_VERSION, termsAcceptedAt: now, declarations,
    submittedAt: now, reviewedAt: null, reviewedByUserId: null, reviewNote: null
  };
  let application;
  try {
    application = await prisma.$transaction(async (tx) => {
      if (mismatches.length) await tx.user.update({ where: { id: user.id }, data: { name: data.fullName, phone: data.phone } });
      const saved = existing
        ? await tx.partnerApplication.update({ where: { id: existing.id }, data: fields })
        : await tx.partnerApplication.create({ data: { organizationId: org.id, ...fields } });
      await tx.partnerApplicationEvent.create({ data: { applicationId: saved.id, type: existing ? 'resubmitted' : 'submitted', actorUserId: user.id, actorName: data.fullName } });
      await tx.organization.update({ where: { id: org.id }, data: { affiliateRequestedAt: now, affiliateTermsAt: now } });
      return saved;
    });
  } catch (err) {
    if (file) await storage.deleteFile(documentKey);
    if (err.code === 'P2002') throw new HttpError(409, 'Ya hay una solicitud de socio para esta cuenta.');
    throw err;
  }
  // La copia anterior del documento ya no se usa (se reemplazó, o la solicitud pasó a otro titular).
  if (existing && existing.documentKey && existing.documentKey !== application.documentKey) await storage.deleteFile(existing.documentKey);
  return { application, profileUpdated: mismatches.length > 0 };
}

// ---------------- Administración ----------------
// Lo que le falta a una solicitud para poder aprobarse (vacío = completa).
function missingFor(application, applicant) {
  const missing = [];
  if (!application.fullName || !application.documentNumber || !application.birthDate || !application.address || !application.phone) missing.push('Faltan datos personales.');
  if (!application.documentKey || !storage.existsSync(application.documentKey)) missing.push('Falta la copia del documento de identidad.');
  if (application.termsVersion !== TERMS_VERSION) missing.push(`Aceptó una versión anterior de los términos (${application.termsVersion}); la vigente es ${TERMS_VERSION}.`);
  const accepted = new Set((Array.isArray(application.declarations) ? application.declarations : []).filter((d) => d && d.acceptedAt).map((d) => d.key));
  if (DECLARATIONS.some((d) => !accepted.has(d.key))) missing.push('No aceptó todas las declaraciones obligatorias.');
  if (!applicant || !applicant.active || applicant.organizationId !== application.organizationId || !['OWNER', 'ADMIN'].includes(applicant.role)) missing.push('El titular ya no es dueño ni administrador activo de la cuenta.');
  else if (ageOn(application.birthDate) < 18) missing.push('El titular es menor de 18 años.');
  return missing;
}

// Listado para la administración. La búsqueda (nombre, cuenta o documento) no distingue mayúsculas ni tildes:
// se resuelve en memoria sobre las solicitudes del filtro de estado y fechas (son pocas).
async function adminList({ status = '', q = '', from = null, to = null, page = 1, pageSize = 20 } = {}) {
  const where = {};
  if (['submitted', 'needs_changes', 'rejected', 'approved'].includes(status)) where.status = status;
  if (from || to) where.submittedAt = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) };
  const term = normName(cleanText(q, 80));
  const digits = cleanText(q, 80).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const take = Math.min(100, Math.max(5, Number(pageSize) || 20));
  const current = Math.max(1, Number(page) || 1);
  let total;
  let rows;
  if (term) {
    const all = await prisma.partnerApplication.findMany({ where, orderBy: { submittedAt: 'desc' }, take: 5000, include: { organization: true } });
    const hits = all.filter((a) => normName(a.fullName).includes(term) || normName(a.organization.name).includes(term) || (digits.length >= 3 && a.documentNumber.includes(digits)));
    total = hits.length;
    rows = hits.slice((current - 1) * take, current * take);
  } else {
    [total, rows] = await Promise.all([
      prisma.partnerApplication.count({ where }),
      prisma.partnerApplication.findMany({ where, orderBy: { submittedAt: 'desc' }, skip: (current - 1) * take, take, include: { organization: true } })
    ]);
  }
  const counts = await prisma.partnerApplication.groupBy({ by: ['status'], _count: true });
  return {
    total, page: current, pageSize: take,
    counts: Object.fromEntries(counts.map((c) => [c.status, c._count])),
    items: rows.map((a) => ({
      id: a.id, organizationId: a.organizationId, organization: a.organization.name, status: a.status, state: stateOf(a.organization, a),
      fullName: a.fullName, documentNumber: a.documentNumber, phone: a.phone, submittedAt: a.submittedAt, reviewedAt: a.reviewedAt,
      membership: membershipOf(a.organization), termsCurrent: a.termsVersion === TERMS_VERSION
    }))
  };
}

async function adminDetail(id) {
  const application = await prisma.partnerApplication.findUnique({ where: { id }, include: { organization: true, events: { orderBy: { createdAt: 'asc' } } } });
  if (!application) throw new HttpError(404, 'Solicitud no encontrada');
  const applicant = await prisma.user.findUnique({ where: { id: application.userId }, select: { id: true, name: true, email: true, phone: true, role: true, active: true, organizationId: true } });
  const mismatches = applicant ? profileMismatches(applicant, application) : [];
  const missing = missingFor(application, applicant);
  return {
    ...presentOwn(application),
    document: application.documentKey ? { name: application.documentName, mime: application.documentMime, size: application.documentSize, url: `/api/superadmin/affiliates/applications/${application.id}/document` } : null,
    state: stateOf(application.organization, application),
    organization: { id: application.organization.id, name: application.organization.name, code: application.organization.affiliateCode, enabled: application.organization.affiliateEnabled, verifiedAt: application.organization.affiliateVerifiedAt },
    applicant: applicant ? { id: applicant.id, name: applicant.name, email: applicant.email, phone: applicant.phone, role: applicant.role, active: applicant.active } : null,
    age: ageOn(application.birthDate),
    profileMatch: { ok: mismatches.length === 0, mismatches },
    membership: membershipOf(application.organization),
    terms: { version: application.termsVersion, current: TERMS_VERSION, isCurrent: application.termsVersion === TERMS_VERSION, acceptedAt: application.termsAcceptedAt },
    declarations: DECLARATIONS.map((d) => { const hit = (Array.isArray(application.declarations) ? application.declarations : []).find((x) => x && x.key === d.key); return { key: d.key, text: hit?.text || d.text, acceptedAt: hit?.acceptedAt || null }; }),
    missing,
    canApprove: application.status === 'submitted' && missing.length === 0,
    events: application.events.map((e) => presentEvent(e, { withActor: true }))
  };
}

async function notify(organizationId, title, body, level, createdByUserId) {
  try {
    const notice = await prisma.platformNotice.create({ data: { audience: 'org', organizationId, title, body, level, createdByUserId } });
    require('./realtime').emitToOrg?.(organizationId, 'notice:new', { id: notice.id });
  } catch { /* el aviso es opcional */ }
}

// Decisión del administrador: approve | changes | reject. Queda quién la tomó y cuándo (evento + auditoría en la ruta).
async function review(id, action, note, actor) {
  const application = await prisma.partnerApplication.findUnique({ where: { id }, include: { organization: true } });
  if (!application) throw new HttpError(404, 'Solicitud no encontrada');
  const text = cleanText(note, 1000);
  const now = new Date();
  const actorName = actor.name || null;

  if (action === 'approve') {
    if (application.status !== 'submitted') throw new HttpError(409, 'Solo se aprueba una solicitud que está en revisión.');
    const applicant = await prisma.user.findUnique({ where: { id: application.userId } });
    const missing = missingFor(application, applicant);
    if (missing.length) throw Object.assign(new HttpError(409, `No se puede aprobar: ${missing.join(' ')}`), { code: 'APPLICATION_INCOMPLETE', data: { missing } });
    await prisma.$transaction(async (tx) => {
      const moved = await tx.partnerApplication.updateMany({ where: { id, status: 'submitted' }, data: { status: 'approved', reviewedAt: now, reviewedByUserId: actor.id, reviewNote: text || null } });
      if (moved.count !== 1) throw new HttpError(409, 'La solicitud cambió mientras la revisabas. Volvé a abrirla.');
      await tx.partnerApplicationEvent.create({ data: { applicationId: id, type: 'approved', note: text || null, actorUserId: actor.id, actorName } });
      await tx.organization.update({ where: { id: application.organizationId }, data: { affiliateEnabled: true, affiliateVerifiedAt: now, affiliateRequestedAt: null, affiliateTermsAt: application.termsAcceptedAt } });
      await tx.user.update({ where: { id: application.userId }, data: { partnerVerifiedAt: now } });
    });
    await require('./affiliates').ensureCode(application.organizationId);
    require('./orgServices').clearServicesCache(application.organizationId);
    await notify(application.organizationId, '¡Bienvenido, socio!', 'Aprobamos tu solicitud y verificamos tu identidad. Ya tenés tu panel completo en el menú «Socios»: tu enlace personal, tus referidos y tus ganancias.', 'success', actor.id);
    return adminDetail(id);
  }

  if (!['changes', 'reject'].includes(action)) throw new HttpError(400, 'Acción no válida');
  if (text.length < 5) throw new HttpError(400, action === 'changes' ? 'Escribí qué tiene que corregir.' : 'Escribí el motivo del rechazo.');
  const allowed = action === 'changes' ? ['submitted'] : ['submitted', 'needs_changes'];
  if (!allowed.includes(application.status)) throw new HttpError(409, action === 'changes' ? 'Solo se piden correcciones sobre una solicitud en revisión.' : 'Esa solicitud ya fue resuelta.');
  const status = action === 'changes' ? 'needs_changes' : 'rejected';
  await prisma.$transaction(async (tx) => {
    const moved = await tx.partnerApplication.updateMany({ where: { id, status: application.status }, data: { status, reviewedAt: now, reviewedByUserId: actor.id, reviewNote: text } });
    if (moved.count !== 1) throw new HttpError(409, 'La solicitud cambió mientras la revisabas. Volvé a abrirla.');
    await tx.partnerApplicationEvent.create({ data: { applicationId: id, type: status, note: text, actorUserId: actor.id, actorName } });
    if (status === 'rejected') await tx.organization.update({ where: { id: application.organizationId }, data: { affiliateRequestedAt: null } });
  });
  await notify(application.organizationId,
    status === 'needs_changes' ? 'Tu solicitud de socio necesita correcciones' : 'Tu solicitud de socio fue rechazada',
    `${status === 'needs_changes' ? 'Revisá las observaciones y corregí tu solicitud desde el menú «Socios»' : 'Motivo'}: ${text}`, 'warning', actor.id);
  return adminDetail(id);
}

// Suspender o reactivar el programa de un socio ya aprobado (queda en el historial de su solicitud).
async function recordProgramChange(organizationId, enabled, actor, note = null) {
  const application = await prisma.partnerApplication.findUnique({ where: { organizationId } });
  if (!application) return;
  await prisma.partnerApplicationEvent.create({ data: { applicationId: application.id, type: enabled ? 'reactivated' : 'suspended', note: note || null, actorUserId: actor?.id || null, actorName: actor?.name || null } });
  await prisma.user.updateMany({ where: { id: application.userId }, data: { partnerVerifiedAt: enabled ? (application.reviewedAt || new Date()) : null } });
}

async function approvedApplication(organizationId) {
  return prisma.partnerApplication.findFirst({ where: { organizationId, status: 'approved' } });
}

// Archivo del documento: para el titular (userId) o, sin userId, para el superadmin.
async function documentFile({ organizationId = null, applicationId = null, userId = null }) {
  const application = applicationId
    ? await prisma.partnerApplication.findUnique({ where: { id: applicationId } })
    : await prisma.partnerApplication.findUnique({ where: { organizationId } });
  if (!application || !application.documentKey) throw new HttpError(404, 'Documento no encontrado');
  if (userId && application.userId !== userId) throw new HttpError(404, 'Documento no encontrado');
  let filePath;
  try { filePath = storage.resolvePath(application.documentKey); } catch { throw new HttpError(404, 'Documento no encontrado'); }
  return { filePath, mime: application.documentMime || 'application/octet-stream', name: application.documentName || 'documento', application };
}

module.exports = {
  TERMS_VERSION, DECLARATIONS, DOCUMENT_MAX_BYTES, terms, membershipOf, stateOf, stateFor, submit,
  adminList, adminDetail, review, recordProgramChange, approvedApplication, documentFile, profileMismatches
};
