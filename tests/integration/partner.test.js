/* eslint-disable prettier/prettier */
/**
 * Partner programme, Phase 1. Runs against an in-memory MongoDB:
 *   npx jest tests/integration/partner.test.js
 */
const crypto = require('crypto');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';
process.env.MONGODB_URL = process.env.MONGODB_URL || 'mongodb://127.0.0.1/unused';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_partner';

jest.mock('../../src/services/otp.service', () => ({
  verifyOtp: jest.fn().mockResolvedValue(true),
  sendSmsWithKudi: jest.fn().mockResolvedValue(true),
}));

const { DSO, PartnerAsset, PartnerPayment, AssetSlot, ApprovalRequest, PartnerLicence, PartnerAuditLog } = require('../../src/models');
const common = require('../../src/services/partnerCommon.service');
const partnerService = require('../../src/services/partner.service');
const assetService = require('../../src/services/partnerAsset.service');
const paymentService = require('../../src/services/partnerPayment.service');
const adminService = require('../../src/services/partnerAdmin.service');
const licenceService = require('../../src/services/partnerLicence.service');
const cronService = require('../../src/services/partnerCron.service');
const { requirePartner } = require('../../src/middlewares/partnerAuth');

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
  // jest.config has restoreMocks: true, so stubs are re-applied for every test
  jest.spyOn(common, 'uploadFile').mockImplementation(async () => `https://files.test/${crypto.randomBytes(4).toString('hex')}`);
  jest.spyOn(common.paystack, 'initialize').mockImplementation(async ({ reference }) => ({ authorization_url: `https://checkout.paystack.test/${reference}`, reference }));
  jest.spyOn(common.paystack, 'verify').mockRejectedValue(new Error('network disabled in tests'));
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
});

// ------------------------------------------------------------------ helpers

const registerPartner = async () => {
  seq += 1;
  return partnerService.register({
    firstName: 'Bolu',
    lastName: 'Olla',
    gender: 'male',
    businessName: `Bolu Logistics ${seq}`,
    businessAddress: '12 Admiralty Way, Lekki',
    areaOfOperation: 'island',
    email: `partner${seq}@example.com`,
    whatsappPhone: `0803000${String(seq).padStart(4, '0')}`,
    callPhone: `0803100${String(seq).padStart(4, '0')}`,
    otp: '123456',
  });
};

const paystackSuccess = (payment) => ({
  reference: payment.reference,
  status: 'success',
  amount: Math.round(payment.amount * 100),
  currency: 'NGN',
  channel: 'card',
  paid_at: new Date().toISOString(),
});

const payFor = async (partnerId, body) => {
  const { reference } = await paymentService.initialize(partnerId, body);
  const payment = await PartnerPayment.findOne({ reference });
  await paymentService.confirmFromPaystack(paystackSuccess(payment), 'test');
  return PartnerPayment.findOne({ reference });
};

const bike = (n) => ({
  assetType: 'motorcycle',
  plateNumber: `LSR${n}AB`,
  chassisNumber: `CH-${n}`,
  engineNumber: `EN-${n}`,
  brand: 'Qlink',
  colour: 'Red',
});

const uploadAllDocs = async (partnerId, assetId) => {
  const settings = await common.getSettings();
  // eslint-disable-next-line no-restricted-syntax
  for (const d of settings.requiredDocuments) {
    // eslint-disable-next-line no-await-in-loop
    await assetService.uploadDocument(partnerId, assetId, d.type, { path: '' });
  }
};

const approveAsset = async (assetId) => {
  const request = await ApprovalRequest.findOne({ type: 'asset', targetId: String(assetId), status: 'pending' });
  return adminService.decide(request.id, admin, 'approve');
};

const runMiddleware = (mw, user) =>
  new Promise((resolve) => {
    mw({ user }, {}, (err) => resolve(err || null));
  });

// ------------------------------------------------------------------ tests

describe('registration order', () => {
  test('details first; dashboard stays locked until Paystack confirms payment', async () => {
    const { partnerId, registrationStatus } = await registerPartner();
    expect(registrationStatus).toBe('details_entered');
    const user = await mongoose.model('User').findById(partnerId);

    const blocked = await runMiddleware(requirePartner(), user);
    expect(blocked && blocked.statusCode).toBe(402);

    // starting a payment alone does not unlock anything
    const { reference } = await paymentService.initialize(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 3 });
    expect((await DSO.findOne({ userId: partnerId })).registrationStatus).toBe('details_entered');
    expect(await runMiddleware(requirePartner(), user)).toBeTruthy();

    const payment = await PartnerPayment.findOne({ reference });
    expect(payment.amount).toBe(60000); // ₦20,000 × 3
    await paymentService.confirmFromPaystack(paystackSuccess(payment), 'test');

    expect((await DSO.findOne({ userId: partnerId })).registrationStatus).toBe('paid');
    expect(await runMiddleware(requirePartner(), user)).toBeNull();
  });

  test('a payment for the wrong amount is not accepted', async () => {
    const { partnerId } = await registerPartner();
    const { reference } = await paymentService.initialize(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 1 });
    const payment = await PartnerPayment.findOne({ reference });
    await paymentService.confirmFromPaystack({ ...paystackSuccess(payment), amount: 100 }, 'test');
    expect((await PartnerPayment.findOne({ reference })).status).toBe('pending');
    expect(await AssetSlot.countDocuments({ partnerId })).toBe(0);
  });

  test('unpriced asset types cannot be bought', async () => {
    const { partnerId } = await registerPartner();
    await expect(paymentService.initialize(partnerId, { purpose: 'registration', assetType: 'truck_van', quantity: 1 })).rejects.toThrow(/isn't available/);
  });
});

describe('webhook', () => {
  test('rejects a bad signature and fulfils a good one exactly once', async () => {
    const { partnerId } = await registerPartner();
    const { reference } = await paymentService.initialize(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 2 });
    const payment = await PartnerPayment.findOne({ reference });
    const event = { event: 'charge.success', data: paystackSuccess(payment) };
    const raw = Buffer.from(JSON.stringify(event));

    await expect(paymentService.handleWebhook(raw, 'not-a-signature', event)).rejects.toThrow(/Invalid signature/);
    expect(await AssetSlot.countDocuments({ partnerId })).toBe(0);

    const signature = crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');
    await paymentService.handleWebhook(raw, signature, event);
    await paymentService.handleWebhook(raw, signature, event); // Paystack retry
    const slots = await AssetSlot.find({ partnerId });
    expect(slots).toHaveLength(1);
    expect(slots[0].quantityPaid).toBe(2);
  });
});

describe('paid slots vs bikes added', () => {
  test('each bike uses one paid slot; with none left the partner must pay first', async () => {
    const { partnerId } = await registerPartner();
    await payFor(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 2 });

    await assetService.createAsset(partnerId, bike(1));
    await assetService.createAsset(partnerId, bike(2));
    await expect(assetService.createAsset(partnerId, bike(3))).rejects.toMatchObject({ statusCode: 402 });

    const slot = await AssetSlot.findOne({ partnerId });
    expect(slot.quantityUsed).toBe(2);

    await payFor(partnerId, { purpose: 'asset_addition', assetType: 'motorcycle', quantity: 1 });
    await assetService.createAsset(partnerId, bike(3));
    expect(await PartnerAsset.countDocuments({ partnerId })).toBe(3);
  });

  test('registration moves to "under review" once all bikes and documents are in', async () => {
    const { partnerId } = await registerPartner();
    await payFor(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 1 });
    const asset = await assetService.createAsset(partnerId, bike(10));
    expect((await DSO.findOne({ userId: partnerId })).registrationStatus).toBe('bikes_docs_pending');
    await uploadAllDocs(partnerId, asset.id);
    expect((await DSO.findOne({ userId: partnerId })).registrationStatus).toBe('under_review');
    await approveAsset(asset.id);
    expect((await DSO.findOne({ userId: partnerId })).registrationStatus).toBe('complete');
  });
});

describe('duplicate chassis/engine numbers', () => {
  test('a chassis already registered by another partner is blocked and flagged', async () => {
    const a = await registerPartner();
    const b = await registerPartner();
    await payFor(a.partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 1 });
    await payFor(b.partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 1 });
    await assetService.createAsset(a.partnerId, bike(20));

    await expect(assetService.createAsset(b.partnerId, { ...bike(21), chassisNumber: 'ch-20' })).rejects.toMatchObject({ statusCode: 409 });
    expect(await PartnerAuditLog.exists({ action: 'asset.duplicate_blocked', partnerId: b.partnerId })).toBeTruthy();
    // the slot was not used up by the blocked attempt
    expect((await AssetSlot.findOne({ partnerId: b.partnerId })).quantityUsed).toBe(0);
  });
});

describe('per-bike terms', () => {
  test('each bike\'s 12-month term starts on its own approval date', async () => {
    const { partnerId } = await registerPartner();
    await payFor(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 2 });
    const first = await assetService.createAsset(partnerId, bike(30));
    const second = await assetService.createAsset(partnerId, bike(31));
    await uploadAllDocs(partnerId, first.id);
    await uploadAllDocs(partnerId, second.id);

    await expect(adminService.decide((await ApprovalRequest.findOne({ targetId: first.id })).id, admin, 'decline')).rejects.toThrow(/reason/);

    await approveAsset(first.id);
    const a1 = await PartnerAsset.findById(first.id);
    expect(a1.termStart).toBeTruthy();
    const months = (a1.termExpiry.getFullYear() - a1.termStart.getFullYear()) * 12 + (a1.termExpiry.getMonth() - a1.termStart.getMonth());
    expect(months).toBe(12);
    expect((await PartnerAsset.findById(second.id)).termStart).toBeFalsy(); // not approved yet

    // approve the second one later: its term starts on its own approval date
    await new Promise((r) => setTimeout(r, 20));
    await approveAsset(second.id);
    const a2 = await PartnerAsset.findById(second.id);
    expect(a2.termStart.getTime()).toBe(a2.approvedAt.getTime());
    expect(a2.termStart.getTime()).toBeGreaterThan(a1.termStart.getTime());
    expect((await PartnerAsset.findById(first.id)).termExpiry.getTime()).toBe(a1.termExpiry.getTime());
  });

  test('expiry alerts go out at 30, 7 and 1 day(s), once each', async () => {
    const { partnerId } = await registerPartner();
    await payFor(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 1 });
    const created = await assetService.createAsset(partnerId, bike(40));
    await uploadAllDocs(partnerId, created.id);
    await approveAsset(created.id);
    const asset = await PartnerAsset.findById(created.id);
    const expiry = asset.termExpiry.getTime();
    const at = (daysLeft) => new Date(expiry - daysLeft * 86400000 + 3600000);

    expect(await cronService.runExpiryAlerts(at(60))).toBe(0);
    expect(await cronService.runExpiryAlerts(at(30))).toBe(1);
    expect(await cronService.runExpiryAlerts(at(29))).toBe(0); // not again
    expect(await cronService.runExpiryAlerts(at(7))).toBe(1);
    expect(await cronService.runExpiryAlerts(at(1))).toBe(1);
    expect([...(await PartnerAsset.findById(created.id)).expiryAlertsSent].sort((x, y) => x - y)).toEqual([1, 7, 30]);
  });

  test('renewing extends only the chosen bike by 12 months from its current expiry', async () => {
    const { partnerId } = await registerPartner();
    await payFor(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 2 });
    const one = await assetService.createAsset(partnerId, bike(50));
    const two = await assetService.createAsset(partnerId, bike(51));
    await uploadAllDocs(partnerId, one.id);
    await uploadAllDocs(partnerId, two.id);
    await approveAsset(one.id);
    await approveAsset(two.id);

    // not due yet
    await expect(paymentService.initialize(partnerId, { purpose: 'renewal', assetIds: [one.id] })).rejects.toThrow(/isn't due/);

    const twoExpiryBefore = (await PartnerAsset.findById(two.id)).termExpiry.getTime();
    // move bike one to 10 days before expiry
    const soon = new Date(Date.now() + 10 * 86400000);
    await PartnerAsset.updateOne({ _id: one.id }, { $set: { termExpiry: soon, expiryAlertsSent: [30, 7] } });
    const payment = await payFor(partnerId, { purpose: 'renewal', assetIds: [one.id], rebranding: true });
    expect(payment.amount).toBe(20000); // ₦10,000 renewal + ₦10,000 rebranding

    const renewed = await PartnerAsset.findById(one.id);
    expect(renewed.termExpiry.getTime()).toBeGreaterThan(soon.getTime() + 360 * 86400000);
    expect([...renewed.expiryAlertsSent]).toEqual([]);
    expect(renewed.rebrandingRequested).toBe(true);
    expect((await PartnerAsset.findById(two.id)).termExpiry.getTime()).toBe(twoExpiryBefore); // other bike untouched
  });
});

describe('licence', () => {
  test('issued on the first approval, re-issued on changes, and verifiable publicly', async () => {
    const { partnerId } = await registerPartner();
    await payFor(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 2 });
    const a = await assetService.createAsset(partnerId, bike(60));
    await uploadAllDocs(partnerId, a.id);
    expect(await PartnerLicence.findOne({ partnerId })).toBeNull();

    await approveAsset(a.id);
    const licence = await PartnerLicence.findOne({ partnerId });
    expect(licence.licenceNumber).toMatch(/^CGL-\d{4}-\d{6}$/);
    expect(licence.version).toBe(1);

    const check = await licenceService.verifyLicence(licence.verifyToken);
    expect(check.state).toBe('valid');
    expect(check.assets).toHaveLength(1);
    expect(check.assets[0]).not.toHaveProperty('chassisNumber'); // public page shows plates only

    const b = await assetService.createAsset(partnerId, bike(61));
    await uploadAllDocs(partnerId, b.id);
    await approveAsset(b.id);
    expect((await PartnerLicence.findOne({ partnerId })).version).toBe(2);

    const pdf = await licenceService.renderLicencePdf(partnerId);
    expect(pdf.buffer.slice(0, 4).toString()).toBe('%PDF');

    await expect(licenceService.verifyLicence('deadbeef')).rejects.toMatchObject({ statusCode: 404 });
  });

  test('shows "locked" when CarryGo locks the partner', async () => {
    const { partnerId } = await registerPartner();
    await payFor(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 1 });
    const a = await assetService.createAsset(partnerId, bike(70));
    await uploadAllDocs(partnerId, a.id);
    await approveAsset(a.id);
    await adminService.setPartnerLock(partnerId, admin, true, 'Expired');
    const licence = await PartnerLicence.findOne({ partnerId });
    expect((await licenceService.verifyLicence(licence.verifyToken)).state).toBe('locked');

    const user = await mongoose.model('User').findById(partnerId);
    const err = await runMiddleware(requirePartner({ write: true }), user);
    expect(err && err.statusCode).toBe(403); // read-only while locked
  });
});

describe('confirming payments without a webhook', () => {
  test('the reconciler confirms a payment Paystack reports as paid, once', async () => {
    const { partnerId } = await registerPartner();
    const { reference } = await paymentService.initialize(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 2 });
    const payment = await PartnerPayment.findOne({ reference });
    await PartnerPayment.collection.updateOne({ _id: payment._id }, { $set: { createdAt: new Date(Date.now() - 5 * 60000) } });
    common.paystack.verify.mockResolvedValue(paystackSuccess(payment));

    const first = await paymentService.reconcilePending();
    expect(first.confirmed).toBe(1);
    expect((await DSO.findOne({ userId: partnerId })).registrationStatus).toBe('paid');

    await paymentService.reconcilePending(); // nothing left to do
    expect(await AssetSlot.countDocuments({ partnerId })).toBe(1);
  });

  test('a closed-but-unpaid checkout stays pending, so paying later still works', async () => {
    const { partnerId } = await registerPartner();
    const { reference } = await paymentService.initialize(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 1 });
    const payment = await PartnerPayment.findOne({ reference });
    await PartnerPayment.collection.updateOne({ _id: payment._id }, { $set: { createdAt: new Date(Date.now() - 5 * 60000) } });

    common.paystack.verify.mockResolvedValue({ reference, status: 'abandoned', amount: 2000000, currency: 'NGN' });
    const status = await paymentService.getStatus(partnerId, reference);
    expect(status.status).toBe('pending');
    expect(status.providerStatus).toBe('abandoned');
    await paymentService.reconcilePending();
    expect((await PartnerPayment.findOne({ reference })).status).toBe('pending');

    // the partner comes back and pays on the same checkout
    common.paystack.verify.mockResolvedValue(paystackSuccess(payment));
    await paymentService.reconcilePending();
    expect((await PartnerPayment.findOne({ reference })).status).toBe('success');
  });

  test('payments still unpaid after 48 hours are closed as abandoned', async () => {
    const { partnerId } = await registerPartner();
    const { reference } = await paymentService.initialize(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 1 });
    await PartnerPayment.collection.updateOne({ reference }, { $set: { createdAt: new Date(Date.now() - 49 * 3600000) } });
    const result = await paymentService.reconcilePending();
    expect(result.expired).toBe(1);
    expect((await PartnerPayment.findOne({ reference })).status).toBe('abandoned');
    expect(common.paystack.verify).not.toHaveBeenCalled();
  });
});

describe('website sign-up flow (email proof, then details with a password)', () => {
  test('the email token from step 2 creates the account with a usable password', async () => {
    const { emailToken } = await partnerService.verifyEmailForRegistration('flow@example.com', '123456');
    const res = await partnerService.register({
      firstName: 'Ada', lastName: 'Obi', gender: 'female', businessName: 'Ada Swift', businessAddress: '3 Allen Ave, Ikeja',
      areaOfOperation: 'mainland', email: 'FLOW@example.com', whatsappPhone: '08035550000', callPhone: '08035550000',
      password: 'password1', emailToken,
    });
    expect(res.registrationStatus).toBe('details_entered');
    const login = await partnerService.login('flow@example.com', 'password1');
    expect(login.partnerId).toBe(res.partnerId);
  });

  test('an email token for a different address is refused', async () => {
    const { emailToken } = await partnerService.verifyEmailForRegistration('someone@example.com', '123456');
    await expect(partnerService.register({
      firstName: 'X', lastName: 'Y', gender: 'male', businessName: 'Z', businessAddress: 'A', areaOfOperation: 'island',
      email: 'other@example.com', whatsappPhone: '08035550001', callPhone: '08035550001', emailToken,
    })).rejects.toMatchObject({ statusCode: 401 });
  });

  test('a taken email or phone says which kind of account has it', async () => {
    const { User } = require('../../src/models'); // eslint-disable-line global-require
    await User.create({ email: 'rider@example.com', phone: '+2348035559999', userType: 'rider', status: 'active' });
    await User.create({ email: 'boss@example.com', userType: 'admin', status: 'active' });
    const details = {
      firstName: 'X', lastName: 'Y', gender: 'male', businessName: 'Z', businessAddress: 'A', areaOfOperation: 'island', otp: '123456',
    };
    await expect(partnerService.register({ ...details, email: 'rider@example.com', whatsappPhone: '08035550002', callPhone: '08035550002' }))
      .rejects.toMatchObject({ statusCode: 409, message: expect.stringContaining('This email is already registered as a rider.') });
    await expect(partnerService.register({ ...details, email: 'new@example.com', whatsappPhone: '08035559999', callPhone: '08035559999' }))
      .rejects.toMatchObject({ statusCode: 409, message: 'This phone number is already registered as a rider.' });
    await expect(partnerService.register({ ...details, email: 'boss@example.com', whatsappPhone: '08035550003', callPhone: '08035550003' }))
      .rejects.toMatchObject({ message: expect.stringContaining('registered as a staff account.') });
    expect(User.takenMessage('email', { userType: 'dso' })).toBe('This email is already registered as a DSO.');
  });

  test('registration payments return to step 5 of the website flow', async () => {
    const { partnerId } = await registerPartner();
    await paymentService.initialize(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 1 });
    expect(common.paystack.initialize.mock.calls[0][0].callbackUrl).toMatch(/\/dso-step4-registration$/);
  });
});
