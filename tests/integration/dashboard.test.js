/* eslint-disable prettier/prettier */
/**
 * Admin dashboard figures (counted and summed in the database).
 *   npx jest tests/integration/dashboard.test.js
 */
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

process.env.NODE_ENV = 'test';
process.env.MONGODB_URL = process.env.MONGODB_URL || 'mongodb://127.0.0.1/unused';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const { Order } = require('../../src/models');
const dashboard = require('../../src/services/dashboard.service');

let mongo;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), { useNewUrlParser: true, useUnifiedTopology: true });
});
afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const thisMonth = () => { const d = new Date(); d.setDate(Math.min(d.getDate(), 2)); return d; };
const lastMonth = () => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); d.setDate(10); return d; };

test('income totals by service, ignoring costs that are not numbers', async () => {
  await Order.collection.insertMany([
    { orderType: 'package', status: 'completed', orderCost: '1500' },
    { orderType: 'package', status: 'completed', orderCost: '500' },
    { orderType: 'haulage', status: 'completed', orderCost: '20000' },
    { orderType: 'buyForMe', status: 'completed', orderCost: 'n/a' },
    { orderType: 'bookARide', status: 'canceled', orderCost: '900' },
    { orderType: 'bookARide', status: 'completed', orderCost: '700' },
  ]);
  expect(await dashboard.totalIncome()).toEqual({
    totalCost: 22700, sendAPackageTotalCost: 2000, buyForMeTotalCost: 0, haulageTotalCost: 20000, bookARideTotalCost: 700,
  });
});

test('order counts and month-on-month change', async () => {
  await Order.collection.deleteMany({});
  await Order.collection.insertMany([
    { orderType: 'package', status: 'completed', created_at: thisMonth() },
    { orderType: 'package', status: 'processing', created_at: thisMonth() },
    { orderType: 'package', status: 'completed', created_at: lastMonth() },
    { orderType: 'package', status: 'completed', created_at: lastMonth() },
    { orderType: 'package', status: 'completed', created_at: lastMonth() },
    { orderType: 'package', status: 'completed', created_at: lastMonth() },
    { orderType: 'haulage', status: 'canceled', created_at: thisMonth() },
  ]);
  expect(await dashboard.getOrders({ status: 'processing' })).toEqual({ total: 1 });
  expect(await dashboard.getOrders({ status: 'completed' })).toEqual({ total: 5 });
  // 4 last month, 2 this month: (4 - 2) / 4 = 50
  expect(await dashboard.getOrders({ orderType: 'package', timeFrame: 'monthly' })).toEqual({ total: 2, stats: 50 });
  expect(await dashboard.getOrders({ orderType: 'haulage', timeFrame: 'monthly' })).toEqual({ total: 1, stats: 0 });
});
