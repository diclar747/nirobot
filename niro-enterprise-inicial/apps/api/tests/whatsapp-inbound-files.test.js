// Archivos que llegan por WhatsApp: los comprimidos y las aplicaciones Android se guardan (la empresa puede apagar
// las aplicaciones), lo peligroso nunca; y cuando algo no se guarda, el chat dice qué archivo era y por qué.
const os = require('os');
const path = require('path');

process.env.STORAGE_ROOT = path.join(os.tmpdir(), `niro-inbound-files-${process.pid}`);
process.env.WHATSAPP_INBOUND_FILE_MAX_MB = '2';

const baileys = require('@whiskeysockets/baileys');
baileys.downloadMediaMessage = jest.fn();

const { app, prisma, resetDb } = require('./helpers/testApp');
const { createOrganization, createUser, loginAgent } = require('./helpers/auth');
const whatsapp = require('../src/lib/whatsapp');
const { inboundPolicy, isAllowedMimeType } = require('../src/lib/attachments');

beforeEach(async () => {
  await resetDb();
  baileys.downloadMediaMessage.mockReset();
  baileys.downloadMediaMessage.mockResolvedValue(Buffer.from('PK\u0003\u0004 contenido de prueba'));
});
afterAll(async () => { await resetDb(); await prisma.$disconnect(); });

const JID = '595991000333@s.whatsapp.net';
let seq = 0;
const doc = (fileName, mimetype, extra = {}) => {
  seq += 1;
  return { key: { remoteJid: JID, fromMe: false, id: `doc-${seq}` }, pushName: 'Cliente', messageTimestamp: Math.floor(Date.now() / 1000), message: { documentMessage: { fileName, mimetype, ...extra } } };
};
const sock = () => ({ profilePictureUrl: jest.fn().mockResolvedValue(null), updateMediaMessage: jest.fn() });
async function receive(org, message) {
  await whatsapp.ingestMessages(org.id, sock(), [message], false);
  return prisma.message.findFirst({ where: { waMessageId: message.key.id }, include: { attachment: true } });
}

test('los comprimidos (.zip, .rar, .7z) se guardan como adjunto descargable', async () => {
  const org = await createOrganization(prisma, { slug: `files-zip-${Date.now()}` });
  const zip = await receive(org, doc('planos.zip', 'application/zip', { fileLength: 2048 }));
  expect(zip.contentType).toBe('document');
  expect(zip.attachment).toMatchObject({ fileName: 'planos.zip', mimeType: 'application/zip' });
  expect(zip.attachment.storageKey).toMatch(/\.zip$/);
  // WhatsApp a veces los manda con un tipo genérico: manda la extensión del nombre.
  const rar = await receive(org, doc('Respaldo Final.RAR', 'application/octet-stream'));
  expect(rar.attachment).toMatchObject({ fileName: 'Respaldo Final.RAR', mimeType: 'application/vnd.rar' });
  const seven = await receive(org, doc('fotos.7z', 'application/x-7z-compressed'));
  expect(seven.attachment).toMatchObject({ mimeType: 'application/x-7z-compressed' });
  // Un nombre engañoso no baja como ejecutable.
  const fake = await receive(org, doc('foto.exe', 'application/zip'));
  expect(fake.attachment.fileName).toBe('foto.exe.zip');

  // Se sirve como descarga, nunca abierto en el navegador.
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner-${Date.now()}@files.test`, role: 'OWNER' });
  const s = await loginAgent(app, owner.email);
  const download = await s.agent.get(`/api/org/conversations/${zip.conversationId}/attachments/${zip.attachment.id}`);
  expect(download.status).toBe(200);
  expect(download.headers['content-disposition']).toBe('attachment; filename="planos.zip"');
  expect(download.headers['x-content-type-options']).toBe('nosniff');
});

test('las aplicaciones Android (.apk) se guardan en todas las empresas; la que lo apaga ve el motivo en el chat', async () => {
  const org = await createOrganization(prisma, { slug: `files-apk-${Date.now()}` });
  // Sin tocar nada: llega y queda para descargar (también si WhatsApp lo manda con un tipo genérico).
  const saved = await receive(org, doc('ancla.apk', 'application/vnd.android.package-archive'));
  expect(saved.contentType).toBe('document');
  expect(saved.attachment).toMatchObject({ fileName: 'ancla.apk', mimeType: 'application/vnd.android.package-archive' });
  expect(saved.attachment.storageKey).toMatch(/\.apk$/);
  expect((await receive(org, doc('otra.apk', 'application/octet-stream'))).attachment).toMatchObject({ fileName: 'otra.apk', mimeType: 'application/vnd.android.package-archive' });
  const fresh = await prisma.organizationSettings.findUnique({ where: { organizationId: org.id } });
  expect(fresh.allowInboundApps).toBe(true);

  // La empresa lo apaga desde Configuración: deja de guardarse y el chat explica por qué.
  const owner = await createUser(prisma, { organizationId: org.id, email: `owner-${Date.now()}@apk.test`, role: 'OWNER' });
  const s = await loginAgent(app, owner.email);
  const off = await s.agent.patch('/api/org/settings').set('X-CSRF-Token', s.csrfToken).send({ allowInboundApps: false });
  expect(off.status).toBe(200);
  expect(off.body.settings).toMatchObject({ allowInboundApps: false, inboundFileMaxMb: 2 });
  baileys.downloadMediaMessage.mockClear();
  const blocked = await receive(org, { ...doc('app-release.apk', 'application/vnd.android.package-archive'), message: { documentMessage: { fileName: 'app-release.apk', mimetype: 'application/vnd.android.package-archive', caption: 'Te paso la versión nueva' } } });
  expect(blocked.contentType).toBe('document-failed');
  expect(blocked.attachment).toBeNull();
  expect(blocked.content).toMatch(/^Te paso la versión nueva\n\n📎 «app-release\.apk» no se guardó: es una aplicación Android/);
  expect(blocked.content).toMatch(/Configuración/);
  expect(baileys.downloadMediaMessage).not.toHaveBeenCalled(); // ni siquiera se baja
  // Otra empresa no se ve afectada.
  const other = await createOrganization(prisma, { slug: `files-apk-b-${Date.now()}` });
  expect((await receive(other, doc('app.apk', 'application/octet-stream'))).contentType).toBe('document');
});

test('lo ejecutable no se guarda nunca y lo demasiado grande no se baja a memoria', async () => {
  const org = await createOrganization(prisma, { slug: `files-bad-${Date.now()}` });
  const exe = await receive(org, doc('instalador.exe', 'application/x-msdownload'));
  expect(exe.contentType).toBe('document-failed');
  expect(exe.content).toBe('📎 «instalador.exe» no se guardó: por seguridad no se reciben archivos de este tipo. Sigue disponible en el teléfono.');
  const html = await receive(org, doc('pagina.html', 'text/html'));
  expect(html.attachment).toBeNull();
  const unknown = await receive(org, doc('datos', 'application/octet-stream'));
  expect(unknown.attachment).toBeNull();
  expect(baileys.downloadMediaMessage).not.toHaveBeenCalled();

  // Tamaño declarado por WhatsApp por encima del tope (2 MB en esta prueba): no se descarga.
  const huge = await receive(org, doc('backup-completo.zip', 'application/zip', { fileLength: 50 * 1024 * 1024 }));
  expect(huge.contentType).toBe('document-failed');
  expect(huge.content).toBe('📎 «backup-completo.zip» (50 MB) no se guardó: supera el máximo de 2,0 MB para este tipo de archivo. Sigue disponible en el teléfono.');
  expect(baileys.downloadMediaMessage).not.toHaveBeenCalled();
  // Sin tamaño declarado, se controla al terminar de bajar.
  baileys.downloadMediaMessage.mockResolvedValue(Buffer.alloc(3 * 1024 * 1024));
  const sneaky = await receive(org, doc('sin-tamano.zip', 'application/zip'));
  expect(sneaky.attachment).toBeNull();
  expect(sneaky.content).toMatch(/supera el máximo/);
});

test('lo de siempre no cambia: un PDF se guarda igual, una descarga caída sigue como falla genérica y nada de esto se puede subir desde el panel', async () => {
  const org = await createOrganization(prisma, { slug: `files-pdf-${Date.now()}` });
  const pdf = await receive(org, doc('factura.pdf', 'application/pdf', { fileLength: 300 * 1024 * 1024 }));
  expect(pdf.contentType).toBe('document');
  expect(pdf.attachment).toMatchObject({ fileName: 'factura.pdf', mimeType: 'application/pdf' });
  baileys.downloadMediaMessage.mockRejectedValue(new Error('media key expired'));
  const broken = await receive(org, doc('roto.zip', 'application/zip'));
  expect(broken).toMatchObject({ contentType: 'document-failed', content: '📄 Documento' });

  expect(isAllowedMimeType('application/zip')).toBe(false);
  expect(isAllowedMimeType('application/vnd.android.package-archive')).toBe(false);
  expect(inboundPolicy('application/zip', 'a.zip')).toMatchObject({ ok: true, kind: 'archive' });
  expect(inboundPolicy('application/x-sh', 'a.sh')).toEqual({ ok: false, reason: 'type' });
});
