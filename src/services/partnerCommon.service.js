/* eslint-disable prettier/prettier */
/*
 * Shared helpers for the partner (DSO) programme: prices, settings, audit log,
 * notifications, Paystack and the registration-status calculation.
 */
const crypto = require('crypto');
const fs = require('fs');
const axios = require('axios');
const httpStatus = require('http-status');
const moment = require('moment');
const ApiError = require('../utils/ApiError');
const logger = require('../config/logger');
const cloudinary = require('../utils/cloudinary');
const {
  User, DSO, PartnerAsset, PartnerPayment, AssetSlot, AssetPrice, PartnerSetting, PartnerAuditLog,
} = require('../models');

const FRONTEND_URL = (process.env.FRONTEND_URL || 'https://www.carrygo.org').replace(/\/+$/, '');
const TERM_MONTHS = 12;

const DEFAULT_PRICES = [
  { assetType: 'motorcycle', label: 'Motorcycle', registrationFee: 10000, brandingFee: 10000, renewalFee: 10000, rebrandingFee: 10000 },
  { assetType: 'truck_van', label: 'Truck / Van', registrationFee: null, brandingFee: null, renewalFee: null, rebrandingFee: null },
  { assetType: 'sedan_suv', label: 'Sedan / SUV', registrationFee: null, brandingFee: null, renewalFee: null, rebrandingFee: null },
];

// ------------------------------------------------------------------ prices & settings

/** Creates the default price rows the first time (never overwrites admin edits). */
const ensureDefaultPrices = async () => {
  await Promise.all(
    DEFAULT_PRICES.map((p) =>
      AssetPrice.updateOne({ assetType: p.assetType }, { $setOnInsert: p }, { upsert: true })
    )
  );
};

const getPrices = async () => {
  await ensureDefaultPrices();
  const order = DEFAULT_PRICES.map((p) => p.assetType);
  const rows = await AssetPrice.find({});
  return rows.sort((a, b) => order.indexOf(a.assetType) - order.indexOf(b.assetType));
};

const getPrice = async (assetType) => {
  await ensureDefaultPrices();
  const price = await AssetPrice.findOne({ assetType });
  if (!price) throw new ApiError(httpStatus.BAD_REQUEST, 'Unknown asset type');
  return price;
};

const getSettings = async () => {
  const settings = await PartnerSetting.findOneAndUpdate(
    { key: 'default' },
    { $setOnInsert: { key: 'default' } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
  return settings;
};

// ------------------------------------------------------------------ audit

/**
 * Record an action. Never throws: logging must not break the action itself.
 */
const audit = async ({ actorId, actorType, action, targetType, targetId, partnerId, meta }) => {
  try {
    await PartnerAuditLog.create({ actorId, actorType, action, targetType, targetId, partnerId, meta: meta || {} });
  } catch (error) {
    logger.error(`[partner-audit] ${action}: ${error.message}`);
  }
};

// ------------------------------------------------------------------ notifications

const escapeHtml = (text) =>
  String(text == null ? '' : text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const emailLayout = (title, bodyHtml) =>
  `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#0f172a">` +
  `<h2 style="color:#0048ae">${escapeHtml(title)}</h2>${bodyHtml}` +
  `<p style="color:#64748b;font-size:13px;margin-top:32px">CarryGo Partner Programme</p></div>`;

const button = (href, label) =>
  `<p><a href="${escapeHtml(href)}" style="display:inline-block;background:#0048ae;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">${escapeHtml(label)}</a></p>`;

/** Sends an email; failures are logged, never thrown. */
const notifyEmail = async (to, subject, text, html) => {
  if (!to || process.env.NODE_ENV === 'test') return;
  try {
    // required lazily: email.service pulls in config that tests don't need
    // eslint-disable-next-line global-require
    const emailService = require('./email.service');
    await emailService.sendEmail(to, subject, text, html);
  } catch (error) {
    logger.error(`[partner-email] "${subject}" to ${to} failed: ${error.message}`);
  }
};

/** Sends an SMS through Kudi; failures are logged, never thrown. */
const notifySms = async (phone, message) => {
  if (!phone || process.env.NODE_ENV === 'test') return;
  try {
    // eslint-disable-next-line global-require
    const otpService = require('./otp.service');
    await otpService.sendSmsWithKudi(phone, message);
  } catch (error) {
    logger.error(`[partner-sms] to ${phone} failed: ${error.message}`);
  }
};

const partnerContactPhone = (dso, user) => (dso && (dso.callPhone || dso.whatsappPhone)) || (user && user.phone);

// ------------------------------------------------------------------ uploads

/**
 * Uploads a multer temp file to Cloudinary and removes the temp file.
 * @returns {Promise<string>} secure URL
 */
const uploadFile = async (file, folder) => {
  if (!file) throw new ApiError(httpStatus.BAD_REQUEST, 'No file uploaded');
  try {
    const result = await cloudinary.uploader.upload(file.path, { folder, resource_type: 'auto' });
    return result.secure_url;
  } finally {
    if (file.path) fs.unlink(file.path, () => {});
  }
};

// ------------------------------------------------------------------ Paystack

const paystackSecret = () => process.env.PAYSTACK_SECRET_KEY || process.env.PAYSTACK_KEY;

const paystack = {
  async initialize({ email, amountNaira, reference, callbackUrl, metadata }) {
    const { data } = await axios.post(
      'https://api.paystack.co/transaction/initialize',
      {
        email,
        amount: Math.round(amountNaira * 100), // kobo
        currency: 'NGN',
        reference,
        callback_url: callbackUrl,
        metadata,
        channels: ['card', 'bank_transfer'],
      },
      { headers: { Authorization: `Bearer ${paystackSecret()}` }, timeout: 20000 }
    );
    return data.data; // { authorization_url, access_code, reference }
  },
  async verify(reference) {
    const { data } = await axios.get(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      headers: { Authorization: `Bearer ${paystackSecret()}` },
      timeout: 20000,
    });
    return data.data;
  },
  /** Refunds a transaction in full, or part of it (amountNaira). */
  async refund(reference, amountNaira) {
    const body = { transaction: reference };
    if (amountNaira != null) body.amount = Math.round(amountNaira * 100);
    const { data } = await axios.post('https://api.paystack.co/refund', body, {
      headers: { Authorization: `Bearer ${paystackSecret()}` },
      timeout: 20000,
    });
    return data.data;
  },
  /** Nigerian banks: [{ name, code }]. */
  async listBanks() {
    const { data } = await axios.get('https://api.paystack.co/bank?country=nigeria&perPage=200', {
      headers: { Authorization: `Bearer ${paystackSecret()}` },
      timeout: 20000,
    });
    return (data.data || []).filter((b) => b.active !== false).map((b) => ({ name: b.name, code: b.code }));
  },
  /** The account holder's name for a bank account, or throws if it doesn't exist. */
  async resolveAccount(accountNumber, bankCode) {
    const { data } = await axios.get(
      `https://api.paystack.co/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
      { headers: { Authorization: `Bearer ${paystackSecret()}` }, timeout: 20000 }
    );
    return data.data; // { account_number, account_name }
  },
  /** True when the x-paystack-signature header matches HMAC-SHA512(rawBody, secret). */
  isValidSignature(rawBody, signature) {
    const secret = paystackSecret();
    if (!secret || !rawBody || !signature) return false;
    const expected = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(signature));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  },
};

// ------------------------------------------------------------------ partner lookup & status

const getPartner = async (partnerId) => {
  const [user, dso] = await Promise.all([User.findById(partnerId), DSO.findOne({ userId: String(partnerId) })]);
  if (!user || user.userType !== 'dso' || !dso) throw new ApiError(httpStatus.NOT_FOUND, 'Partner not found');
  return { user, dso };
};

const LIVE_STATUSES = ['pending_approval', 'active', 'inactive', 'removal_requested', 'transfer_pending'];

/**
 * Works out where a partner is in registration and saves it.
 * details_entered -> paid -> bikes_docs_pending -> under_review -> complete.
 * "complete" is sticky: adding more bikes later doesn't reopen registration.
 */
const recomputeRegistrationStatus = async (partnerId) => {
  const dso = await DSO.findOne({ userId: String(partnerId) });
  if (!dso || !dso.registrationStatus) return null;
  if (dso.registrationStatus === 'complete') return 'complete';

  const hasPaid = await PartnerPayment.exists({
    partnerId: String(partnerId),
    status: 'success',
    purpose: { $in: ['registration', 'asset_addition'] },
  });
  let status;
  if (!hasPaid) {
    status = 'details_entered';
  } else {
    const [slots, assets] = await Promise.all([
      AssetSlot.find({ partnerId: String(partnerId) }),
      PartnerAsset.find({ partnerId: String(partnerId), status: { $in: LIVE_STATUSES } }),
    ]);
    const unfilled = slots.reduce((n, s) => n + Math.max(s.quantityPaid - s.quantityUsed, 0), 0);
    if (!assets.length) status = 'paid';
    else if (unfilled === 0 && assets.every((a) => a.approvedAt)) status = 'complete';
    else if (unfilled === 0 && assets.every((a) => a.approvedAt || a.docsStatus === 'submitted')) status = 'under_review';
    else status = 'bikes_docs_pending';
  }

  if (status !== dso.registrationStatus) {
    dso.registrationStatus = status;
    if (status === 'complete') {
      dso.completedAt = new Date();
      if (!dso.partnershipStart) dso.partnershipStart = new Date();
    }
    await dso.save();
  }
  return status;
};

const STATUS_MESSAGES = {
  details_entered: 'Details saved. Make your payment to unlock your dashboard.',
  paid: 'Paid, 90% complete: add your bikes and upload vehicle documents.',
  bikes_docs_pending: 'Paid, 90% complete: add your bikes and upload vehicle documents.',
  under_review: 'Everything is in. CarryGo is reviewing your bikes and documents.',
  complete: 'Registration complete.',
};

const addTerm = (from) => moment(from).add(TERM_MONTHS, 'months').toDate();

const randomCode = (length) => {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out;
};

/**
 * A bike's sticker code: CG + 6 characters that are easy to read aloud and
 * type (no 0/O/1/I). Never reuses a live or cancelled code.
 */
const newShortCode = async () => {
  for (let i = 0; i < 10; i += 1) {
    const code = `CG${randomCode(6)}`;
    // eslint-disable-next-line no-await-in-loop
    if (!(await PartnerAsset.exists({ $or: [{ shortCode: code }, { 'retiredCodes.code': code }] }))) return code;
  }
  throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Could not generate a bike code');
};

/** Public URL behind a bike's QR sticker. */
const bikeUrl = (code) => `${FRONTEND_URL}/b/${encodeURIComponent(code)}`;

module.exports = {
  FRONTEND_URL,
  TERM_MONTHS,
  LIVE_STATUSES,
  STATUS_MESSAGES,
  ensureDefaultPrices,
  getPrices,
  getPrice,
  getSettings,
  audit,
  escapeHtml,
  emailLayout,
  button,
  notifyEmail,
  notifySms,
  partnerContactPhone,
  uploadFile,
  paystack,
  getPartner,
  recomputeRegistrationStatus,
  addTerm,
  randomCode,
  newShortCode,
  bikeUrl,
};
