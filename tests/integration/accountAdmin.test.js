/* eslint-disable prettier/prettier */
/**
 * Admin "Delete accounts" tool. Runs against an in-memory MongoDB:
 *   npx jest tests/integration/accountAdmin.test.js
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';
process.env.MONGODB_URL = process.env.MONGODB_URL || 'mongodb://127.0.0.1/unused';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const { User, Token, DSO, SubAdmin } = require('../../src/models');
const accounts = require('../../src/services/accountAdmin.service');
const { jwtStrategy } = require('../../src/config/passport');
const { tokenTypes } = require('../../src/config/tokens');

let mongo;
let admin;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { useNewUrlParser: true, useUnifiedTopology: true });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

beforeEach(async () => {
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
  admin = await User.create({ email: 'admin@carrygo.test', userType: 'admin', status: 'active' });
});

const verifyJwt = (userId) => new Promise((resolve) => {
  // eslint-disable-next-line no-underscore-dangle
  jwtStrategy._verify({ sub: userId, type: tokenTypes.ACCESS }, (err, user) => resolve(user));
});

describe('looking up accounts', () => {
  test('finds accounts by email or by any way of writing the phone number', async () => {
    await User.create({ email: 'rider@example.com', phone: '+2348112187545', userType: 'rider', status: 'active', firstName: 'Ruth' });
    const results = await accounts.lookup(['08112187545', 'RIDER@example.com', 'nobody@example.com', ' ']);
    expect(results).toHaveLength(3);
    expect(results[0].accounts[0]).toMatchObject({ email: 'rider@example.com', userType: 'rider', name: 'Ruth' });
    expect(results[1].accounts).toHaveLength(1);
    expect(results[2].accounts).toHaveLength(0);
  });
});

describe('deleting an account', () => {
  test('closes the account, signs it out and frees its email and phone', async () => {
    const rider = await User.create({ email: 'rider@example.com', phone: '+2348112187545', userType: 'rider', status: 'active' });
    await Token.create({ token: 'refresh', user: rider.id, type: tokenTypes.REFRESH, expires: new Date(Date.now() + 1e6) });
    expect(await verifyJwt(rider.id)).toBeTruthy();

    const result = await accounts.deleteAccount(rider.id, admin, 'Asked to be removed');
    expect(result).toMatchObject({ status: 'deleted', email: 'rider@example.com', phone: '+2348112187545' });

    const saved = await User.findById(rider.id);
    expect(saved).toMatchObject({ status: 'deleted', deletedEmail: 'rider@example.com', deletedPhone: '+2348112187545', deleteReason: 'Asked to be removed' });
    expect(saved.email).not.toBe('rider@example.com');
    expect(saved.phone).toBe(`deleted-${rider.id}`);
    expect(await Token.countDocuments({ user: rider.id })).toBe(0);
    expect(await verifyJwt(rider.id)).toBe(false);

    expect(await User.isEmailTaken('rider@example.com')).toBe(false);
    expect(await User.isPhoneNumberTaken('08112187545')).toBe(false);
    // still findable afterwards, shown as deleted
    const [found] = await accounts.lookup(['rider@example.com']);
    expect(found.accounts[0]).toMatchObject({ id: rider.id, status: 'deleted' });
    await expect(accounts.deleteAccount(rider.id, admin)).rejects.toMatchObject({ statusCode: 400 });
  });

  test('removes a DSO from the partner programme', async () => {
    const dsoUser = await User.create({ email: 'dso@example.com', userType: 'dso', status: 'active' });
    await DSO.create({ userId: dsoUser.id, registrationStatus: 'complete' });
    await accounts.deleteAccount(dsoUser.id, admin);
    expect((await DSO.findOne({ userId: dsoUser.id })).partnerStatus).toBe('removed');
  });

  test('refuses admin accounts and your own account', async () => {
    const sub = await User.create({ email: 'sub@carrygo.test', userType: 'sub-admin', status: 'active' });
    await expect(accounts.deleteAccount(sub.id, admin)).rejects.toMatchObject({ statusCode: 400 });
    await expect(accounts.deleteAccount(admin.id, admin)).rejects.toMatchObject({ statusCode: 400 });
  });

  test('sub-admins need the privilege for that kind of account', async () => {
    const sub = await User.create({ email: 'sub@carrygo.test', userType: 'sub-admin', status: 'active' });
    await SubAdmin.create({ adminId: admin.id, userId: sub.id, accountType: 'sub-admin', privileges: ['Riders'] });
    const customer = await User.create({ email: 'c@example.com', status: 'active' });
    const rider = await User.create({ email: 'r@example.com', userType: 'rider', status: 'active' });
    await expect(accounts.deleteAccount(customer.id, sub)).rejects.toMatchObject({ statusCode: 403 });
    await expect(accounts.deleteAccount(rider.id, sub)).resolves.toMatchObject({ status: 'deleted' });
  });
});
