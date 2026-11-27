jest.mock('../src/lib/prisma', () => ({ prisma: {
  waOfficialAccount: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  waOfficialCampaign: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  waOfficialTemplate: { findUnique: jest.fn() },
  waOfficialMessage: { findFirst: jest.fn(), update: jest.fn(), count: jest.fn(), updateMany: jest.fn() },
  waOptIn: { findUnique: jest.fn() },
  $transaction: jest.fn(),
} }));
jest.mock('../src/lib/realtime', () => ({ emitToOrg: jest.fn() }));
jest.mock('../src/lib/wallet', () => ({ chargeOfficialMessage: jest.fn(), failOfficialMessage: jest.fn(), requeueOfficialMessage: jest.fn() }));
const { prisma } = require('../src/lib/prisma');
const wallet = require('../src/lib/wallet');
const wa = require('../src/lib/waOfficial');
const crypto = require('crypto');
beforeEach(() => { jest.resetAllMocks(); process.env.WA_META_APP_SECRET = 'test-secret'; global.fetch = jest.fn(); });
afterAll(() => { delete process.env.WA_META_APP_SECRET; });
const response = (data, ok = true) => ({ ok, status: ok ? 200 : 400, json: async () => data });
test('connect refuses a number already owned by another organization', async () => {
  fetch.mockResolvedValue(response({ data: [{ id: '123', display_phone_number: '+595' }] }));
  prisma.waOfficialAccount.findUnique.mockResolvedValue({ id: 'old', organizationId: 'other' });
  await expect(wa.onboardAccount('org', { wabaId: '456', phoneNumberId: '123', accessToken: 'fake' })).rejects.toThrow('otra empresa');
  expect(prisma.waOfficialAccount.update).not.toHaveBeenCalled();
});
test('failed webhook subscription never persists a connected account', async () => {
  fetch.mockResolvedValueOnce(response({ data: [{ id: '123' }] })).mockResolvedValueOnce(response({ is_on_biz_app: true })).mockResolvedValueOnce(response({ error: { message: 'Subscription denied' } }, false));
  prisma.waOfficialAccount.findUnique.mockResolvedValue(null);
  await expect(wa.onboardAccount('org', { wabaId: '456', phoneNumberId: '123', accessToken: 'fake' })).rejects.toThrow('Subscription denied');
  expect(prisma.waOfficialAccount.create).not.toHaveBeenCalled();
});
test('ambiguous numbers do not silently select the first one', async () => {
  fetch.mockResolvedValue(response({ data: [{ id: '123' }, { id: '124' }] }));
  await expect(wa.onboardAccount('org', { wabaId: '456', accessToken: 'fake' })).rejects.toThrow('Seleccioná');
});
test('webhook requires the exact body signature', () => {
  const body = Buffer.from('{"entry":[]}');
  const signature = 'sha256=' + crypto.createHmac('sha256', 'test-secret').update(body).digest('hex');
  expect(wa.verifySignature(body, signature)).toBe(true);
  expect(wa.verifySignature(Buffer.from('{}'), signature)).toBe(false);
  expect(wa.verifySignature(body, undefined)).toBe(false);
});
test('out-of-order delivered event cannot downgrade a read message', async () => {
  prisma.waOfficialMessage.findFirst.mockResolvedValue({ id: 'm', status: 'READ' });
  await wa.handleWebhookEvent({ entry: [{ changes: [{ value: { statuses: [{ id: 'meta', status: 'delivered' }] } }] }] });
  expect(prisma.waOfficialMessage.updateMany).not.toHaveBeenCalled();
});
test('insufficient balance pauses without discarding the next recipient', async () => {
  prisma.waOfficialCampaign.findUnique.mockResolvedValue({ id: 'c', status: 'DRAFT', organizationId: 'org', accountId: 'a', templateId: 't' });
  prisma.waOfficialCampaign.updateMany.mockResolvedValue({ count: 1 });
  prisma.waOfficialAccount.findUnique.mockResolvedValue({ id: 'a', accessToken: 'fake' });
  prisma.waOfficialTemplate.findUnique.mockResolvedValue({ id: 't', status: 'APPROVED', bodyText: 'Hola', components: [] });
  prisma.waOfficialMessage.findFirst.mockResolvedValue({ id: 'm', phone: '595981123456' });
  prisma.waOptIn.findUnique.mockResolvedValue({ status: 'OPTED_IN' });
  prisma.waOfficialMessage.count.mockResolvedValue(1);
  wallet.chargeOfficialMessage.mockRejectedValue(new Error('Sin saldo'));
  await wa.runCampaign('c');
  expect(prisma.waOfficialCampaign.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'PAUSED' } }));
  expect(prisma.waOfficialMessage.update).not.toHaveBeenCalled();
});

test('coexistence onboarding fails closed if Meta does not confirm business app', async () => {
  fetch.mockResolvedValueOnce(response({ data: [{ id: '123' }] })).mockResolvedValueOnce(response({ is_on_biz_app: false }));
  await expect(wa.onboardAccount('org', { wabaId: '456', phoneNumberId: '123', accessToken: 'fake', coexistence: true })).rejects.toThrow('coexistencia');
  expect(prisma.waOfficialAccount.create).not.toHaveBeenCalled();
});

// ---- Activación del número (error #133010 "Account not registered") ----
const campaignSetup = (account) => {
  prisma.waOfficialCampaign.findUnique.mockResolvedValue({ id: 'c', status: 'DRAFT', organizationId: 'org', accountId: 'a', templateId: 't' });
  prisma.waOfficialCampaign.updateMany.mockResolvedValue({ count: 1 });
  prisma.waOfficialAccount.findUnique.mockResolvedValue({ id: 'a', accessToken: 'fake', phoneNumberId: '123', ...account });
  prisma.waOfficialTemplate.findUnique.mockResolvedValue({ id: 't', name: 'aviso', status: 'APPROVED', bodyText: 'Hola', components: [] });
  prisma.waOfficialMessage.findFirst.mockResolvedValue({ id: 'm', phone: '595981123456', variables: [] });
  prisma.waOptIn.findUnique.mockResolvedValue({ status: 'OPTED_IN' });
  prisma.waOfficialMessage.count.mockResolvedValue(1);
};

test('número sin activar: la campaña no arranca ni gasta destinatarios', async () => {
  campaignSetup({ platformType: 'NOT_APPLICABLE', isCoexistence: false });
  await wa.runCampaign('c');
  expect(prisma.waOfficialCampaign.updateMany).not.toHaveBeenCalled();
  expect(wallet.chargeOfficialMessage).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test('si Meta responde 133010 en pleno envío: devuelve el cobro, deja el mensaje en cola y pausa', async () => {
  campaignSetup({ platformType: 'CLOUD_API', isCoexistence: false });
  wallet.chargeOfficialMessage.mockResolvedValue({ charged: 100 });
  fetch.mockResolvedValue(response({ error: { code: 133010, message: 'Account not registered' } }, false));
  await wa.runCampaign('c');
  expect(wallet.requeueOfficialMessage).toHaveBeenCalledWith('m');
  expect(wallet.failOfficialMessage).not.toHaveBeenCalled();
  expect(prisma.waOfficialCampaign.update).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'PAUSED' } }));
  expect(prisma.waOfficialAccount.update).toHaveBeenCalledWith(expect.objectContaining({ data: { platformType: 'NOT_APPLICABLE' } }));
  expect(fetch).toHaveBeenCalledTimes(1);
});

test('activar sin PIN: Niro genera uno, lo guarda y deja de pedir la activación', async () => {
  prisma.waOfficialAccount.findFirst.mockResolvedValue({ id: 'a', organizationId: 'org', wabaId: '456', phoneNumberId: '123', accessToken: 'fake', platformType: 'NOT_APPLICABLE', isCoexistence: false });
  fetch
    .mockResolvedValueOnce(response({ success: true }))
    .mockResolvedValueOnce(response({ display_phone_number: '+595', platform_type: 'CLOUD_API' }))
    .mockResolvedValueOnce(response({ data: [] }));
  prisma.waOfficialAccount.update.mockImplementation(async ({ data }) => ({ id: 'a', phoneNumberId: '123', isCoexistence: false, ...data }));
  const account = await wa.registerPhone('org');
  const [url, init] = fetch.mock.calls[0];
  expect(url).toMatch(/\/123\/register$/);
  const sentPin = JSON.parse(init.body).pin;
  expect(sentPin).toMatch(/^\d{6}$/);
  expect(prisma.waOfficialAccount.update).toHaveBeenCalledWith({ where: { id: 'a' }, data: { registrationPin: sentPin } });
  expect(wa.needsRegistration(account)).toBe(false);
  expect(wa.sanitizeAccount({ ...account, registrationPin: sentPin }).registrationPin).toBeUndefined();
});

test('si el número ya tenía otro PIN, se pide ese; con el PIN del cliente se activa', async () => {
  prisma.waOfficialAccount.findFirst.mockResolvedValue({ id: 'a', phoneNumberId: '123', accessToken: 'fake', platformType: 'NOT_APPLICABLE' });
  await expect(wa.registerPhone('org', '12a')).rejects.toThrow('6 números');
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValue(response({ error: { code: 133005, message: 'Two step verification PIN Mismatch' } }, false));
  await expect(wa.registerPhone('org')).rejects.toMatchObject({ pinRequired: true });
  await expect(wa.registerPhone('org', '000000')).rejects.toThrow('El PIN no coincide');
});

test('al conectar un número nuevo se activa solo', async () => {
  prisma.waOfficialAccount.findUnique.mockResolvedValue(null);
  prisma.waOfficialAccount.create.mockResolvedValue({ id: 'a', organizationId: 'org', wabaId: '456', phoneNumberId: '123', accessToken: 'fake', platformType: 'NOT_APPLICABLE', isCoexistence: false, status: 'connected' });
  prisma.waOfficialAccount.findFirst.mockResolvedValue({ id: 'a', organizationId: 'org', wabaId: '456', phoneNumberId: '123', accessToken: 'fake', platformType: 'NOT_APPLICABLE', isCoexistence: false });
  prisma.waOfficialAccount.update.mockImplementation(async ({ data }) => ({ id: 'a', phoneNumberId: '123', isCoexistence: false, platformType: 'NOT_APPLICABLE', ...data }));
  fetch
    .mockResolvedValueOnce(response({ data: [{ id: '123', display_phone_number: '+595' }] }))
    .mockResolvedValueOnce(response({ is_on_biz_app: false, platform_type: 'NOT_APPLICABLE' }))
    .mockResolvedValueOnce(response({ success: true }))
    .mockResolvedValueOnce(response({ success: true }))
    .mockResolvedValueOnce(response({ display_phone_number: '+595', platform_type: 'CLOUD_API' }))
    .mockResolvedValueOnce(response({ data: [] }));
  const account = await wa.onboardAccount('org', { wabaId: '456', phoneNumberId: '123', accessToken: 'fake' });
  expect(fetch.mock.calls.some(([url]) => /\/123\/register$/.test(url))).toBe(true);
  expect(wa.needsRegistration(account)).toBe(false);
});

test('needsRegistration: solo para números vinculados que no están en la Cloud API', () => {
  expect(wa.needsRegistration({ platformType: 'NOT_APPLICABLE' })).toBe(true);
  expect(wa.needsRegistration({ platformType: 'CLOUD_API' })).toBe(false);
  expect(wa.needsRegistration({ platformType: 'NOT_APPLICABLE', isCoexistence: true })).toBe(false);
  expect(wa.needsRegistration({ platformType: null })).toBe(false);
});
