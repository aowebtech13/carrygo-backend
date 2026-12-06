/* eslint-disable prettier/prettier */
/**
 * Partner programme, Phase 2: public bike page, reports, enforcement lookup,
 * code reissue, CSV migration and claiming. Runs against an in-memory MongoDB:
 *   npx jest tests/integration/partnerPhase2.test.js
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

const { User, DSO, Rider, Token, PartnerAsset, PartnerPayment, ApprovalRequest, PartnerInvite, BikeReport, PartnerLicence } = require('../../src/models');
const { tokenTypes } = require('../../src/config/tokens');
const common = require('../../src/services/partnerCommon.service');
const partnerService = require('../../src/services/partner.service');
const assetService = require('../../src/services/partnerAsset.service');
const paymentService = require('../../src/services/partnerPayment.service');
const adminService = require('../../src/services/partnerAdmin.service');
const enforcement = require('../../src/services/partnerEnforcement.service');
const migration = require('../../src/services/partnerMigration.service');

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
    email: `p2partner${seq}@example.com`,
    whatsappPhone: `0805000${String(seq).padStart(4, '0')}`,
    callPhone: `0805100${String(seq).padStart(4, '0')}`,
    otp: '123456',
  });
};

const approvedBike = async () => {
  const { partnerId } = await registerPartner();
  const { reference } = await paymentService.initialize(partnerId, { purpose: 'registration', assetType: 'motorcycle', quantity: 1 });
  const payment = await PartnerPayment.findOne({ reference });
  await paymentService.confirmFromPaystack({ reference, status: 'success', amount: Math.round(payment.amount * 100), currency: 'NGN', channel: 'card', paid_at: new Date().toISOString() }, 'test');
  const asset = await assetService.createAsset(partnerId, { assetType: 'motorcycle', plateNumber: `LAG-${seq}23-AB`, chassisNumber: `CH-P2-${seq}`, engineNumber: `EN-P2-${seq}`, brand: 'Qlink', colour: 'Red' });
  const settings = await common.getSettings();
  // eslint-disable-next-line no-restricted-syntax
  for (const d of settings.requiredDocuments) await assetService.uploadDocument(partnerId, asset.id, d.type, { path: '' }); // eslint-disable-line no-await-in-loop
  const request = await ApprovalRequest.findOne({ type: 'asset', targetId: asset.id, status: 'pending' });
  await adminService.decide(request.id, admin, 'approve');
  return { partnerId, asset: await PartnerAsset.findById(asset.id) };
};

const makeRider = async (partnerId, phone = '08099990000') => {
  const user = await User.create({ firstName: 'Tunde', lastName: 'Bakare', email: `rider${crypto.randomBytes(3).toString('hex')}@example.com`, phone, userType: 'rider', status: 'approved' });
  await Rider.create({ userId: user.id, partnerId: partnerId || undefined, partnerStatus: 'active' });
  return user;
};

// ------------------------------------------------------------------ tests

describe('public bike page', () => {
  test('approval gives a sticker code; the page shows owner, plate and rider first name only', async () => {
    const { partnerId, asset } = await approvedBike();
    expect(asset.shortCode).toMatch(/^CG[A-Z2-9]{6}$/);
    const rider = await makeRider(partnerId);
    await assetService.assignRider(partnerId, asset.id, rider.id);

    const page = await enforcement.getPublicBike(asset.shortCode.toLowerCase());
    expect(page.state).toBe('active');
    expect(page.bookable).toBe(true);
    expect(page.plateNumber).toBe(asset.plateNumber);
    expect(page.partner.businessName).toMatch(/Bolu Logistics/);
    expect(page.rider).toEqual({ firstName: 'Tunde', photo: null, verified: true });
    expect(page.partner.whatsapp).toMatch(/^2348050000\d{3}$/); // the partner's WhatsApp, international form
    const text = JSON.stringify(page);
    expect(text).not.toMatch(/Bakare/);
    expect(text).not.toMatch(/08099990000/);
    expect(text).not.toMatch(/CH-P2/);

    // a scanned URL works too
    expect((await enforcement.getPublicBike(`https://www.carrygo.org/b/${asset.shortCode}`)).state).toBe('active');
  });

  test('expired, locked and removed bikes say so and cannot be booked', async () => {
    const { asset } = await approvedBike();
    await PartnerAsset.updateOne({ _id: asset.id }, { $set: { termExpiry: new Date(Date.now() - 1000) } });
    let page = await enforcement.getPublicBike(asset.shortCode);
    expect(page.state).toBe('expired');
    expect(page.bookable).toBe(false);
    expect(page.partner.whatsapp).toBeNull();

    await PartnerAsset.updateOne({ _id: asset.id }, { $set: { termExpiry: new Date(Date.now() + 86400000), locked: true } });
    page = await enforcement.getPublicBike(asset.shortCode);
    expect(page.state).toBe('not_active');
    expect(page.bookable).toBe(false);

    await adminService.markAssetDebranded(asset.id, admin);
    page = await enforcement.getPublicBike(asset.shortCode);
    expect(page.state).toBe('removed');
    expect(page.partner).toBeNull();
    expect(page.rider).toBeNull();
  });

  test('WhatsApp numbers are put in international form', () => {
    expect(enforcement.whatsappNumber('0803 111 2222')).toBe('2348031112222');
    expect(enforcement.whatsappNumber('+2348031112222')).toBe('2348031112222');
    expect(enforcement.whatsappNumber('8031112222')).toBe('2348031112222');
    expect(enforcement.whatsappNumber('')).toBeNull();
  });

  test('unknown codes are reported as possibly fake', async () => {
    await expect(enforcement.getPublicBike('CGZZZZZZ')).rejects.toThrow(/may be fake/);
  });
});

describe('reports', () => {
  test('a report is linked to the bike, owner and current rider, and lands in the queue', async () => {
    const { partnerId, asset } = await approvedBike();
    const rider = await makeRider(partnerId);
    await assetService.assignRider(partnerId, asset.id, rider.id);
    const { reference } = await enforcement.createReport(asset.shortCode, { category: 'off_platform', description: 'Rider asked me to pay him directly in cash' }, { path: '' });
    expect(reference).toHaveLength(6);

    const queue = await enforcement.listReports({ status: 'open' });
    expect(queue.results).toHaveLength(1);
    expect(queue.results[0]).toMatchObject({ assetId: asset.id, partnerId, riderId: rider.id, plateNumber: asset.plateNumber, category: 'off_platform' });
    expect(queue.results[0].photo).toMatch(/files\.test/);
    expect(queue.results[0].rider.name).toBe('Tunde Bakare');
    expect(queue.counts.open).toBe(1);

    await enforcement.updateReport(queue.results[0].id, admin, { status: 'resolved', note: 'Warned the partner' });
    expect((await enforcement.listReports({ status: 'open' })).results).toHaveLength(0);
    expect(await BikeReport.countDocuments({ status: 'resolved' })).toBe(1);
  });
});

describe('enforcement lookup and code reissue', () => {
  test('finds a bike by plate however it is typed, and by code', async () => {
    const { asset } = await approvedBike();
    const typed = asset.plateNumber.toLowerCase().replace(/-/g, ' ');
    const byPlate = await enforcement.lookup(typed);
    expect(byPlate.results).toHaveLength(1);
    expect(byPlate.results[0].matchedBy).toBe('plate');
    expect(byPlate.results[0].owner.businessName).toMatch(/Bolu Logistics/);
    expect(byPlate.results[0].asset.termState).toBe('active');

    const byCode = await enforcement.lookup(asset.shortCode);
    expect(byCode.results[0].matchedBy).toBe('code');
  });

  test('a reissued code cancels the old sticker', async () => {
    const { asset } = await approvedBike();
    const oldCode = asset.shortCode;
    const updated = await enforcement.reissueCode(asset.id, admin, 'Sticker damaged');
    expect(updated.shortCode).not.toBe(oldCode);
    expect(updated.bikeUrl).toMatch(new RegExp(`/b/${updated.shortCode}$`));

    const oldPage = await enforcement.getPublicBike(oldCode);
    expect(oldPage).toEqual({ code: oldCode, state: 'cancelled', bookable: false, reportable: true });
    expect((await enforcement.getPublicBike(updated.shortCode)).state).toBe('active');
    const found = await enforcement.lookup(oldCode);
    expect(found.results[0].matchedBy).toBe('cancelled_code');
  });
});

describe('migration', () => {
  const rows = () => [
    { companyName: 'Swift Riders', contactName: 'Ada Obi', email: 'ada@swift.test', phone: '08031112222', plate: 'KJA 101 AA', vehicleType: 'Motorcycle', riderPhone: '+2348099990000', termEndDate: '2099-03-31' },
    { companyName: 'Swift Riders', contactName: 'Ada Obi', email: 'ada@swift.test', phone: '+2348031112222', plate: 'KJA 102 AA', vehicleType: 'bike', riderPhone: '08077776666', termEndDate: '31/03/2099' },
    { companyName: 'Lekki Dispatch', contactName: 'Musa Bello', email: 'musa@lekki.test', phone: '08034445555', plate: 'LND 900 XY', vehicleType: '', termEndDate: '' },
  ];

  test('preview flags bad rows and duplicates without changing anything', async () => {
    const bad = [...rows(), { companyName: 'Dup Co', contactName: 'X Y', email: 'not-an-email', phone: '0803', plate: 'kja-101-aa', vehicleType: 'tricycle', termEndDate: '2099-13-45' }];
    const { rows: checked, summary } = await migration.preview(bad);
    expect(summary).toMatchObject({ rows: 4, partners: 3, rowsWithErrors: 1 });
    const last = checked[3];
    expect(last.errors.join(' ')).toMatch(/Email is not valid/);
    expect(last.errors.join(' ')).toMatch(/Phone is not valid/);
    expect(last.errors.join(' ')).toMatch(/Same plate as line 2/);
    expect(last.errors.join(' ')).toMatch(/tricycle/);
    expect(last.errors.join(' ')).toMatch(/isn't a date/);
    expect(checked[2].warnings.join(' ')).toMatch(/motorcycle/);
    expect(await User.countDocuments({})).toBe(0);
    await expect(migration.importBatch('Bad', bad, admin)).rejects.toThrow(/errors/);
  });

  test('import creates accounts and approved bikes with codes, links riders, then partners claim', async () => {
    const existingRider = await makeRider(null, '08099990000');
    const batch = await migration.importBatch('Batch 1', rows(), admin);
    expect(batch).toMatchObject({ partnersCreated: 2, assetsCreated: 3, ridersLinked: 1, ridersInvited: 1 });

    const ada = await User.findOne({ email: 'ada@swift.test' });
    expect(ada).toMatchObject({ userType: 'dso', firstName: 'Ada', lastName: 'Obi' });
    const dso = await DSO.findOne({ userId: ada.id });
    expect(dso.registrationStatus).toBe('complete');
    const bikes = await PartnerAsset.find({ partnerId: ada.id }).sort({ plateNumber: 1 });
    expect(bikes).toHaveLength(2);
    bikes.forEach((b) => {
      expect(b.status).toBe('active');
      expect(b.migrated).toBe(true);
      expect(b.shortCode).toMatch(/^CG/);
      expect(b.termExpiry.getFullYear()).toBe(2099);
    });
    expect(bikes[0].assignedRiderId).toBe(existingRider.id);
    expect((await Rider.findOne({ userId: existingRider.id })).partnerId).toBe(ada.id);
    expect(await PartnerInvite.countDocuments({ partnerId: ada.id, status: 'queued' })).toBe(1);
    expect(await PartnerLicence.countDocuments({ partnerId: ada.id })).toBe(1);

    // the bike page works straight away
    expect((await enforcement.getPublicBike(bikes[0].shortCode)).rider.firstName).toBe('Tunde');

    // re-importing the same plates is refused
    const again = await migration.preview(rows());
    expect(again.summary.rowsWithErrors).toBe(3);

    // invites
    const sent = await migration.sendClaimInvites(batch.id, admin);
    expect(sent.sent).toBe(2);
    expect((await migration.sendClaimInvites(batch.id, admin)).sent).toBe(0);
    expect(await PartnerInvite.countDocuments({ partnerId: ada.id, status: 'sent' })).toBe(1);
    const tokenDoc = await Token.findOne({ user: ada.id, type: tokenTypes.PARTNER_CLAIM });
    expect(tokenDoc).toBeTruthy();

    const claimPreview = await migration.previewClaim(tokenDoc.token);
    expect(claimPreview).toMatchObject({ businessName: 'Swift Riders', bikes: 2, alreadyClaimed: false });
    const claimed = await migration.claimAccount(tokenDoc.token, 'Passw0rd123');
    expect(claimed.tokens.access.token).toBeTruthy();
    expect((await DSO.findOne({ userId: ada.id })).claimedAt).toBeTruthy();
    await expect(migration.previewClaim(tokenDoc.token)).rejects.toThrow(/invalid or has expired/);
    // and they can sign in normally
    expect((await partnerService.login('ada@swift.test', 'Passw0rd123')).partnerId).toBe(ada.id);

    const detail = await migration.getBatch(batch.id);
    expect(detail.batch).toMatchObject({ partners: 2, invited: 2, claimed: 1 });
  });
});
