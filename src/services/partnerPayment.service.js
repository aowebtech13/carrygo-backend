/* eslint-disable prettier/prettier */
/*
 * Partner payments through Paystack. The client never confirms a payment:
 * only a signed webhook, or a server-side call to Paystack's verify API,
 * can mark one successful. Fulfilment (slots, renewals) runs exactly once.
 */
const crypto = require('crypto');
const httpStatus = require('http-status');
const moment = require('moment');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const { PartnerAsset, PartnerPayment, AssetSlot } = require('../models');
const common = require('./partnerCommon.service');
const licenceService = require('./partnerLicence.service');

const MAX_QUANTITY = 100;

const newReference = () => `CGP-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

/**
 * Prices a payment on the server (never trust a client amount).
 * @returns {Promise<object>} { purpose, assetType, quantity, assetIds, rebranding, fees..., amount, lines }
 */
const quote = async (partnerId, body) => {
  const { dso } = await common.getPartner(partnerId);
  const { purpose } = body;

  if (purpose === 'registration' || purpose === 'asset_addition') {
    const isFirst = !dso.registrationStatus || dso.registrationStatus === 'details_entered';
    if (purpose === 'registration' && !isFirst) throw new ApiError(httpStatus.BAD_REQUEST, 'Registration is already paid. Add more bikes from your dashboard.');
    if (purpose === 'asset_addition' && isFirst) throw new ApiError(httpStatus.BAD_REQUEST, 'Complete your registration payment first');
    const quantity = parseInt(body.quantity, 10);
    if (!quantity || quantity < 1 || quantity > MAX_QUANTITY) throw new ApiError(httpStatus.BAD_REQUEST, `Quantity must be between 1 and ${MAX_QUANTITY}`);
    const price = await common.getPrice(body.assetType);
    if (!price.isPriced()) throw new ApiError(httpStatus.BAD_REQUEST, `${price.label} registration isn't available yet`);
    const registrationFee = price.registrationFee * quantity;
    const brandingFee = price.brandingFee * quantity;
    return {
      purpose,
      assetType: price.assetType,
      quantity,
      assetIds: [],
      rebranding: false,
      registrationFee,
      brandingFee,
      renewalFee: 0,
      rebrandingFee: 0,
      amount: registrationFee + brandingFee,
      lines: [
        { label: `Registration × ${quantity}`, unit: price.registrationFee, amount: registrationFee },
        { label: `Branding × ${quantity}`, unit: price.brandingFee, amount: brandingFee },
      ],
    };
  }

  if (purpose === 'renewal') {
    const ids = [...new Set((body.assetIds || []).map(String))];
    if (!ids.length) throw new ApiError(httpStatus.BAD_REQUEST, 'Choose at least one bike to renew');
    const assets = await PartnerAsset.find({ _id: { $in: ids }, partnerId: String(partnerId) });
    if (assets.length !== ids.length) throw new ApiError(httpStatus.BAD_REQUEST, 'One or more bikes were not found');
    const now = new Date();
    let renewalFee = 0;
    let rebrandingFee = 0;
    const lines = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const asset of assets) {
      if (!asset.approvedAt || ['removed', 'transferred'].includes(asset.status)) {
        throw new ApiError(httpStatus.BAD_REQUEST, `${asset.plateNumber || 'This bike'} can't be renewed`);
      }
      if (asset.termState(now) === 'active') {
        throw new ApiError(httpStatus.BAD_REQUEST, `${asset.plateNumber} isn't due for renewal yet (renewal opens 30 days before expiry)`);
      }
      // eslint-disable-next-line no-await-in-loop
      const price = await common.getPrice(asset.assetType);
      if (price.renewalFee == null) throw new ApiError(httpStatus.BAD_REQUEST, `Renewal for ${price.label} isn't available yet`);
      renewalFee += price.renewalFee;
      lines.push({ label: `Renewal · ${asset.plateNumber}`, unit: price.renewalFee, amount: price.renewalFee });
      if (body.rebranding) {
        if (price.rebrandingFee == null) throw new ApiError(httpStatus.BAD_REQUEST, `Rebranding for ${price.label} isn't available yet`);
        rebrandingFee += price.rebrandingFee;
        lines.push({ label: `Rebranding · ${asset.plateNumber}`, unit: price.rebrandingFee, amount: price.rebrandingFee });
      }
    }
    return {
      purpose,
      assetType: assets[0].assetType,
      quantity: assets.length,
      assetIds: ids,
      rebranding: !!body.rebranding,
      registrationFee: 0,
      brandingFee: 0,
      renewalFee,
      rebrandingFee,
      amount: renewalFee + rebrandingFee,
      lines,
    };
  }

  throw new ApiError(httpStatus.BAD_REQUEST, 'Unknown payment purpose');
};

/** Creates a pending payment and a Paystack checkout. */
const initialize = async (partnerId, body) => {
  const { user, dso } = await common.getPartner(partnerId);
  if (dso.partnerStatus === 'removed') throw new ApiError(httpStatus.FORBIDDEN, 'This partnership has been removed');
  if (dso.partnerStatus === 'locked' && body.purpose !== 'renewal') {
    throw new ApiError(httpStatus.FORBIDDEN, 'Your partnership is locked. Renew your bikes or contact CarryGo.');
  }
  const q = await quote(partnerId, body);
  const reference = newReference();
  const payment = await PartnerPayment.create({ partnerId: String(partnerId), reference, ...q, status: 'pending' });

  let checkout;
  try {
    checkout = await common.paystack.initialize({
      email: user.email,
      amountNaira: q.amount,
      reference,
      callbackUrl: `${common.FRONTEND_URL}/partner/payment/callback`,
      metadata: { paymentId: payment.id, partnerId: String(partnerId), purpose: q.purpose },
    });
  } catch (error) {
    payment.status = 'failed';
    await payment.save();
    logger.error(`[partner-payment] Paystack initialize failed: ${error.message}`);
    throw new ApiError(httpStatus.BAD_GATEWAY, 'Could not start the payment with Paystack. Please try again.');
  }
  payment.authorizationUrl = checkout.authorization_url;
  await payment.save();
  await common.audit({ actorId: String(partnerId), actorType: 'partner', action: 'payment.started', targetType: 'payment', targetId: payment.id, partnerId: String(partnerId), meta: { purpose: q.purpose, amount: q.amount, reference } });
  return { reference, authorizationUrl: checkout.authorization_url, amount: q.amount, lines: q.lines };
};

// ------------------------------------------------------------------ fulfilment

const sendLoginLink = async (user, subject, intro) => {
  // required lazily to avoid a require cycle (partner.service uses this file)
  // eslint-disable-next-line global-require
  const partnerService = require('./partner.service');
  const link = await partnerService.createLoginLink(user.id);
  await common.notifyEmail(
    user.email,
    subject,
    `${intro}\n\nOpen your dashboard: ${link}\n\nThis link works once and expires in 24 hours.`,
    common.emailLayout(subject, `<p>${common.escapeHtml(intro)}</p>${common.button(link, 'Open my dashboard')}<p style="color:#64748b;font-size:13px">This link works once and expires in 24 hours.</p>`)
  );
};

const fulfil = async (payment) => {
  const { partnerId } = payment;
  const { user, dso } = await common.getPartner(partnerId);

  if (payment.purpose === 'registration' || payment.purpose === 'asset_addition') {
    await AssetSlot.updateOne(
      { paymentId: payment.id },
      { $setOnInsert: { partnerId, paymentId: payment.id, assetType: payment.assetType, quantityPaid: payment.quantity, quantityUsed: 0 } },
      { upsert: true }
    );
    if (!dso.registrationStatus || dso.registrationStatus === 'details_entered') {
      dso.registrationStatus = 'paid';
      dso.paidAt = payment.paidAt || new Date();
      await dso.save();
    }
    // Paid partners show up as DSOs (e.g. in the rider sign-up list, which hides 'incomplete').
    if (user.status === 'incomplete' || user.status === 'pending') {
      user.status = 'active';
      await user.save();
    }
    await common.recomputeRegistrationStatus(partnerId);
    const n = payment.quantity;
    await sendLoginLink(
      user,
      payment.purpose === 'registration' ? 'Payment confirmed: your CarryGo dashboard is ready' : 'Payment confirmed: add your new bikes',
      payment.purpose === 'registration'
        ? `Thanks, we've received your payment of ₦${payment.amount.toLocaleString('en-NG')} for ${n} bike${n === 1 ? '' : 's'}. Add your bikes' details and upload their documents from your dashboard.`
        : `Thanks, we've received your payment of ₦${payment.amount.toLocaleString('en-NG')}. You can now add ${n} more bike${n === 1 ? '' : 's'} from your dashboard.`
    );
  }

  if (payment.purpose === 'renewal') {
    const assets = await PartnerAsset.find({ _id: { $in: payment.assetIds }, partnerId });
    const now = new Date();
    // eslint-disable-next-line no-restricted-syntax
    for (const asset of assets) {
      const from = asset.termExpiry && asset.termExpiry > now ? asset.termExpiry : now;
      asset.termStart = from;
      asset.termExpiry = common.addTerm(from);
      asset.expiryAlertsSent = [];
      if (payment.rebranding) asset.rebrandingRequested = true;
      // eslint-disable-next-line no-await-in-loop
      await asset.save();
      // eslint-disable-next-line no-await-in-loop
      await common.audit({ actorType: 'paystack', action: 'asset.renewed', targetType: 'asset', targetId: asset.id, partnerId, meta: { termExpiry: asset.termExpiry, rebranding: payment.rebranding } });
    }
    await licenceService.syncLicence(partnerId, 'renewal');
    const plates = assets.map((a) => a.plateNumber).join(', ');
    await common.notifyEmail(
      user.email,
      'Renewal confirmed',
      `Your renewal for ${plates} is confirmed. Each bike's new expiry date is on your dashboard, and your CarryGo licence has been re-issued.${payment.rebranding ? ' CarryGo will contact you to schedule rebranding.' : ''}`,
      common.emailLayout('Renewal confirmed', `<p>Your renewal for <strong>${common.escapeHtml(plates)}</strong> is confirmed. Each bike's new expiry date is on your dashboard, and your CarryGo licence has been re-issued.</p>${payment.rebranding ? '<p>CarryGo will contact you to schedule rebranding.</p>' : ''}${common.button(`${common.FRONTEND_URL}/partner`, 'Open dashboard')}`)
    );
  }
};

/**
 * Marks a payment successful from Paystack transaction data and fulfils it once.
 * Safe to call repeatedly (webhook retries, status polling).
 * @returns {Promise<PartnerPayment|null>}
 */
const confirmFromPaystack = async (txn, source) => {
  if (!txn || !txn.reference) return null;
  const payment = await PartnerPayment.findOne({ reference: txn.reference });
  if (!payment) return null; // not a partner payment

  if (txn.status !== 'success') {
    if (payment.status === 'pending' && ['failed', 'abandoned'].includes(txn.status)) {
      payment.status = txn.status;
      await payment.save();
    }
    return payment;
  }
  const expectedKobo = Math.round(payment.amount * 100);
  if (Number(txn.amount) !== expectedKobo || (txn.currency && txn.currency !== 'NGN')) {
    logger.error(`[partner-payment] amount mismatch on ${payment.reference}: got ${txn.amount} ${txn.currency}, expected ${expectedKobo} NGN`);
    await common.audit({ actorType: 'paystack', action: 'payment.amount_mismatch', targetType: 'payment', targetId: payment.id, partnerId: payment.partnerId, meta: { got: txn.amount, expected: expectedKobo } });
    return payment;
  }

  await PartnerPayment.updateOne(
    { _id: payment._id, status: { $ne: 'success' } },
    { $set: { status: 'success', paidAt: txn.paid_at ? new Date(txn.paid_at) : new Date(), method: txn.channel } }
  );
  // Claim fulfilment atomically so concurrent webhook + poll can't both run it.
  const claimed = await PartnerPayment.findOneAndUpdate(
    { _id: payment._id, fulfilledAt: null },
    { $set: { fulfilledAt: new Date() } },
    { new: true }
  );
  if (claimed) {
    try {
      await fulfil(claimed);
      await common.audit({ actorType: 'paystack', action: 'payment.confirmed', targetType: 'payment', targetId: claimed.id, partnerId: claimed.partnerId, meta: { source, amount: claimed.amount, purpose: claimed.purpose, reference: claimed.reference } });
    } catch (error) {
      // release the claim so a retry can fulfil it
      await PartnerPayment.updateOne({ _id: claimed._id }, { $set: { fulfilledAt: null } });
      throw error;
    }
  }
  return PartnerPayment.findById(payment._id);
};

/** Paystack webhook entry point. */
const handleWebhook = async (rawBody, signature, event) => {
  if (!common.paystack.isValidSignature(rawBody, signature)) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'Invalid signature');
  }
  if (event && event.event === 'charge.success') {
    await confirmFromPaystack(event.data, 'webhook');
  }
};

/**
 * Payment status for the confirmation page. If the webhook hasn't arrived yet,
 * asks Paystack directly (server-to-server) instead of trusting the browser.
 */
const getStatus = async (partnerId, reference) => {
  let payment = await PartnerPayment.findOne({ reference: String(reference), partnerId: String(partnerId) });
  if (!payment) throw new ApiError(httpStatus.NOT_FOUND, 'Payment not found');
  if (payment.status === 'pending' && moment().diff(payment.createdAt, 'hours') < 48) {
    try {
      const txn = await common.paystack.verify(payment.reference);
      payment = (await confirmFromPaystack(txn, 'verify')) || payment;
    } catch (error) {
      logger.warn(`[partner-payment] verify ${payment.reference} failed: ${error.message}`);
    }
  }
  const { dso } = await common.getPartner(partnerId);
  return {
    reference: payment.reference,
    status: payment.status,
    purpose: payment.purpose,
    amount: payment.amount,
    quantity: payment.quantity,
    assetType: payment.assetType,
    paidAt: payment.paidAt,
    registrationStatus: dso.registrationStatus,
  };
};

const listPayments = (partnerId) =>
  PartnerPayment.find({ partnerId: String(partnerId), status: { $ne: 'pending' } }).sort({ createdAt: -1 }).limit(100);

module.exports = { quote, initialize, confirmFromPaystack, handleWebhook, getStatus, listPayments };
