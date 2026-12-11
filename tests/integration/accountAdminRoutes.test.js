/* eslint-disable prettier/prettier */
/**
 * The Delete accounts endpoints end to end, through the Express app.
 *   npx jest tests/integration/accountAdminRoutes.test.js
 */
const mongoose = require('mongoose');
const moment = require('moment');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';
process.env.MONGODB_URL = process.env.MONGODB_URL || 'mongodb://127.0.0.1/unused';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
process.env.CG_KEY = 'test-cg-key';
process.env.FLUTTERWAVE_PUBLIC_KEY = 'FLWPUBK_TEST-x';
process.env.FLUTTERWAVE_SECRET_KEY = 'FLWSECK_TEST-x';

jest.mock('zeptomail', () => ({ SendMailClient: jest.fn() }));
jest.mock('africastalking', () => () => ({ SMS: { send: jest.fn() } }));
jest.mock('@inspector-apm/inspector-nodejs', () => () => ({ expressMiddleware: () => (req, res, next) => next() }));
jest.mock('../../src/utils/websocket', () => ({}));

const app = require('../../src/app');
const { User, DSO } = require('../../src/models');
const tokenService = require('../../src/services/token.service');
const { tokenTypes } = require('../../src/config/tokens');

let mongo;
let admin;
let headers;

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
  const token = tokenService.generateToken(admin.id, moment().add(30, 'minutes'), tokenTypes.ACCESS);
  headers = { 'cg-key': 'test-cg-key', Authorization: `Bearer ${token}` };
});

test('finds and deletes accounts over HTTP', async () => {
  const rider = await User.create({ email: 'rider@example.com', phone: '+2348112187545', userType: 'rider', status: 'active', password: 'password1' });
  const dsoUser = await User.create({ email: 'dso@example.com', phone: '08146316079', userType: 'dso', status: 'pending' });
  await DSO.create({ userId: dsoUser.id, registrationStatus: 'complete' });

  const found = await request(app).post('/v1/web/admin-accounts/lookup').set(headers)
    .send({ identifiers: ['08112187545', '08146316079', 'nobody@example.com'] });
  expect(found.status).toBe(200);
  expect(found.body.data.results.map((r) => r.accounts.length)).toEqual([1, 1, 0]);

  const deleted = await Promise.all([rider, dsoUser].map((user) =>
    request(app).post(`/v1/web/admin-accounts/${user.id}/delete`).set(headers).send({ reason: 'Asked to leave' })));
  deleted.forEach((res) => {
    expect(res.status).toBe(200);
    expect(res.body.data.account.status).toBe('deleted');
  });

  const noReason = await User.create({ email: 'c@example.com', status: 'active' });
  const res = await request(app).post(`/v1/web/admin-accounts/${noReason.id}/delete`).set(headers).send({});
  expect(res.status).toBe(200);
});

test('deletes accounts whose stored data no longer passes validation', async () => {
  // Older records can break today's schema rules (e.g. a short password, a bad DSO field).
  const { insertedId } = await User.collection.insertOne({ email: 'old@example.com', phone: '+2348034041916', userType: 'dso', status: 'active', password: 'short', createdAt: new Date() });
  await DSO.collection.insertOne({ userId: String(insertedId), registrationStatus: 'complete', partnerStatus: 'weird' });
  const oldDso = () => DSO.collection.findOne({ userId: String(insertedId) });
  const res = await request(app).post(`/v1/web/admin-accounts/${insertedId}/delete`).set(headers).send({ reason: '' });
  expect(res.body.message).toBe('Account deleted');
  expect(res.status).toBe(200);
  expect((await oldDso()).partnerStatus).toBe('removed');
});

test('an old record without a phone or with odd fields still shows up and deletes', async () => {
  const { insertedId } = await User.collection.insertOne({ email: 'legacy@example.com', status: 'active', password: '123' });
  const found = await request(app).post('/v1/web/admin-accounts/lookup').set(headers).send({ identifiers: ['legacy@example.com'] });
  expect(found.status).toBe(200);
  const res = await request(app).post(`/v1/web/admin-accounts/${insertedId}/delete`).set(headers).send({});
  expect(res.status).toBe(200);
  const saved = await User.collection.findOne({ _id: insertedId });
  expect(saved).toMatchObject({ status: 'deleted', deletedEmail: 'legacy@example.com', password: '123' });
});
