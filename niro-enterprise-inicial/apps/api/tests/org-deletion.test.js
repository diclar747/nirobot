const fs = require('fs');
const os = require('os');
const path = require('path');

// Las credenciales de WhatsApp de la prueba van a una carpeta temporal propia (whatsapp.js la lee al cargarse).
const SESSION_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'niro-org-deletion-'));
process.env.WHATSAPP_SESSION_ROOT = SESSION_ROOT;

const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const billing = require('../src/lib/billing');
const affiliates = require('../src/lib/affiliates');
const partners = require('./helpers/partners');
const storage = require('../src/lib/storage');
const boards = require('../src/lib/crmBoards');
const whatsapp = require('../src/lib/whatsapp');
const facebookPanel = require('../src/lib/facebookPanel');

// Eliminar una cuenta desde el superadmin: se va TODO lo de esa cuenta (base, archivos, WhatsApp, panel de
// Facebook) y no se toca nada de las demás.
afterAll(async () => { await resetDb(); await prisma.$disconnect(); fs.rmSync(SESSION_ROOT, { recursive: true, force: true }); });
let purge;
beforeEach(async () => {
  await resetDb();
  await affiliates.updateSettings({ holdDays: 0 });
  purge = jest.spyOn(facebookPanel, 'purge').mockResolvedValue({ ok: true, stopped: false, database: false, files: false });
});
afterEach(() => jest.restoreAllMocks());

const DAY = 24 * 3600 * 1000;
let seq = 0;
const post = (s, url, body) => s.agent.post(url).set('X-CSRF-Token', s.csrfToken).send(body || {});

async function mkOrg(name) {
  seq += 1;
  const org = await createOrganization(prisma, { slug: `del-${Date.now()}-${seq}`, name: name || `Cuenta ${seq}` });
  await prisma.organization.update({ where: { id: org.id }, data: { paidUntil: new Date(Date.now() + 20 * DAY) } });
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner${seq}@del.test`, role: 'OWNER' });
  const phone = `59598${String(3000000 + seq)}`;
  const account = await prisma.callAccount.create({ data: { organizationId: org.id, name: 'WhatsApp principal', phoneNumber: phone, status: 'CONNECTED', createdByUserId: owner.id } });
  return { org, owner, account, phone };
}
async function superadmin() {
  seq += 1;
  const admin = await createUser(prisma, { organizationId: null, email: `sa${seq}@del.test`, role: 'SUPERADMIN' });
  return { admin, s: await loginAgent(app, admin.email) };
}

// Una cuenta con datos en todo lo que NO se borra solo en cascada (llamadas, tarjetas) y en lo más usado.
async function fill({ org, owner, account }) {
  const id = org.id;
  const agent = await createUser(prisma, { organizationId: id, email: `agente${++seq}@del.test`, role: 'AGENT' });
  const department = await prisma.department.create({ data: { organizationId: id, name: 'Ventas' } });
  const contact = await prisma.contact.create({ data: { organizationId: id, name: 'Clienta', phone: `59597${4000000 + seq}` } });
  const conversation = await prisma.conversation.create({ data: { organizationId: id, contactId: contact.id, channel: 'whatsapp', status: 'OPEN', assignedToId: agent.id, departmentId: department.id } });
  const message = await prisma.message.create({ data: { conversationId: conversation.id, direction: 'OUTBOUND', content: 'Hola', senderUserId: agent.id } });
  const storageKey = await storage.saveFile(id, Buffer.from('archivo de la cuenta'), '.txt');
  await prisma.attachment.create({ data: { organizationId: id, fileName: 'nota.txt', mimeType: 'text/plain', size: 20, storageKey } });
  const campaign = await prisma.campaign.create({ data: { organizationId: id, name: 'Promo', message: 'Hola', createdByUserId: owner.id } });
  await prisma.campaignRecipient.create({ data: { campaignId: campaign.id, contactId: contact.id } });
  await prisma.quickReply.create({ data: { organizationId: id, shortcut: 'hola', title: 'Saludo', content: 'Hola', createdByUserId: owner.id } });
  await prisma.platformNotice.create({ data: { organizationId: id, title: 'Aviso', body: 'Solo para esta cuenta', audience: 'org' } });
  await prisma.order.create({ data: { organizationId: id, contactId: contact.id, conversationId: conversation.id } });
  await prisma.auditLog.create({ data: { organizationId: id, actorUserId: owner.id, action: 'contact.created', entityType: 'Contact', entityId: contact.id } });
  await prisma.billingPayment.create({ data: { organizationId: id, amount: 49000, status: 'paid', paidAt: new Date(), planName: 'Plan Niro' } });
  await prisma.billingPayment.create({ data: { organizationId: id, amount: 49000, status: 'pending', planName: 'Plan Niro' } });
  // CRM: el embudo y un tablero propio con una tarjeta.
  await boards.ensureFunnelBoard(id);
  const board = await prisma.crmBoard.create({ data: { organizationId: id, name: 'Pedidos', kind: 'custom', position: 1 } });
  const stage = await prisma.crmBoardStage.create({ data: { boardId: board.id, organizationId: id, name: 'Pedida', position: 0 } });
  const card = await prisma.crmCard.create({ data: { organizationId: id, boardId: board.id, stageId: stage.id, contactId: contact.id, conversationId: conversation.id } });
  // Llamadas: campaña con un intento y una llamada directa.
  const audio = await prisma.callAudio.create({ data: { organizationId: id, name: 'Saludo', storageKey: await storage.saveFile(id, Buffer.from('audio'), '.mp3'), mimeType: 'audio/mpeg', size: 5 } });
  const callCampaign = await prisma.callCampaign.create({ data: { organizationId: id, name: 'Llamados', accountId: account.id, audioId: audio.id, createdByUserId: owner.id } });
  const recipient = await prisma.callCampaignRecipient.create({ data: { campaignId: callCampaign.id, contactId: contact.id, phoneNumber: contact.phone } });
  const attempt = await prisma.callAttempt.create({ data: { campaignId: callCampaign.id, campaignContactId: recipient.id, accountId: account.id, audioId: audio.id, attemptNumber: 1 } });
  await prisma.callDirectRecord.create({ data: { organizationId: id, accountId: account.id, contactId: contact.id, conversationId: conversation.id, phoneNumber: contact.phone } });
  return { agent, contact, conversation, message, card, attempt, storageKey };
}

// Filas que quedan de una organización en CUALQUIER tabla que guarde de quién es la fila (con cualquiera de los
// nombres de columna que se usan). Si mañana se agrega una tabla nueva y no se borra, esta prueba lo avisa.
async function leftovers(orgId) {
  const columns = await prisma.$queryRawUnsafe(`select table_name as "table", column_name as "column" from information_schema.columns where table_schema = current_schema() and column_name in ('organizationId', 'affiliateOrgId', 'referredOrgId', 'referredByOrgId')`);
  const found = {};
  for (const { table, column } of columns) {
    const [{ n }] = await prisma.$queryRawUnsafe(`select count(*)::int as n from "${table}" where "${column}" = $1`, orgId);
    if (n) found[`${table}.${column}`] = n;
  }
  return found;
}

describe('eliminar una cuenta', () => {
  test('borra todo lo de esa cuenta y no toca a las demás', async () => {
    const victim = await mkOrg('Ferretería Ñandú');
    const other = await mkOrg('Otra cuenta');
    const mine = await fill(victim);
    const theirs = await fill(other);
    const { s } = await superadmin();

    const before = await s.agent.get(`/api/superadmin/organizations/${victim.org.id}/deletion`);
    expect(before.status).toBe(200);
    expect(before.body.deletion).toMatchObject({ name: 'Ferretería Ñandú', confirmWith: 'Ferretería Ñandú', phone: victim.phone });
    expect(before.body.deletion.counts).toMatchObject({ users: 2, contacts: 1, conversations: 1, messages: 1, campaigns: 1, crmCards: 1, files: 2, payments: 2, paidPayments: 1, paidTotal: 49000 });

    const res = await post(s, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: 'ferreteria ñandu' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deleted: true, name: 'Ferretería Ñandú', warnings: [] });
    expect(purge).toHaveBeenCalledWith(victim.org.id);

    expect(await prisma.organization.findUnique({ where: { id: victim.org.id } })).toBeNull();
    expect(await leftovers(victim.org.id)).toEqual({});
    // Lo que no lleva la organización en la fila: usuarios y sus sesiones, mensajes, intentos de llamada.
    expect(await prisma.user.count({ where: { id: { in: [victim.owner.id, mine.agent.id] } } })).toBe(0);
    expect(await prisma.refreshToken.count({ where: { userId: victim.owner.id } })).toBe(0);
    expect(await prisma.message.count({ where: { id: mine.message.id } })).toBe(0);
    expect(await prisma.callAttempt.count({ where: { id: mine.attempt.id } })).toBe(0);
    expect(storage.existsSync(mine.storageKey)).toBe(false);
    expect(fs.existsSync(storage.resolvePath(victim.org.id))).toBe(false);

    // La otra cuenta sigue entera.
    expect(await prisma.organization.findUnique({ where: { id: other.org.id } })).toMatchObject({ active: true });
    expect(await prisma.message.count({ where: { id: theirs.message.id } })).toBe(1);
    expect(await prisma.crmCard.count({ where: { id: theirs.card.id } })).toBe(1);
    expect(await prisma.callAttempt.count({ where: { id: theirs.attempt.id } })).toBe(1);
    expect(await prisma.billingPayment.count({ where: { organizationId: other.org.id } })).toBe(2);
    expect(storage.existsSync(theirs.storageKey)).toBe(true);

    // Queda un solo renglón de auditoría: quién eliminó a quién (sin colgar de la cuenta que ya no existe).
    const log = await prisma.auditLog.findMany({ where: { action: 'organization.deleted' } });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ organizationId: null, entityId: victim.org.id });
    expect(log[0].metadata).toMatchObject({ name: 'Ferretería Ñandú', phone: victim.phone });
    // Ya no figura entre los clientes.
    const overview = await s.agent.get('/api/superadmin/billing/overview');
    expect(overview.body.customers.map((c) => c.id)).toEqual([other.org.id]);
  });

  test('sin escribir bien el nombre o el número no se elimina nada', async () => {
    const victim = await mkOrg('Pizzería Don Luis');
    await fill(victim);
    const { s } = await superadmin();
    for (const confirm of [undefined, '', 'Pizzería', 'ELIMINAR', '5959']) {
      const res = await post(s, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm });
      expect(res.status).toBe(400);
    }
    expect(purge).not.toHaveBeenCalled();
    expect(await prisma.organization.findUnique({ where: { id: victim.org.id } })).toMatchObject({ active: true });
    expect(await prisma.contact.count({ where: { organizationId: victim.org.id } })).toBe(1);
  });

  test('una cuenta sin nombre de empresa se confirma con su número, escrito de cualquier forma', async () => {
    const victim = await mkOrg();
    await prisma.organization.update({ where: { id: victim.org.id }, data: { name: `Niro ${victim.phone}` } });
    const { s } = await superadmin();
    const info = await s.agent.get(`/api/superadmin/organizations/${victim.org.id}/deletion`);
    expect(info.body.deletion.confirmWith).toBe(victim.phone);
    const spaced = `+${victim.phone.slice(0, 3)} ${victim.phone.slice(3, 6)} ${victim.phone.slice(6, 9)} ${victim.phone.slice(9)}`;
    const res = await post(s, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: spaced });
    expect(res.status).toBe(200);
    expect(await prisma.organization.findUnique({ where: { id: victim.org.id } })).toBeNull();
  });

  test('solo el superadmin puede, y la cuenta eliminada queda sin sesión', async () => {
    const victim = await mkOrg('Cuenta a borrar');
    const other = await mkOrg('Vecina');
    const ownerSession = await loginAgent(app, victim.owner.email);
    const neighbour = await loginAgent(app, other.owner.email);
    expect((await ownerSession.agent.get('/api/org/contacts')).status).toBe(200);

    // Ni el propio dueño ni otro cliente llegan a la ruta.
    expect((await post(ownerSession, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: 'Cuenta a borrar' })).status).toBe(403);
    expect((await post(neighbour, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: 'Cuenta a borrar' })).status).toBe(403);
    expect((await neighbour.agent.get(`/api/superadmin/organizations/${victim.org.id}/deletion`)).status).toBe(403);
    const { s } = await superadmin();
    // Sin el token CSRF tampoco.
    expect((await s.agent.post(`/api/superadmin/organizations/${victim.org.id}/delete`).send({ confirm: 'Cuenta a borrar' })).status).toBe(403);
    expect(await prisma.organization.count({ where: { id: victim.org.id } })).toBe(1);

    expect((await post(s, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: 'Cuenta a borrar' })).status).toBe(200);
    expect((await ownerSession.agent.get('/api/org/contacts')).status).toBe(401);
    expect((await neighbour.agent.get('/api/org/contacts')).status).toBe(200);
    // Una cuenta que ya no existe: 404, no un error.
    expect((await post(s, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: 'Cuenta a borrar' })).status).toBe(404);
    expect((await s.agent.get(`/api/superadmin/organizations/${victim.org.id}/deletion`)).status).toBe(404);
  });

  test('no se puede eliminar la cuenta donde está el administrador de la plataforma', async () => {
    const home = await mkOrg('Casa central');
    const root = await createUser(prisma, { organizationId: home.org.id, email: 'root-en-casa@del.test', role: 'SUPERADMIN' });
    const s = await loginAgent(app, root.email);
    const res = await post(s, `/api/superadmin/organizations/${home.org.id}/delete`, { confirm: 'Casa central' });
    expect(res.status).toBe(409);
    expect(await prisma.organization.findUnique({ where: { id: home.org.id } })).toMatchObject({ active: true });
    expect(purge).not.toHaveBeenCalled();
  });
});

describe('WhatsApp y Facebook de la cuenta eliminada', () => {
  test('se borran sus credenciales de WhatsApp (actuales, parciales y archivadas) y no las de otra cuenta', async () => {
    const victim = await mkOrg('Con WhatsApp');
    const other = await mkOrg('Otra con WhatsApp');
    const dirs = (id) => [path.join(SESSION_ROOT, id), path.join(SESSION_ROOT, `${id}.pending-1700000000000`), path.join(SESSION_ROOT, '.removed', `${id}-removed-1700000000000`)];
    for (const dir of [...dirs(victim.org.id), ...dirs(other.org.id)]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'creds.json'), JSON.stringify({ me: { id: '1@s.whatsapp.net' }, registered: true }));
    }
    const forget = jest.spyOn(whatsapp, 'forgetOrganization');
    const { s } = await superadmin();
    expect((await s.agent.get(`/api/superadmin/organizations/${victim.org.id}/deletion`)).body.deletion.whatsappLinked).toBe(true);

    expect((await post(s, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: 'Con WhatsApp' })).status).toBe(200);
    expect(forget).toHaveBeenCalledWith(victim.org.id);
    for (const dir of dirs(victim.org.id)) expect(fs.existsSync(dir)).toBe(false);
    for (const dir of dirs(other.org.id)) expect(fs.existsSync(dir)).toBe(true);
    expect(whatsapp.hasStoredSession(other.org.id)).toBe(true);
  });

  test('una cuenta que está importando su historial se elimina igual: la importación se corta y no deja nada', async () => {
    const victim = await mkOrg('Importando');
    await prisma.organizationSettings.update({ where: { organizationId: victim.org.id }, data: { syncMessageHistoryEnabled: true } });
    const sock = { profilePictureUrl: jest.fn().mockResolvedValue(null) };
    const old = (i) => ({ key: { remoteJid: `59599100${String(1000 + (i % 7))}@s.whatsapp.net`, fromMe: i % 2 === 1, id: `old-${i}` }, pushName: 'Cliente', messageTimestamp: 1700000000 + i, message: { conversation: `mensaje viejo ${i}` } });
    const importing = whatsapp.ingestMessages(victim.org.id, sock, Array.from({ length: 400 }, (_, i) => old(i)), true);
    const later = whatsapp.ingestMessages(victim.org.id, sock, Array.from({ length: 400 }, (_, i) => old(400 + i)), true);
    while ((await prisma.message.count({ where: { imported: true } })) < 3) await new Promise((resolve) => setTimeout(resolve, 20));
    const { s } = await superadmin();

    const res = await post(s, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: 'Importando' });
    expect(res.status).toBe(200);
    await Promise.all([importing, later]); // las tandas en cola terminan solas, sin quedar colgadas
    expect(await prisma.organization.findUnique({ where: { id: victim.org.id } })).toBeNull();
    expect(await leftovers(victim.org.id)).toEqual({});
    expect(await prisma.message.count()).toBe(0);
    expect(await prisma.contact.count()).toBe(0);
  });

  test('si el panel de Facebook no se puede borrar, no se elimina nada y la cuenta sigue activa', async () => {
    const victim = await mkOrg('Con Facebook');
    const mine = await fill(victim);
    purge.mockRejectedValue(new Error('fetch failed'));
    const forget = jest.spyOn(whatsapp, 'forgetOrganization');
    const { s } = await superadmin();
    const res = await post(s, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: 'Con Facebook' });
    expect(res.status).toBe(424);
    expect(res.body.error).toMatch(/no se eliminó nada/i);
    expect(forget).not.toHaveBeenCalled(); // su WhatsApp sigue vinculado
    expect(await prisma.organization.findUnique({ where: { id: victim.org.id } })).toMatchObject({ active: true });
    expect(await prisma.message.count({ where: { id: mine.message.id } })).toBe(1);
    expect(storage.existsSync(mine.storageKey)).toBe(true);
    // Al reintentar con el panel disponible, se elimina.
    purge.mockResolvedValue({ ok: true });
    expect((await post(s, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: 'Con Facebook' })).status).toBe(200);
  });

  test('la cuenta del panel de Facebook original se elimina igual y avisa que ese panel quedó guardado', async () => {
    const victim = await mkOrg('La del panel original');
    purge.mockResolvedValue({ ok: false, legacy: true });
    const { s } = await superadmin();
    const res = await post(s, `/api/superadmin/organizations/${victim.org.id}/delete`, { confirm: 'La del panel original' });
    expect(res.status).toBe(200);
    expect(res.body.warnings).toHaveLength(1);
    expect(res.body.warnings[0]).toMatch(/panel de Facebook original/);
    expect(await prisma.organization.findUnique({ where: { id: victim.org.id } })).toBeNull();
  });
});

describe('socios', () => {
  async function pay(orgId, amount = 100000) {
    const payment = await prisma.billingPayment.create({ data: { organizationId: orgId, amount, periodDays: 30, planName: 'Plan Niro', status: 'pending' } });
    return billing.activatePayment(payment, { paymentMethod: 'card' });
  }

  test('al eliminar a un cliente, el socio que lo trajo conserva las comisiones que ya ganó', async () => {
    const partner = await mkOrg('Socia');
    const client = await mkOrg('Cliente referido');
    const code = await partners.approvePartner(prisma, partner.org);
    await affiliates.attachReferral(client.org.id, code);
    await pay(client.org.id);
    const earned = await prisma.affiliateCommission.findMany({ where: { affiliateOrgId: partner.org.id } });
    expect(earned).toHaveLength(1);
    expect(earned[0]).toMatchObject({ referredOrgId: client.org.id, kind: 'sale' });
    const { s } = await superadmin();
    expect((await s.agent.get(`/api/superadmin/organizations/${client.org.id}/deletion`)).body.deletion.counts.keptCommissions).toBe(1);

    expect((await post(s, `/api/superadmin/organizations/${client.org.id}/delete`, { confirm: 'Cliente referido' })).status).toBe(200);
    const kept = await prisma.affiliateCommission.findMany({ where: { affiliateOrgId: partner.org.id } });
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ id: earned[0].id, amount: earned[0].amount, status: earned[0].status, referredOrgId: null });
    // El panel del socio sigue abriendo, con su saldo intacto.
    const p = await loginAgent(app, partner.owner.email);
    const dashboard = await p.agent.get('/api/org/affiliate/dashboard');
    expect(dashboard.status).toBe(200);
    expect(JSON.stringify(dashboard.body)).toContain(String(earned[0].amount));
  });

  test('al eliminar a un socio se van sus comisiones y retiros, y sus clientes quedan sin socio', async () => {
    const partner = await mkOrg('Socio que se va');
    const client = await mkOrg('Cliente que queda');
    const code = await partners.approvePartner(prisma, partner.org);
    await affiliates.attachReferral(client.org.id, code);
    await pay(client.org.id);
    const receiptDir = storage.resolvePath(`partner-receipts/${partner.org.id}`);
    fs.mkdirSync(receiptDir, { recursive: true });
    fs.writeFileSync(path.join(receiptDir, 'comprobante.pdf'), 'pdf');
    const { s } = await superadmin();
    const info = (await s.agent.get(`/api/superadmin/organizations/${partner.org.id}/deletion`)).body.deletion;
    expect(info.counts).toMatchObject({ referrals: 1, ownCommissions: 1, keptCommissions: 0 });

    expect((await post(s, `/api/superadmin/organizations/${partner.org.id}/delete`, { confirm: 'Socio que se va' })).status).toBe(200);
    expect(await leftovers(partner.org.id)).toEqual({});
    expect(fs.existsSync(receiptDir)).toBe(false);
    expect(await prisma.organization.findUnique({ where: { id: client.org.id } })).toMatchObject({ active: true, referredByOrgId: null });
    expect(await prisma.billingPayment.count({ where: { organizationId: client.org.id, status: 'paid' } })).toBe(1);
  });
});
