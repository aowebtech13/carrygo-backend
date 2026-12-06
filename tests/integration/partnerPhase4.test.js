/* eslint-disable prettier/prettier */
/**
 * Partner programme, Phase 4: paying for deliveries through CarryGo, commission,
 * refunds, cash-job fees, partner earnings ledger, bank accounts and payouts.
 *   npx jest tests/integration/partnerPhase4.test.js
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';
process.env.MONGODB_URL = process.env.MONGODB_URL || 'mongodb://127.0.0.1/unused';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_partner';

jest.mock('../../src/services/otp.service', () => ({
  sendOtp: jest.fn().mockResolvedValue('sent'),
  verifyOtp: jest.fn().mockImplementation(async (phone, otp) => {
    if (otp !== '123456') {
      const ApiError = jest.requireActual('../../src/utils/ApiError');
      throw new ApiError(400, 'Invalid OTP');
    }
    return true;
  }),
  sendSmsWithKudi: jest.fn().mockResolvedValue(true),
}));

const {
  User, Rider, PartnerAsset, PartnerPayment, ApprovalRequest, DeliveryMessage, DeliveryJob, DeliveryPayment, PartnerLedger, PartnerPayout,
} = require('../../src/models');
const common = require('../../src/services/partnerCommon.service');
const partnerService = require('../../src/services/partner.service');
const assetService = require('../../src/services/partnerAsset.service');
const paymentService = require('../../src/services/partnerPayment.service');
const adminService = require('../../src/services/partnerAdmin.service');
const delivery = require('../../src/services/partnerDelivery.service');
const earnings = require('../../src/services/partnerEarnings.service');

let mongo;
const admin = { id: new mongoose.Types.ObjectId().toString(), userType: 'admin' };
let seq = 0;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { useNewUrlParser: true, useUnifiedTopology: true });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  jest.spyOn(common, 'uploadFile').mockImplementation(async () => `https://files.test/${crypto.randomBytes(4).toString('hex')}`);
  jest.spyOn(common.paystack, 'initialize').mockImplementation(async ({ reference }) => ({ authorization_url: `https://checkout.paystack.test/${reference}`, reference }));
  jest.spyOn(common.paystack, 'verify').mockRejectedValue(new Error('network disabled in tests'));
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
});

// ------------------------------------------------------------------ helpers

const registerPartner = async () => {
  seq += 1;
  return partnerService.register({
    firstName: 'Bolu', lastName: 'Olla', gender: 'male',
    businessName: `Bolu Logistics ${seq}`, businessAddress: '12 Admiralty Way, Lekki', areaOfOperation: 'island',
    email: `p3partner${seq}@example.com`,
    whatsappPhone: `0806000${String(seq).padStart(4, '0')}`,
    callPhone: `0806100${String(seq).padStart(4, '0')}`,
    otp: '123456',
  });
};

const approvedBike = async (existingPartnerId) => {
  const partnerId = existingPartnerId || (await registerPartner()).partnerId;
  const { reference } = await paymentService.initialize(partnerId, { purpose: existingPartnerId ? 'asset_addition' : 'registration', assetType: 'motorcycle', quantity: 1 });
  const payment = await PartnerPayment.findOne({ reference });
  await paymentService.confirmFromPaystack({ reference, status: 'success', amount: Math.round(payment.amount * 100), currency: 'NGN', channel: 'card', paid_at: new Date().toISOString() }, 'test');
  seq += 1;
  const asset = await assetService.createAsset(partnerId, { assetType: 'motorcycle', plateNumber: `EPE-${seq}11-QA`, chassisNumber: `CH-P3-${seq}`, engineNumber: `EN-P3-${seq}`, brand: 'Qlink', colour: 'Red' });
  const settings = await common.getSettings();
  // eslint-disable-next-line no-restricted-syntax
  for (const d of settings.requiredDocuments) await assetService.uploadDocument(partnerId, asset.id, d.type, { path: '' }); // eslint-disable-line no-await-in-loop
  const request = await ApprovalRequest.findOne({ type: 'asset', targetId: asset.id, status: 'pending' });
  await adminService.decide(request.id, admin, 'approve');
  return { partnerId, asset: await PartnerAsset.findById(asset.id) };
};

const makeRider = async (partnerId, firstName = 'Tunde') => {
  seq += 1;
  const user = await User.create({ firstName, lastName: 'Bakare', email: `p3rider${seq}@example.com`, phone: `0809${String(seq).padStart(7, '0')}`, userType: 'rider', status: 'approved' });
  await Rider.create({ userId: user.id, partnerId, partnerStatus: 'active' });
  return user;
};

const requestBody = { phone: '+2348021234567', otp: '123456', name: 'Kemi', pickup: 'Ajah market', dropoff: 'Lekki Phase 1', description: 'A small box of shoes' };


afterEach(() => {
  // Phase 4 spies are set per test; drop them so call counts don't leak between tests
  ['refund', 'listBanks', 'resolveAccount', 'isValidSignature'].forEach((k) => {
    if (common.paystack[k].mockRestore) common.paystack[k].mockRestore();
  });
});

// ------------------------------------------------------------------ helpers (Phase 4)

/** A bike with a rider, a customer request and an agreed price. */
const agreedJob = async (price = 5000) => {
  const { partnerId, asset } = await approvedBike();
  const rider = await makeRider(partnerId);
  await assetService.assignRider(partnerId, asset.id, rider.id);
  const { requestId, token } = await delivery.createRequest(asset.shortCode, requestBody);
  await delivery.makeOffer(await delivery.loadForCustomer(requestId, token), 'customer', null, price);
  const t = await delivery.agree(await delivery.loadForPartner(partnerId, requestId), 'partner', partnerId);
  return { partnerId, asset, rider, requestId, token, jobId: t.job.id };
};
const asCustomer = (ctx) => delivery.loadForCustomer(ctx.requestId, ctx.token);
const txnFor = (payment, extra = {}) => ({ reference: payment.reference, status: 'success', amount: Math.round(payment.amount * 100), currency: 'NGN', channel: 'card', paid_at: new Date().toISOString(), ...extra });
const pay = async (ctx) => {
  const { reference } = await delivery.customerPay(await asCustomer(ctx));
  const payment = await DeliveryPayment.findOne({ reference });
  await earnings.confirmDeliveryPayment(txnFor(payment), 'test');
  return payment;
};
const run = async (ctx, ...statuses) => {
  // eslint-disable-next-line no-restricted-syntax
  for (const s of statuses) {
    // eslint-disable-next-line no-await-in-loop
    if (s === 'accepted') await delivery.confirmJob(ctx.partnerId, ctx.jobId);
    // eslint-disable-next-line no-await-in-loop
    else await delivery.partnerJobStatus(ctx.partnerId, ctx.jobId, s, s === 'cancelled' ? 'No rider free' : undefined);
  }
};

// ------------------------------------------------------------------ tests

describe('paying through CarryGo', () => {
  test('checkout is created once, the amount is checked, and a paid job earns the partner its share on delivery', async () => {
    const ctx = await agreedJob(5000);
    const first = await delivery.customerPay(await asCustomer(ctx));
    expect(first.authorizationUrl).toMatch(/^https:\/\/checkout\.paystack\.test\//);
    const again = await delivery.customerPay(await asCustomer(ctx));
    expect(again.reference).toBe(first.reference); // resumes the open checkout
    expect(common.paystack.initialize).toHaveBeenCalledWith(expect.objectContaining({ amountNaira: 5000, email: '08021234567@customers.carrygo.org' }));
    expect((await DeliveryJob.findById(ctx.jobId)).paymentStatus).toBe('pending');

    const payment = await DeliveryPayment.findOne({ reference: first.reference });
    await earnings.confirmDeliveryPayment(txnFor(payment, { amount: 100 }), 'test'); // wrong amount
    expect((await DeliveryJob.findById(ctx.jobId)).paymentStatus).toBe('pending');

    await earnings.confirmDeliveryPayment(txnFor(payment), 'webhook');
    await earnings.confirmDeliveryPayment(txnFor(payment), 'reconcile'); // repeat is harmless
    const job = await DeliveryJob.findById(ctx.jobId);
    expect(job).toMatchObject({ paymentMethod: 'carrygo', paymentStatus: 'paid', commissionRate: 10, commission: 500 });
    expect(await DeliveryMessage.countDocuments({ requestId: ctx.requestId, body: /Paid ₦5,000 through CarryGo/ })).toBe(1);
    await expect(delivery.customerPay(await asCustomer(ctx))).rejects.toThrow(/already paid/);

    // customer and rider see it's paid; partner sees their share
    expect((await delivery.viewThread(await asCustomer(ctx), 'customer')).job).toMatchObject({ paymentStatus: 'paid' });
    expect((await delivery.viewThread(await delivery.loadForPartner(ctx.partnerId, ctx.requestId), 'partner')).job).toMatchObject({ partnerShare: 4500, commission: 500 });

    expect(await earnings.balanceOf(ctx.partnerId)).toBe(0); // nothing until delivered
    expect((await earnings.earningsFor(ctx.partnerId)).upcoming).toBe(4500);
    await run(ctx, 'accepted', 'picked_up', 'delivered');
    expect(await earnings.balanceOf(ctx.partnerId)).toBe(4500);
    await earnings.settleJob(await DeliveryJob.findById(ctx.jobId)); // settling twice doesn't double-pay
    const summary = await earnings.earningsFor(ctx.partnerId);
    expect(summary).toMatchObject({ balance: 4500, upcoming: 0, totals: { earned: 4500, cashFees: 0, paidOut: 0 } });
    expect(summary.entries.results).toHaveLength(1);
    expect((await delivery.partnerStats(ctx.partnerId)).balance).toBe(4500);
  });

  test('coming back from checkout asks Paystack straight away; the webhook also confirms', async () => {
    const ctx = await agreedJob(3000);
    const { reference } = await delivery.customerPay(await asCustomer(ctx));
    const payment = await DeliveryPayment.findOne({ reference });
    common.paystack.verify.mockResolvedValueOnce(txnFor(payment));
    const thread = await delivery.customerPaymentCheck(await asCustomer(ctx), reference);
    expect(thread.job.paymentStatus).toBe('paid');

    // webhook path (signature checked by the partner payment service)
    const ctx2 = await agreedJob(2000);
    const r2 = await delivery.customerPay(await asCustomer(ctx2));
    const p2 = await DeliveryPayment.findOne({ reference: r2.reference });
    jest.spyOn(common.paystack, 'isValidSignature').mockReturnValue(true);
    await paymentService.handleWebhook('raw', 'sig', { event: 'charge.success', data: txnFor(p2) });
    expect((await DeliveryJob.findById(ctx2.jobId)).paymentStatus).toBe('paid');
  });

  test('cancelled or finished jobs can’t be paid; stale checkouts are closed', async () => {
    const ctx = await agreedJob();
    await delivery.customerPay(await asCustomer(ctx));
    await DeliveryPayment.collection.updateMany({}, { $set: { createdAt: new Date(Date.now() - 49 * 3600 * 1000) } }); // bypass timestamps
    const result = await earnings.reconcilePending();
    expect(result.expired).toBe(1);
    expect((await DeliveryPayment.findOne({})).status).toBe('abandoned');
    expect((await DeliveryJob.findById(ctx.jobId)).paymentStatus).toBe('not_applicable');

    await run(ctx, 'cancelled');
    await expect(delivery.customerPay(await asCustomer(ctx))).rejects.toThrow(/cancelled/);
  });
});

describe('refunds', () => {
  test('a paid job cancelled before pickup is refunded in full automatically', async () => {
    jest.spyOn(common.paystack, 'refund').mockResolvedValue({ status: 'pending' });
    const ctx = await agreedJob(4000);
    await pay(ctx);
    await run(ctx, 'accepted');
    await delivery.customerCancel(await asCustomer(ctx));
    expect(common.paystack.refund).toHaveBeenCalledWith(expect.stringMatching(/^CGD-/), undefined);
    const job = await DeliveryJob.findById(ctx.jobId);
    expect(job).toMatchObject({ status: 'cancelled', paymentStatus: 'refunded' });
    expect((await DeliveryPayment.findById(job.paymentId)).refund).toMatchObject({ status: 'processed', amount: 4000, by: 'system' });
    expect(await earnings.balanceOf(ctx.partnerId)).toBe(0);
  });

  test('after pickup CarryGo decides: no automatic refund; an admin refund takes back the partner’s share', async () => {
    jest.spyOn(common.paystack, 'refund').mockResolvedValue({ status: 'pending' });
    const ctx = await agreedJob(6000);
    await pay(ctx);
    await run(ctx, 'accepted', 'picked_up', 'delivered');
    expect(await earnings.balanceOf(ctx.partnerId)).toBe(5400);

    await expect(delivery.adminRefund(admin, ctx.requestId, { amount: 9000, reason: 'Damaged' })).rejects.toThrow(/Refund between/);
    const thread = await delivery.adminRefund(admin, ctx.requestId, { amount: 2000, reason: 'Box arrived damaged' });
    expect(common.paystack.refund).toHaveBeenCalledWith(expect.any(String), 2000);
    expect(thread.job.payment.refund).toMatchObject({ status: 'processed', amount: 2000 });
    expect(thread.job.paymentStatus).toBe('paid'); // partial refund
    expect(await earnings.balanceOf(ctx.partnerId)).toBe(3400);
    await expect(delivery.adminRefund(admin, ctx.requestId, { reason: 'again' })).rejects.toThrow(/already refunded/);
  });

  test('a failed Paystack refund is recorded and can be retried', async () => {
    jest.spyOn(common.paystack, 'refund').mockRejectedValueOnce(Object.assign(new Error('x'), { response: { data: { message: 'Insufficient balance' } } }));
    const ctx = await agreedJob(3000);
    await pay(ctx);
    await run(ctx, 'accepted', 'picked_up', 'cancelled'); // after pickup: no automatic refund
    expect(common.paystack.refund).not.toHaveBeenCalled();
    await expect(delivery.adminRefund(admin, ctx.requestId, { reason: 'Rider crashed' })).rejects.toThrow(/Insufficient balance/);
    const job = await DeliveryJob.findById(ctx.jobId);
    expect((await DeliveryPayment.findById(job.paymentId)).refund).toMatchObject({ status: 'failed', error: 'Insufficient balance' });
    common.paystack.refund.mockResolvedValueOnce({ status: 'pending' });
    const thread = await delivery.adminRefund(admin, ctx.requestId, { reason: 'Rider crashed' });
    expect(thread.job.paymentStatus).toBe('refunded');
  });
});

describe('cash jobs', () => {
  test('the flat cash fee is charged on delivery, and undone if the customer paid online after all', async () => {
    const settings = await common.getSettings();
    settings.cashJobFee = 200;
    await settings.save();
    const ctx = await agreedJob(3000);
    expect((await DeliveryJob.findById(ctx.jobId)).cashFee).toBe(200);
    const { reference } = await delivery.customerPay(await asCustomer(ctx)); // started, not finished
    await run(ctx, 'accepted', 'picked_up', 'delivered');
    expect(await earnings.balanceOf(ctx.partnerId)).toBe(-200); // owes CarryGo

    const payment = await DeliveryPayment.findOne({ reference });
    await earnings.confirmDeliveryPayment(txnFor(payment), 'reconcile'); // the payment lands late
    expect(await earnings.balanceOf(ctx.partnerId)).toBe(2700); // 3000 - 300 commission, fee undone
    expect(await PartnerLedger.countDocuments({ partnerId: ctx.partnerId })).toBe(3);
  });

  test('no fee by default', async () => {
    const ctx = await agreedJob(3000);
    await run(ctx, 'accepted', 'picked_up', 'delivered');
    expect(await PartnerLedger.countDocuments({})).toBe(0);
  });
});

describe('bank accounts and payouts', () => {
  beforeEach(() => {
    jest.spyOn(common.paystack, 'listBanks').mockResolvedValue([{ name: 'Access Bank', code: '044' }, { name: 'GTBank', code: '058' }]);
    jest.spyOn(common.paystack, 'resolveAccount').mockImplementation(async (number) => {
      if (number === '0000000000') throw new Error('not found');
      return { account_number: number, account_name: 'BOLU LOGISTICS LTD' };
    });
  });

  test('partners save a bank account checked with Paystack', async () => {
    const { partnerId } = await registerPartner();
    await expect(earnings.saveBank(partnerId, { bankCode: '999', accountNumber: '0123456789' })).rejects.toThrow(/Choose your bank/);
    await expect(earnings.saveBank(partnerId, { bankCode: '044', accountNumber: '0000000000' })).rejects.toThrow(/couldn’t find that account/);
    const bank = await earnings.saveBank(partnerId, { bankCode: '058', accountNumber: '0123456789' });
    expect(bank).toMatchObject({ bankName: 'GTBank', accountName: 'BOLU LOGISTICS LTD', accountNumber: '0123456789' });
    expect((await earnings.earningsFor(partnerId)).bank.bankName).toBe('GTBank');
  });

  test('CarryGo sees who it owes, records payouts, and can’t pay out more than is owed', async () => {
    const ctx = await agreedJob(10000);
    await earnings.saveBank(ctx.partnerId, { bankCode: '044', accountNumber: '0123456789' });
    await pay(ctx);
    await run(ctx, 'accepted', 'picked_up', 'delivered');

    let list = await earnings.listBalances({ view: 'owed' });
    expect(list.results).toEqual([expect.objectContaining({ partnerId: ctx.partnerId, balance: 9000, bank: expect.objectContaining({ bankName: 'Access Bank' }) })]);
    expect(list.totalOwed).toBe(9000);

    await expect(earnings.recordPayout(admin, ctx.partnerId, { amount: 9500, reference: 'TRF-1' })).rejects.toThrow(/more than/);
    const payout = await earnings.recordPayout(admin, ctx.partnerId, { amount: 6000, reference: 'TRF-001', note: 'Weekly payout' });
    expect(payout.bank).toMatchObject({ bankName: 'Access Bank', accountName: 'BOLU LOGISTICS LTD' });
    expect(await earnings.balanceOf(ctx.partnerId)).toBe(3000);
    const ledger = await earnings.partnerLedgerForAdmin(ctx.partnerId, {});
    expect(ledger).toMatchObject({ balance: 3000, totals: { earned: 9000, paidOut: 6000 } });
    expect(ledger.payouts).toHaveLength(1);

    await earnings.recordPayout(admin, ctx.partnerId, { amount: 3000, reference: 'TRF-002' });
    list = await earnings.listBalances({ view: 'owed' });
    expect(list.results).toHaveLength(0);
    expect(await PartnerPayout.countDocuments({ partnerId: ctx.partnerId })).toBe(2);
  });
});
