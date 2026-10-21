jest.mock('../src/lib/prisma', () => ({ prisma: {
  waOfficialAccount: { findUnique: jest.fn(), findFirst: jest.fn(), create: jest.fn(), update: jest.fn() },
  waOfficialCampaign: { findUnique: jest.fn(), updateMany: jest.fn(), update: jest.fn() },
  waOfficialTemplate: { findUnique: jest.fn() },
  waOfficialMessage: { findFirst: jest.fn(), update: jest.fn(), count: jest.fn(), updateMany: jest.fn() },
  waOptIn: { findUnique: jest.fn() },
  $transaction: jest.fn(),
} }));
jest.mock('../src/lib/realtime', () => ({ emitToOrg: jest.fn() }));
jest.mock('../src/lib/wallet', () => ({ chargeOfficialMessage: jest.fn(), failOfficialMessage: jest.fn() }));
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
