jest.mock('../src/lib/prisma', () => ({ prisma: { $transaction: jest.fn() } }));
jest.mock('../src/lib/realtime', () => ({ emitToOrg: jest.fn() }));
const { prisma } = require('../src/lib/prisma');
const wallet = require('../src/lib/wallet');
let tx;
beforeEach(() => {
  jest.resetAllMocks();
  tx = { walletTopup: { updateMany: jest.fn(), findUnique: jest.fn() }, organization: { update: jest.fn(), updateMany: jest.fn(), findUnique: jest.fn() }, walletTransaction: { create: jest.fn() }, waOfficialMessage: { updateMany: jest.fn(), findUnique: jest.fn() }, waOfficialCampaign: { update: jest.fn() } };
  prisma.$transaction.mockImplementation(fn => fn(tx));
});
test('paid topup and credit use the same transaction and stored amount', async () => {
  tx.walletTopup.updateMany.mockResolvedValue({ count: 1 });
  tx.walletTopup.findUnique.mockResolvedValue({ id: 't', organizationId: 'org', amount: 10000 });
  tx.organization.update.mockResolvedValue({ walletBalance: 12000 });
  await wallet.activateTopup({ id: 't', organizationId: 'org', amount: 99999 });
  expect(tx.organization.update).toHaveBeenCalledWith(expect.objectContaining({ data: { walletBalance: { increment: 10000 } } }));
  expect(tx.walletTransaction.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ reference: 't', amount: 10000 }) }));
});
test('duplicate paid webhook cannot credit again', async () => {
  tx.walletTopup.updateMany.mockResolvedValue({ count: 0 });
  tx.walletTopup.findUnique.mockResolvedValue({ id: 't' });
  await wallet.activateTopup({ id: 't' });
  expect(tx.organization.update).not.toHaveBeenCalled();
  expect(tx.walletTransaction.create).not.toHaveBeenCalled();
});
test('message claim and insufficient balance throw inside a single transaction', async () => {
  tx.waOfficialMessage.updateMany.mockResolvedValue({ count: 1 });
  tx.organization.updateMany.mockResolvedValue({ count: 0 });
  await expect(wallet.chargeOfficialMessage({ id: 'c', organizationId: 'org', unitPrice: 1080 }, { id: 'm' })).rejects.toMatchObject({ code: 'WALLET_INSUFFICIENT_BALANCE' });
  expect(tx.walletTransaction.create).not.toHaveBeenCalled();
});
test('a claimed message cannot be charged again', async () => {
  tx.waOfficialMessage.updateMany.mockResolvedValue({ count: 0 });
  expect(await wallet.chargeOfficialMessage({ id: 'c', organizationId: 'org', unitPrice: 1080 }, { id: 'm' })).toBeNull();
  expect(tx.organization.updateMany).not.toHaveBeenCalled();
});
test('duplicate failure notification cannot refund twice', async () => {
  tx.waOfficialMessage.findUnique.mockResolvedValue({ id: 'm', status: 'FAILED', costCharged: 0 });
  await wallet.failOfficialMessage('m', 'error');
  expect(tx.organization.update).not.toHaveBeenCalled();
});
