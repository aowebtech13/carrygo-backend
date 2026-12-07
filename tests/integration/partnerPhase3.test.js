/* eslint-disable prettier/prettier */
/**
 * Partner programme, Phase 3: request a delivery, partner-only chat, agree a
 * price, jobs and ratings; bike sold / transferred; not renewing and leaving.
 *   npx jest tests/integration/partnerPhase3.test.js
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
  User, DSO, Rider, PartnerAsset, PartnerPayment, ApprovalRequest, DeliveryRequest, DeliveryMessage, DeliveryJob, PartnerLicence,
} = require('../../src/models');
const common = require('../../src/services/partnerCommon.service');
const partnerService = require('../../src/services/partner.service');
const assetService = require('../../src/services/partnerAsset.service');
const paymentService = require('../../src/services/partnerPayment.service');
const adminService = require('../../src/services/partnerAdmin.service');
const enforcement = require('../../src/services/partnerEnforcement.service');
const delivery = require('../../src/services/partnerDelivery.service');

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

// ------------------------------------------------------------------ tests

describe('request a delivery', () => {
  test('phone is confirmed by code, the chat opens with the partner, and the customer gets a private link', async () => {
    const { partnerId, asset } = await approvedBike();
    await expect(delivery.createRequest(asset.shortCode, { ...requestBody, otp: '000000' })).rejects.toThrow(/Invalid OTP/);

    const { requestId, token } = await delivery.createRequest(asset.shortCode, requestBody);
    expect(token).toHaveLength(48);
    const stored = await DeliveryRequest.findById(requestId).select('+customerTokenHash');
    expect(stored).toMatchObject({ partnerId, assetId: asset.id, customerPhone: '08021234567', status: 'open' });
    expect(stored.customerTokenHash).not.toBe(token); // only the hash is stored

    await expect(delivery.loadForCustomer(requestId, 'f'.repeat(48))).rejects.toThrow(/invalid/);
    const thread = await delivery.viewThread(await delivery.loadForCustomer(requestId, token), 'customer');
    expect(thread.partner.businessName).toMatch(/Bolu Logistics/);
    expect(thread.customerPhone).toBeUndefined(); // the customer view doesn't echo internal fields

    const list = await delivery.listForPartner(partnerId);
    expect(list.results).toHaveLength(1);
    expect(list.results[0].unread).toBe(true);
    await delivery.viewThread(await delivery.loadForPartner(partnerId, requestId), 'partner');
    expect((await delivery.listForPartner(partnerId)).results[0].unread).toBe(false);
  });

  test('expired or locked bikes cannot take new requests', async () => {
    const { asset } = await approvedBike();
    await PartnerAsset.updateOne({ _id: asset.id }, { $set: { termExpiry: new Date(Date.now() - 1000) } });
    await expect(delivery.sendRequestCode(asset.shortCode, '08021234567')).rejects.toThrow(/isn't taking CarryGo bookings/);
    await expect(delivery.createRequest(asset.shortCode, requestBody)).rejects.toThrow(/isn't taking CarryGo bookings/);
  });
});

describe('long chats', () => {
  test('a chat opens on its newest messages, polls send only new ones, and earlier ones load in pages', async () => {
    const { partnerId, asset } = await approvedBike();
    const { requestId } = await delivery.createRequest(asset.shortCode, requestBody);
    const start = Date.now() - 400 * 60000;
    await DeliveryMessage.deleteMany({ requestId });
    await DeliveryMessage.insertMany(Array.from({ length: 330 }, (_, i) => ({ requestId, senderType: i % 2 ? 'partner' : 'customer', kind: 'text', body: `m${i}`, createdAt: new Date(start + i * 60000) })));
    const asPartner = () => delivery.loadForPartner(partnerId, requestId);

    const opened = await delivery.viewThread(await asPartner(), 'partner');
    expect(opened.messages).toHaveLength(200);
    expect(opened.messages[199].body).toBe('m329'); // newest last, nothing cut off
    expect(opened.hasOlder).toBe(true);

    expect(opened.messages[0].body).toBe('m130');
    const older = await delivery.viewThread(await asPartner(), 'partner', { before: opened.messages[0].createdAt });
    expect(older.messages.map((m) => m.body)).toEqual(Array.from({ length: 100 }, (_, i) => `m${30 + i}`));
    expect(older.hasOlder).toBe(true);
    const oldest = await delivery.viewThread(await asPartner(), 'partner', { before: older.messages[0].createdAt });
    expect(oldest.messages).toHaveLength(30);
    expect(oldest.hasOlder).toBe(false);

    await delivery.postMessage(await asPartner(), 'partner', partnerId, 'On my way');
    const polled = await delivery.viewThread(await asPartner(), 'partner', { since: opened.messages[199].createdAt });
    expect(polled.messages.map((m) => m.body)).toEqual(['m329', 'On my way']); // from the newest seen, inclusive
    expect(polled.messagesSince).toBeTruthy();
  });
});

describe('agreeing a price and running the job', () => {
  test('offer, counter-offer and agree create a job; partner assigns the rider; rider and customer finish it', async () => {
    const { partnerId, asset } = await approvedBike();
    const rider = await makeRider(partnerId);
    await assetService.assignRider(partnerId, asset.id, rider.id);
    const { requestId, token } = await delivery.createRequest(asset.shortCode, requestBody);
    const asCustomer = () => delivery.loadForCustomer(requestId, token);
    const asPartner = () => delivery.loadForPartner(partnerId, requestId);

    await delivery.postMessage(await asCustomer(), 'customer', null, 'How much to Lekki?');
    await delivery.makeOffer(await asPartner(), 'partner', partnerId, 4000);
    let t = await delivery.makeOffer(await asCustomer(), 'customer', null, 3500); // counter
    expect(t.offer).toMatchObject({ amount: 3500, by: 'customer' });
    expect([...t.agreedBy]).toEqual(['customer']);
    expect(t.job).toBeNull();

    t = await delivery.agree(await asPartner(), 'partner', partnerId);
    expect(t.status).toBe('job');
    expect(t.job).toMatchObject({ status: 'agreed', agreedPrice: 3500, commission: 350, cashFee: 0 }); // 10% default commission

    // no more offers once agreed
    await expect(delivery.makeOffer(await asPartner(), 'partner', partnerId, 5000)).rejects.toThrow(/open/);

    // partner confirms with the default rider (the one on the scanned bike)
    t = await delivery.confirmJob(partnerId, t.job.id);
    expect(t.job.status).toBe('accepted');
    expect(t.job.rider).toMatchObject({ id: rider.id, name: 'Tunde Bakare' });

    // the customer sees the rider's first name only
    const customerView = await delivery.viewThread(await asCustomer(), 'customer');
    expect(customerView.job.rider).toEqual({ firstName: 'Tunde', photo: null });
    expect(customerView.job.commission).toBeUndefined();

    // the rider uses the private job link from their SMS
    const job = await DeliveryJob.findById(t.job.id).select('+riderTokenHash');
    expect(job.riderTokenHash).toBeTruthy();
    const smsArgs = require('../../src/services/otp.service').sendSmsWithKudi.mock.calls; // eslint-disable-line global-require
    expect(smsArgs).toBeDefined();
    // in tests notifications are skipped, so read the token by re-issuing: reassign to the same rider returns a fresh link
    const riderToken = await (async () => {
      const spy = jest.spyOn(common, 'notifySms').mockResolvedValue();
      await delivery.confirmJob(partnerId, t.job.id, rider.id);
      const call = spy.mock.calls.find((c) => /\/r\//.test(c[1]));
      return /\?t=([0-9a-f]{48})/.exec(call[1])[1];
    })();
    let riderView = await delivery.riderView(t.job.id, riderToken);
    expect(riderView).toMatchObject({ pickup: 'Ajah market', customerPhone: '08021234567', status: 'accepted' });
    await expect(delivery.riderStatus(t.job.id, riderToken, 'delivered')).rejects.toThrow(/can't be marked delivered/);

    // a rider deactivated mid-job keeps the job
    await partnerService.setRiderActive(partnerId, rider.id, false);
    riderView = await delivery.riderStatus(t.job.id, riderToken, 'picked_up');
    expect(riderView.status).toBe('picked_up');
    await expect(delivery.customerCancel(await asCustomer())).rejects.toThrow(/already picked this up/);
    riderView = await delivery.riderStatus(t.job.id, riderToken, 'delivered');
    expect(riderView.status).toBe('delivered');

    // chat closes, the customer rates once
    await expect(delivery.postMessage(await asCustomer(), 'customer', null, 'thanks')).rejects.toThrow(/closed/);
    t = await delivery.rateJob(await asCustomer(), 5, 'Fast and careful');
    expect(t.job.rating).toMatchObject({ score: 5 });
    await expect(delivery.rateJob(await asCustomer(), 4)).rejects.toThrow(/already rated/);

    const stats = await delivery.partnerStats(partnerId);
    expect(stats).toMatchObject({ requests: 1, jobs: 1, delivered: 1, earned: 3500, ratingAvg: 5, ratingCount: 1 });
    expect((await partnerService.getDashboard(partnerId)).deliveries.delivered).toBe(1);
    expect(await DeliveryMessage.countDocuments({ requestId, kind: 'event' })).toBeGreaterThanOrEqual(5);
  });

  test('commission comes from settings; agreeing fails if the bike expired, and the offer stays open', async () => {
    const { partnerId, asset } = await approvedBike();
    const settings = await common.getSettings();
    settings.commissionRate = 10;
    await settings.save();
    const { requestId, token } = await delivery.createRequest(asset.shortCode, requestBody);
    await delivery.makeOffer(await delivery.loadForCustomer(requestId, token), 'customer', null, 5000);

    await PartnerAsset.updateOne({ _id: asset.id }, { $set: { termExpiry: new Date(Date.now() - 1000) } });
    await expect(delivery.agree(await delivery.loadForPartner(partnerId, requestId), 'partner', partnerId)).rejects.toThrow(/isn't active/);
    expect([...(await DeliveryRequest.findById(requestId)).agreedBy]).toEqual(['customer']);

    await PartnerAsset.updateOne({ _id: asset.id }, { $set: { termExpiry: new Date(Date.now() + 86400000) } });
    const t = await delivery.agree(await delivery.loadForPartner(partnerId, requestId), 'partner', partnerId);
    expect(t.job).toMatchObject({ agreedPrice: 5000, commissionRate: 10, commission: 500 });
  });

  test('partners decline, customers cancel, CarryGo reads and cancels', async () => {
    const { partnerId, asset } = await approvedBike();
    const a = await delivery.createRequest(asset.shortCode, requestBody);
    const declined = await delivery.declineRequest(partnerId, a.requestId, 'No rider free today');
    expect(declined.status).toBe('declined');

    const b = await delivery.createRequest(asset.shortCode, requestBody);
    expect((await delivery.customerCancel(await delivery.loadForCustomer(b.requestId, b.token))).status).toBe('cancelled');

    const c = await delivery.createRequest(asset.shortCode, requestBody);
    await delivery.makeOffer(await delivery.loadForCustomer(c.requestId, c.token), 'customer', null, 3000);
    await delivery.agree(await delivery.loadForPartner(partnerId, c.requestId), 'partner', partnerId);
    const adminView = await delivery.viewThread(await delivery.loadAny(c.requestId), 'carrygo');
    expect(adminView.customerPhone).toBe('08021234567');
    await delivery.postMessage(await delivery.loadAny(c.requestId), 'carrygo', admin.id, 'CarryGo here, checking in.');
    await expect(delivery.adminCancelJob(admin, c.requestId, '')).rejects.toThrow(/reason/);
    const cancelled = await delivery.adminCancelJob(admin, c.requestId, 'Reported as fraud');
    expect(cancelled.job.status).toBe('cancelled');

    const all = await delivery.listForAdmin({ view: 'all', search: asset.plateNumber.toLowerCase() });
    expect(all.results).toHaveLength(3);
    expect(all.results[0].partner.businessName).toMatch(/Bolu Logistics/);
  });
});

describe('bike sold (P17)', () => {
  test('removed as sold', async () => {
    const { partnerId, asset } = await approvedBike();
    await assetService.reportSold(partnerId, asset.id, { note: 'Sold to a buyer in Ikorodu' });
    expect((await PartnerAsset.findById(asset.id)).status).toBe('transfer_pending');
    const req = await ApprovalRequest.findOne({ type: 'transfer', targetId: asset.id });
    await adminService.decide(req.id, admin, 'approve', '', { outcome: 'remove' });
    expect((await PartnerAsset.findById(asset.id)).status).toBe('removed');
    expect((await enforcement.getPublicBike(asset.shortCode)).state).toBe('removed');
  });

  test('moved to the new owner, keeping or reissuing the QR; open chats close', async () => {
    const seller = await approvedBike();
    const buyer = await registerPartner();
    const buyerUser = await User.findById(buyer.partnerId);
    const rider = await makeRider(seller.partnerId);
    await assetService.assignRider(seller.partnerId, seller.asset.id, rider.id);
    const open = await delivery.createRequest(seller.asset.shortCode, requestBody);

    await assetService.reportSold(seller.partnerId, seller.asset.id, { newOwnerEmail: buyerUser.email });
    const req = await ApprovalRequest.findOne({ type: 'transfer', targetId: seller.asset.id });
    await expect(adminService.decide(req.id, admin, 'approve', '', { outcome: 'transfer', toPartnerEmail: 'nobody@example.com' })).rejects.toThrow(/partner account first/);
    await adminService.decide(req.id, admin, 'approve', '', { outcome: 'transfer' }); // uses the email the seller gave

    const moved = await PartnerAsset.findById(seller.asset.id);
    expect(moved).toMatchObject({ partnerId: buyer.partnerId, status: 'active', assignedRiderId: null, shortCode: seller.asset.shortCode });
    expect((await Rider.findOne({ userId: rider.id })).assignedAssetId).toBeNull();
    expect((await DeliveryRequest.findById(open.requestId)).status).toBe('cancelled');
    expect(await PartnerLicence.countDocuments({ partnerId: buyer.partnerId })).toBe(1);
    expect((await enforcement.getPublicBike(moved.shortCode)).partner.businessName).toBe((await DSO.findOne({ userId: buyer.partnerId })).businessName);

    // sold again, this time rebranded with a new code
    await assetService.reportSold(buyer.partnerId, moved.id, {});
    const req2 = await ApprovalRequest.findOne({ type: 'transfer', targetId: moved.id, status: 'pending' });
    await adminService.decide(req2.id, admin, 'approve', '', { outcome: 'transfer', toPartnerId: seller.partnerId, reissueCode: true });
    const back = await PartnerAsset.findById(moved.id);
    expect(back.partnerId).toBe(seller.partnerId);
    expect(back.shortCode).not.toBe(moved.shortCode);
    expect((await enforcement.getPublicBike(moved.shortCode)).state).toBe('cancelled');
  });

  test('declining restores the bike', async () => {
    const { partnerId, asset } = await approvedBike();
    await assetService.reportSold(partnerId, asset.id, {});
    const req = await ApprovalRequest.findOne({ type: 'transfer', targetId: asset.id });
    await adminService.decide(req.id, admin, 'decline', 'Plate still registered to you');
    expect((await PartnerAsset.findById(asset.id)).status).toBe('active');
  });
});

describe('not renewing and leaving (P18)', () => {
  test('one bike: no renewal alerts, CarryGo schedules de-branding', async () => {
    const { partnerId, asset } = await approvedBike();
    await assetService.markNotRenewing(partnerId, asset.id, 'Selling the bike');
    const req = await ApprovalRequest.findOne({ type: 'leaving', targetId: asset.id });
    await adminService.decide(req.id, admin, 'approve');
    expect(await PartnerAsset.findById(asset.id)).toMatchObject({ notRenewing: true, debrandingScheduled: true });
  });

  test('whole partner: scheduled, then removed once the last bike is de-branded; can cancel before CarryGo acts', async () => {
    const { partnerId, asset } = await approvedBike();
    await approvedBike(partnerId);
    await partnerService.markLeaving(partnerId, 'Closing the business');
    await partnerService.cancelLeaving(partnerId);
    expect((await DSO.findOne({ userId: partnerId })).notRenewing).toBe(false);

    await partnerService.markLeaving(partnerId, 'Closing the business');
    const req = await ApprovalRequest.findOne({ type: 'leaving', targetId: partnerId, status: 'pending' });
    const queue = await adminService.listApprovals({ type: 'leaving' });
    expect(queue.results[0].target).toMatchObject({ kind: 'partner', bikes: 2 });
    await adminService.decide(req.id, admin, 'approve');
    await expect(partnerService.cancelLeaving(partnerId)).rejects.toThrow(/already scheduled/);

    const bikes = await PartnerAsset.find({ partnerId });
    expect(bikes.every((b) => b.debrandingScheduled)).toBe(true);
    await adminService.markAssetDebranded(asset.id, admin);
    expect((await DSO.findOne({ userId: partnerId })).partnerStatus).toBe('active');
    await adminService.markAssetDebranded(bikes.find((b) => b.id !== asset.id).id, admin);
    expect((await DSO.findOne({ userId: partnerId })).partnerStatus).toBe('removed');
  });
});
