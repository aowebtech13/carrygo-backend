/* eslint-disable prettier/prettier */
/**
 * SMS OTP switch (SMS_OTP_ENABLED). Runs against an in-memory MongoDB:
 *   npx jest tests/integration/smsOtp.test.js
 */
const mongoose = require('mongoose');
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
const otpService = require('../../src/services/otp.service');
const { OTP } = require('../../src/models');

const headers = { 'cg-key': 'test-cg-key' };
let mongo;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { useNewUrlParser: true, useUnifiedTopology: true });
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

afterEach(() => {
  delete process.env.SMS_OTP_ENABLED;
});

describe('while SMS OTP is off (the default)', () => {
  test('the website is told codes are off', async () => {
    const res = await request(app).get('/v1/web/auth/otp/settings');
    expect(res.body.data).toEqual({ smsOtp: false });
  });

  test('no text is sent and any code is accepted for a phone number', async () => {
    const sms = jest.spyOn(otpService, 'sendSmsWithKudi');
    const sent = await request(app).post('/v1/web/auth/otp/send').set(headers).send({ mobileNumber: '+2348031234567' });
    expect(sent.status).toBe(200);
    expect(sms).not.toHaveBeenCalled();
    expect(await OTP.countDocuments({})).toBe(0);
    const verified = await request(app).post('/v1/web/auth/otp/verify').set(headers).send({ mobileNumber: '+2348031234567', otp: '000000' });
    expect(verified.status).toBe(201);
  });

  test('email codes are still checked', async () => {
    await expect(otpService.verifyOtp('someone@example.com', '000000')).rejects.toMatchObject({ statusCode: 401 });
  });
});

describe('when SMS OTP is switched on', () => {
  test('phone codes are checked again', async () => {
    process.env.SMS_OTP_ENABLED = 'true';
    const res = await request(app).get('/v1/web/auth/otp/settings');
    expect(res.body.data).toEqual({ smsOtp: true });
    const verified = await request(app).post('/v1/web/auth/otp/verify').set(headers).send({ mobileNumber: '+2348031234567', otp: '000000' });
    expect(verified.status).toBe(401);
  });
});
