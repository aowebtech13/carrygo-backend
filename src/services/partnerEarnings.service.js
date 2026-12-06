/* eslint-disable prettier/prettier, no-param-reassign */
/*
 * Phase 4 (PRD S9): customers pay for scan-to-book deliveries through CarryGo
 * (Paystack), CarryGo keeps its commission, and the partner's share goes into a
 * ledger that CarryGo pays out to their bank account.
 *
 * Money rules
 *  - Cash is still allowed. On a delivered cash job the partner owes CarryGo the
 *    flat cash-job fee (0 by default), taken off their next payout.
 *  - A paid job earns the partner (agreed price - commission) once it's delivered.
 *  - A paid job cancelled before pickup is refunded in full automatically.
 *    After pickup, CarryGo decides (admin refund).
 *  - Payments are confirmed from Paystack only: on return, by webhook, or by the
 *    reconciler. Each payment is applied once, however often it's confirmed.
 */
const crypto = require('crypto');
const moment = require('moment');
const httpStatus = require('http-status');
const mongoose = require('mongoose');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const {
  DSO, User, DeliveryRequest, DeliveryMessage, DeliveryJob, DeliveryPayment, PartnerLedger, PartnerPayout,
} = require('../models');
const common = require('./partnerCommon.service');

const PENDING_WINDOW_HOURS = 48;
const REUSE_CHECKOUT_MINUTES = 30;
const PAYABLE_STATUSES = ['agreed', 'accepted', 'picked_up'];

const naira = (n) => `₦${Number(n).toLocaleString('en-NG')}`;
const businessNameOf = (dso) => (dso && (dso.businessName || dso.companyName)) || 'CarryGo partner';
/** Paystack needs an email; customers only give a phone number. */
const customerEmail = (phone) => `${String(phone || 'customer').replace(/\D/g, '') || 'customer'}@customers.carrygo.org`;
const partnerShare = (job) => Math.max(0, (job.agreedPrice || 0) - (job.commission || 0));
const chatLink = (requestId) => `${common.FRONTEND_URL}/d/${requestId}`;

const systemMessage = async (requestId, body) => {
  const message = await DeliveryMessage.create({ requestId: String(requestId), senderType: 'system', kind: 'event', body });
  await DeliveryRequest.updateOne({ _id: requestId }, { $set: { lastMessageAt: message.createdAt, lastMessageBy: 'system' } });
};

const notifyPartner = async (partnerId, subject, text, link) => {
  try {
    const { user, dso } = await common.getPartner(partnerId);
    const url = link || `${common.FRONTEND_URL}/partner/earnings`;
    await Promise.all([
      common.notifyEmail(user.email, subject, `${text}\n\n${url}`, common.emailLayout(subject, `<p>${common.escapeHtml(text)}</p>${common.button(url, 'Open dashboard')}`)),
      common.notifySms(common.partnerContactPhone(dso, user), `CarryGo: ${text}`),
    ]);
  } catch (e) {
    // partner may have been removed; money records are unaffected
  }
};

// ------------------------------------------------------------------ ledger

/** Adds a ledger entry once; a repeat with the same key is ignored. */
const addEntry = async (doc) => {
  try {
    return await PartnerLedger.create(doc);
  } catch (error) {
    if (error && error.code === 11000) return null; // already recorded
    throw error;
  }
};

const balanceOf = async (partnerId) => {
  const [row] = await PartnerLedger.aggregate([{ $match: { partnerId: String(partnerId) } }, { $group: { _id: null, total: { $sum: '$amount' } } }]);
  return row ? row.total : 0;
};

const plateOf = async (job) => {
  const request = await DeliveryRequest.findById(job.requestId).select('plateNumber');
  return request && request.plateNumber;
};

/**
 * Books a delivered job into the partner's ledger. Safe to call again (e.g. a
 * payment that confirms after delivery): entries are keyed per job.
 */
const settleJob = async (job) => {
  if (!job || job.status !== 'delivered') return;
  const plateNumber = await plateOf(job);
  const base = { partnerId: job.partnerId, jobId: job.id, plateNumber, createdBy: 'system' };
  if (job.paymentStatus === 'paid') {
    await addEntry({ ...base, type: 'job_earning', key: `earning:${job.id}`, amount: partnerShare(job), paymentId: job.paymentId, note: `Paid job, ${naira(job.agreedPrice)} less ${naira(job.commission)} commission` });
    // charged as cash first, then the customer's online payment confirmed: undo the fee
    const fee = await PartnerLedger.findOne({ key: `cashfee:${job.id}` });
    if (fee) await addEntry({ ...base, type: 'cash_fee_reversal', key: `cashfeerev:${job.id}`, amount: -fee.amount, note: 'Cash fee undone: the customer paid through CarryGo' });
    return;
  }
  if (job.paymentStatus === 'refunded' || !(job.cashFee > 0)) return;
  await addEntry({ ...base, type: 'cash_fee', key: `cashfee:${job.id}`, amount: -job.cashFee, note: `CarryGo fee on a cash job (${naira(job.agreedPrice)})` });
};

// ------------------------------------------------------------------ customer payments

/** Starts (or resumes) a Paystack checkout for a job's agreed price. */
const startPayment = async (request, job) => {
  if (!job) throw new ApiError(httpStatus.BAD_REQUEST, 'Agree a price first.');
  if (job.paymentStatus === 'paid') throw new ApiError(httpStatus.BAD_REQUEST, 'This delivery is already paid.');
  if (job.paymentStatus === 'refunded') throw new ApiError(httpStatus.BAD_REQUEST, 'This delivery was refunded.');
  if (!PAYABLE_STATUSES.includes(job.status)) throw new ApiError(httpStatus.BAD_REQUEST, job.status === 'delivered' ? 'This delivery is already done.' : 'This delivery was cancelled.');

  const reuseAfter = moment().subtract(REUSE_CHECKOUT_MINUTES, 'minutes').toDate();
  const open = await DeliveryPayment.findOne({ jobId: job.id, status: 'pending', amount: job.agreedPrice, createdAt: { $gte: reuseAfter }, authorizationUrl: { $ne: null } }).sort({ createdAt: -1 });
  if (open) return { authorizationUrl: open.authorizationUrl, reference: open.reference };

  const reference = `CGD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const email = customerEmail(job.customerPhone);
  let checkout;
  try {
    checkout = await common.paystack.initialize({
      email,
      amountNaira: job.agreedPrice,
      reference,
      callbackUrl: `${chatLink(request.id)}?paid=${encodeURIComponent(reference)}`,
      metadata: { kind: 'delivery', jobId: job.id, requestId: request.id, plateNumber: request.plateNumber },
    });
  } catch (error) {
    logger.error(`[delivery-payment] initialize failed: ${error.message}`);
    throw new ApiError(httpStatus.BAD_GATEWAY, 'Couldn’t start the payment. Try again in a moment, or pay cash.');
  }
  await DeliveryPayment.create({ jobId: job.id, requestId: request.id, partnerId: job.partnerId, amount: job.agreedPrice, email, reference, authorizationUrl: checkout.authorization_url });
  if (job.paymentStatus === 'not_applicable') await DeliveryJob.updateOne({ _id: job.id, paymentStatus: 'not_applicable' }, { $set: { paymentStatus: 'pending' } });
  return { authorizationUrl: checkout.authorization_url, reference };
};

/**
 * Refunds a paid job through Paystack.
 * @param {object} opts { amount (default: all), reason, by: 'system' | admin id, quiet: don't throw }
 */
const refundJob = async (job, { amount, reason, by = 'system', quiet = false } = {}) => {
  const payment = job.paymentId && (await DeliveryPayment.findById(job.paymentId));
  const fail = (msg) => {
    if (quiet) return null;
    throw new ApiError(httpStatus.BAD_REQUEST, msg);
  };
  if (!payment || payment.status !== 'success' || job.paymentStatus !== 'paid') return fail('This delivery wasn’t paid through CarryGo.');
  if (payment.refund && payment.refund.status === 'processed') return fail('This payment was already refunded.');
  const value = amount == null ? payment.amount : Math.round(amount);
  if (!(value > 0) || value > payment.amount) return fail(`Refund between ₦1 and ${naira(payment.amount)}.`);

  try {
    await common.paystack.refund(payment.reference, value === payment.amount ? undefined : value);
  } catch (error) {
    const detail = (error.response && error.response.data && error.response.data.message) || error.message;
    payment.refund = { status: 'failed', amount: value, reason, by, at: new Date(), error: detail };
    await payment.save();
    await common.audit({ actorId: by === 'system' ? undefined : by, actorType: by === 'system' ? 'system' : 'admin', action: 'delivery.refund_failed', targetType: 'job', targetId: job.id, partnerId: job.partnerId, meta: { amount: value, error: detail } });
    logger.error(`[delivery-payment] refund ${payment.reference} failed: ${detail}`);
    if (quiet) return null;
    throw new ApiError(httpStatus.BAD_GATEWAY, `Paystack couldn’t refund this payment: ${detail}`);
  }

  payment.refund = { status: 'processed', amount: value, reason, by, at: new Date() };
  await payment.save();
  const full = value === payment.amount;
  if (full) {
    job.paymentStatus = 'refunded';
    await job.save();
  }
  // take back whatever the partner had been credited for this job
  const earning = await PartnerLedger.findOne({ key: `earning:${job.id}` });
  if (earning) {
    await addEntry({
      partnerId: job.partnerId, type: 'refund_reversal', key: `refund:${job.id}`, amount: -Math.min(earning.amount, value),
      jobId: job.id, paymentId: payment.id, plateNumber: earning.plateNumber, note: `Customer refunded ${naira(value)}${reason ? `: ${reason}` : ''}`, createdBy: by,
    });
  }
  await systemMessage(job.requestId, `CarryGo refunded ${naira(value)} to the customer.`);
  await common.notifySms(job.customerPhone, `CarryGo: we've refunded ${naira(value)} for your delivery. It can take a few working days to reach your account.`);
  await common.audit({ actorId: by === 'system' ? undefined : by, actorType: by === 'system' ? 'system' : 'admin', action: 'delivery.refunded', targetType: 'job', targetId: job.id, partnerId: job.partnerId, meta: { amount: value, reason, full } });
  return payment;
};

/** Called by the delivery service whenever a job is cancelled. */
const onJobCancelled = async (job, previousStatus) => {
  if (job.paymentStatus !== 'paid') return;
  if (['agreed', 'accepted'].includes(previousStatus)) {
    await refundJob(job, { reason: 'Cancelled before pickup', quiet: true });
    return;
  }
  // after pickup CarryGo decides; flag it for staff
  await common.audit({ actorType: 'system', action: 'delivery.refund_review', targetType: 'job', targetId: job.id, partnerId: job.partnerId, meta: { previousStatus } });
};

/** Applies a successful payment to its job, once. */
const fulfil = async (payment) => {
  const job = await DeliveryJob.findById(payment.jobId);
  if (!job) return;
  job.paymentMethod = 'carrygo';
  job.paymentStatus = 'paid';
  job.paymentId = payment.id;
  job.commission = Math.round((job.agreedPrice * (job.commissionRate || 0)) / 100);
  await job.save();
  await systemMessage(job.requestId, `Paid ${naira(payment.amount)} through CarryGo. No cash needed.`);
  const request = await DeliveryRequest.findById(job.requestId).select('plateNumber');
  const plate = request && request.plateNumber;
  await common.notifySms(job.customerPhone, `CarryGo: payment of ${naira(payment.amount)} received for your delivery. Don't pay the rider cash. ${chatLink(job.requestId)}`);
  if (job.riderId) {
    const rider = await User.findById(job.riderId).select('phone');
    if (rider) await common.notifySms(rider.phone, `CarryGo: the customer for ${job.pickup} to ${job.dropoff} has paid online. Don't collect cash.`);
  }
  await notifyPartner(job.partnerId, 'Delivery paid through CarryGo', `The customer paid ${naira(payment.amount)} through CarryGo for ${plate || 'a delivery'}. Don't collect cash. You get ${naira(partnerShare(job))} once it's delivered.`, `${common.FRONTEND_URL}/partner/deliveries/${job.requestId}`);

  if (job.status === 'cancelled') await refundJob(job, { reason: 'Paid after the job was cancelled', quiet: true });
  else if (job.status === 'delivered') await settleJob(job);
};

/**
 * Confirms a delivery payment from Paystack transaction data. Returns null if
 * the reference isn't a delivery payment. Safe to call repeatedly.
 */
const confirmDeliveryPayment = async (txn, source) => {
  if (!txn || !txn.reference) return null;
  const payment = await DeliveryPayment.findOne({ reference: txn.reference });
  if (!payment) return null;
  if (txn.status !== 'success') return payment; // still open, or a declined card that can be retried

  const expectedKobo = Math.round(payment.amount * 100);
  if (Number(txn.amount) !== expectedKobo || (txn.currency && txn.currency !== 'NGN')) {
    logger.error(`[delivery-payment] amount mismatch on ${payment.reference}: got ${txn.amount} ${txn.currency}, expected ${expectedKobo} NGN`);
    await common.audit({ actorType: 'paystack', action: 'delivery.payment_mismatch', targetType: 'job', targetId: payment.jobId, partnerId: payment.partnerId, meta: { got: txn.amount, expected: expectedKobo } });
    return payment;
  }
  await DeliveryPayment.updateOne(
    { _id: payment._id, status: { $ne: 'success' } },
    { $set: { status: 'success', paidAt: txn.paid_at ? new Date(txn.paid_at) : new Date(), method: txn.channel } }
  );
  const claimed = await DeliveryPayment.findOneAndUpdate({ _id: payment._id, fulfilledAt: null }, { $set: { fulfilledAt: new Date() } }, { new: true });
  if (claimed) {
    try {
      await fulfil(claimed);
      await common.audit({ actorType: 'paystack', action: 'delivery.paid', targetType: 'job', targetId: claimed.jobId, partnerId: claimed.partnerId, meta: { source, amount: claimed.amount, reference: claimed.reference } });
    } catch (error) {
      await DeliveryPayment.updateOne({ _id: claimed._id }, { $set: { fulfilledAt: null } });
      throw error;
    }
  }
  return DeliveryPayment.findById(payment._id);
};

/** Customer came back from checkout: ask Paystack now instead of waiting for the reconciler. */
const checkPayment = async (request, reference) => {
  const payment = await DeliveryPayment.findOne({ reference: String(reference), requestId: request.id });
  if (!payment) throw new ApiError(httpStatus.NOT_FOUND, 'Payment not found');
  if (payment.status === 'pending') {
    try {
      await confirmDeliveryPayment(await common.paystack.verify(payment.reference), 'return');
    } catch (error) {
      logger.warn(`[delivery-payment] verify ${payment.reference} failed: ${error.message}`);
    }
  }
  return DeliveryPayment.findById(payment._id);
};

/** Every few minutes from partnerCron: confirm open checkouts, close stale ones. */
const reconcilePending = async (now = new Date()) => {
  const cutoff = moment(now).subtract(PENDING_WINDOW_HOURS, 'hours').toDate();
  const stale = await DeliveryPayment.find({ status: 'pending', createdAt: { $lt: cutoff } }).select('jobId');
  if (stale.length) {
    await DeliveryPayment.updateMany({ _id: { $in: stale.map((p) => p._id) } }, { $set: { status: 'abandoned' } });
    // eslint-disable-next-line no-restricted-syntax
    for (const p of stale) {
      // eslint-disable-next-line no-await-in-loop
      const stillOpen = await DeliveryPayment.exists({ jobId: p.jobId, status: 'pending' });
      // eslint-disable-next-line no-await-in-loop
      if (!stillOpen) await DeliveryJob.updateOne({ _id: p.jobId, paymentStatus: 'pending' }, { $set: { paymentStatus: 'not_applicable' } });
    }
  }
  const settleAfter = moment(now).subtract(1, 'minute').toDate();
  const pending = await DeliveryPayment.find({ status: 'pending', createdAt: { $gte: cutoff, $lte: settleAfter } }).limit(200);
  let confirmed = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const payment of pending) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const result = await confirmDeliveryPayment(await common.paystack.verify(payment.reference), 'reconcile');
      if (result && result.status === 'success') confirmed += 1;
    } catch (error) {
      logger.warn(`[delivery-payment] reconcile ${payment.reference} failed: ${error.message}`);
    }
  }
  return { checked: pending.length, confirmed, expired: stale.length };
};

// ------------------------------------------------------------------ partner: earnings and bank

const presentBank = (dso) => {
  const b = dso && dso.payoutBank;
  return b && b.accountNumber ? { bankCode: b.bankCode, bankName: b.bankName, accountNumber: b.accountNumber, accountName: b.accountName, verifiedAt: b.verifiedAt } : null;
};

const sumBy = async (match) => {
  const [row] = await PartnerLedger.aggregate([{ $match: match }, { $group: { _id: null, total: { $sum: '$amount' } } }]);
  return row ? row.total : 0;
};

/** Paid jobs not delivered yet: what the partner will earn when they are. */
const upcoming = async (partnerId) => {
  const jobs = await DeliveryJob.find({ partnerId: String(partnerId), paymentStatus: 'paid', status: { $in: PAYABLE_STATUSES } }).select('agreedPrice commission');
  return jobs.reduce((n, j) => n + partnerShare(j), 0);
};

const earningsFor = async (partnerId, { page = 1, limit = 30 } = {}) => {
  const pid = String(partnerId);
  const [dso, balance, entries, payouts, earned, fees, paidOut, upcomingTotal] = await Promise.all([
    DSO.findOne({ userId: pid }),
    balanceOf(pid),
    PartnerLedger.paginate({ partnerId: pid }, { sortBy: 'createdAt:desc', page, limit }),
    PartnerPayout.find({ partnerId: pid }).sort({ paidAt: -1 }).limit(20),
    sumBy({ partnerId: pid, type: { $in: ['job_earning', 'refund_reversal'] } }),
    sumBy({ partnerId: pid, type: { $in: ['cash_fee', 'cash_fee_reversal'] } }),
    sumBy({ partnerId: pid, type: 'payout' }),
    upcoming(pid),
  ]);
  return {
    balance,
    upcoming: upcomingTotal,
    totals: { earned, cashFees: fees ? -fees : 0, paidOut: paidOut ? -paidOut : 0 },
    bank: presentBank(dso),
    entries,
    payouts,
  };
};

let bankCache = { at: 0, banks: [] };
const listBanks = async () => {
  if (bankCache.banks.length && Date.now() - bankCache.at < 24 * 3600 * 1000) return bankCache.banks;
  try {
    const banks = await common.paystack.listBanks();
    bankCache = { at: Date.now(), banks };
    return banks;
  } catch (error) {
    if (bankCache.banks.length) return bankCache.banks;
    throw new ApiError(httpStatus.BAD_GATEWAY, 'Couldn’t load the list of banks. Try again in a moment.');
  }
};

const saveBank = async (partnerId, { bankCode, accountNumber }) => {
  const { dso } = await common.getPartner(partnerId);
  const bank = (await listBanks()).find((b) => b.code === String(bankCode));
  if (!bank) throw new ApiError(httpStatus.BAD_REQUEST, 'Choose your bank from the list.');
  let resolved;
  try {
    resolved = await common.paystack.resolveAccount(accountNumber, bankCode);
  } catch (error) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'We couldn’t find that account. Check the account number and bank.');
  }
  dso.payoutBank = { bankCode: bank.code, bankName: bank.name, accountNumber: String(accountNumber), accountName: resolved.account_name, verifiedAt: new Date() };
  await dso.save();
  await common.audit({ actorId: String(partnerId), actorType: 'partner', action: 'partner.bank_saved', targetType: 'partner', targetId: String(partnerId), partnerId: String(partnerId), meta: { bankName: bank.name, last4: String(accountNumber).slice(-4) } });
  return presentBank(dso);
};

// ------------------------------------------------------------------ admin: balances and payouts

const listBalances = async ({ view = 'owed', page = 1, limit = 30 } = {}) => {
  const having = { owed: { balance: { $gt: 0 } }, owing: { balance: { $lt: 0 } }, all: { balance: { $ne: 0 } } }[view] || { balance: { $gt: 0 } };
  const rows = await PartnerLedger.aggregate([
    { $group: { _id: '$partnerId', balance: { $sum: '$amount' }, lastEntryAt: { $max: '$createdAt' } } },
    { $match: having },
    { $sort: { balance: -1 } },
    { $skip: (page - 1) * limit },
    { $limit: limit },
  ]);
  const [{ count = 0 } = {}] = await PartnerLedger.aggregate([{ $group: { _id: '$partnerId', balance: { $sum: '$amount' } } }, { $match: having }, { $count: 'count' }]);
  const [{ owed = 0 } = {}] = await PartnerLedger.aggregate([{ $group: { _id: '$partnerId', balance: { $sum: '$amount' } } }, { $match: { balance: { $gt: 0 } } }, { $group: { _id: null, owed: { $sum: '$balance' } } }]);
  const dsos = await DSO.find({ userId: { $in: rows.map((r) => r._id) } });
  const dsoMap = new Map(dsos.map((d) => [d.userId, d]));
  return {
    results: rows.map((r) => ({ partnerId: r._id, businessName: businessNameOf(dsoMap.get(r._id)), balance: r.balance, lastEntryAt: r.lastEntryAt, bank: presentBank(dsoMap.get(r._id)) })),
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(count / limit)),
    totalResults: count,
    totalOwed: owed,
  };
};

const partnerLedgerForAdmin = async (partnerId, query) => {
  const { user, dso } = await common.getPartner(partnerId);
  return { partner: { id: user.id, businessName: businessNameOf(dso), email: user.email }, ...(await earningsFor(partnerId, query)) };
};

const recordPayout = async (adminUser, partnerId, { amount, reference, note }) => {
  const { dso } = await common.getPartner(partnerId);
  const value = Math.round(Number(amount));
  const balance = await balanceOf(partnerId);
  if (!(value > 0)) throw new ApiError(httpStatus.BAD_REQUEST, 'Enter the amount you sent.');
  if (value > balance) throw new ApiError(httpStatus.BAD_REQUEST, `That’s more than the ${naira(Math.max(balance, 0))} this partner is owed.`);
  const bank = presentBank(dso);
  const payout = await PartnerPayout.create({
    partnerId: String(partnerId), amount: value, reference, note, createdBy: adminUser.id,
    bank: bank ? { bankName: bank.bankName, accountNumber: bank.accountNumber, accountName: bank.accountName } : undefined,
  });
  await addEntry({ partnerId: String(partnerId), type: 'payout', key: `payout:${payout.id}`, amount: -value, payoutId: payout.id, note: `Paid to ${bank ? `${bank.bankName} ${bank.accountNumber.slice(-4).padStart(bank.accountNumber.length, '•')}` : 'partner'} · ref ${reference}`, createdBy: adminUser.id });
  await common.audit({ actorId: adminUser.id, actorType: 'admin', action: 'partner.payout', targetType: 'partner', targetId: String(partnerId), partnerId: String(partnerId), meta: { amount: value, reference } });
  await notifyPartner(partnerId, 'CarryGo sent your earnings', `CarryGo sent ${naira(value)} to your bank account${bank ? ` (${bank.bankName})` : ''}. Reference: ${reference}.`);
  return payout;
};

const isObjectId = (id) => mongoose.Types.ObjectId.isValid(String(id));

/** Admin refund from the delivery chat viewer. */
const adminRefund = async (adminUser, requestId, { amount, reason }) => {
  const request = isObjectId(requestId) && (await DeliveryRequest.findById(requestId));
  const job = request && request.jobId && (await DeliveryJob.findById(request.jobId));
  if (!job) throw new ApiError(httpStatus.NOT_FOUND, 'No job on this chat');
  await refundJob(job, { amount, reason, by: adminUser.id });
  return job;
};

/** Payment details shown to CarryGo in the chat viewer. */
const paymentSummary = async (job) => {
  const payment = job && job.paymentId && (await DeliveryPayment.findById(job.paymentId));
  if (!payment) return null;
  return { reference: payment.reference, amount: payment.amount, method: payment.method, paidAt: payment.paidAt, refund: payment.refund && payment.refund.status ? payment.refund : null };
};

module.exports = {
  customerEmail,
  partnerShare,
  balanceOf,
  settleJob,
  startPayment,
  confirmDeliveryPayment,
  checkPayment,
  reconcilePending,
  refundJob,
  onJobCancelled,
  earningsFor,
  listBanks,
  saveBank,
  listBalances,
  partnerLedgerForAdmin,
  recordPayout,
  adminRefund,
  paymentSummary,
};
