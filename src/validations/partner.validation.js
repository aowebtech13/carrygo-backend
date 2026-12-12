/* eslint-disable prettier/prettier */
const Joi = require('joi');
const { objectId, password } = require('./custom.validation');

const phone = Joi.string().trim().pattern(/^\+?[0-9 ]{7,16}$/).messages({ 'string.pattern.base': 'Enter a valid phone number' });
const assetType = Joi.string().valid('motorcycle', 'truck_van', 'sedan_suv');
const id = (name) => Joi.object().keys({ [name]: Joi.string().required().custom(objectId) });

const register = {
  body: Joi.object().keys({
    firstName: Joi.string().trim().max(80).required(),
    lastName: Joi.string().trim().max(80).required(),
    gender: Joi.string().valid('male', 'female').required(),
    businessName: Joi.string().trim().max(160).required(),
    businessAddress: Joi.string().trim().max(300).required(),
    areaOfOperation: Joi.string().valid('island', 'mainland').required(),
    email: Joi.string().email().required(),
    whatsappPhone: phone.required(),
    callPhone: phone.required(),
    cacNumber: Joi.string().trim().max(40).allow('', null),
    password: Joi.string().custom(password),
    // proof of email: the token from POST /partners/email/verify, or the OTP itself
    emailToken: Joi.string(),
    otp: Joi.alternatives().try(Joi.string(), Joi.number()),
  }).xor('emailToken', 'otp'),
};

const verifyEmail = {
  body: Joi.object().keys({
    email: Joi.string().email().required(),
    otp: Joi.alternatives().try(Joi.string(), Joi.number()).required(),
  }),
};

const login = { body: Joi.object().keys({ email: Joi.string().email().required(), password: Joi.string().required() }) };
const loginLink = { body: Joi.object().keys({ email: Joi.string().email().required() }) };
const consumeLink = { body: Joi.object().keys({ token: Joi.string().required() }) };
const setPassword = {
  body: Joi.object().keys({ password: Joi.string().required().custom(password), currentPassword: Joi.string().allow('', null) }),
};

const updateProfile = {
  body: Joi.object()
    .keys({
      firstName: Joi.string().trim().max(80),
      lastName: Joi.string().trim().max(80),
      gender: Joi.string().valid('male', 'female'),
      businessName: Joi.string().trim().max(160),
      businessAddress: Joi.string().trim().max(300),
      areaOfOperation: Joi.string().valid('island', 'mainland'),
      whatsappPhone: phone,
      callPhone: phone,
      cacNumber: Joi.string().trim().max(40).allow(''),
    })
    .min(1),
};

const initializePayment = {
  body: Joi.object().keys({
    purpose: Joi.string().valid('registration', 'asset_addition', 'renewal').required(),
    assetType: assetType.when('purpose', { is: 'renewal', then: Joi.optional(), otherwise: Joi.required() }),
    quantity: Joi.number().integer().min(1).max(100).when('purpose', { is: 'renewal', then: Joi.optional(), otherwise: Joi.required() }),
    assetIds: Joi.array().items(Joi.string().custom(objectId)).when('purpose', { is: 'renewal', then: Joi.required(), otherwise: Joi.forbidden() }),
    rebranding: Joi.boolean().default(false),
  }),
};
const paymentRef = { params: Joi.object().keys({ reference: Joi.string().max(80).required() }) };

const assetFields = {
  plateNumber: Joi.string().trim().max(20),
  chassisNumber: Joi.string().trim().max(40),
  engineNumber: Joi.string().trim().max(40),
  brand: Joi.string().trim().max(60),
  colour: Joi.string().trim().max(40),
};
const createAsset = {
  body: Joi.object().keys({
    assetType: assetType.required(),
    plateNumber: assetFields.plateNumber.required(),
    chassisNumber: assetFields.chassisNumber.required(),
    engineNumber: assetFields.engineNumber.required(),
    brand: assetFields.brand.required(),
    colour: assetFields.colour.required(),
  }),
};
const updateAsset = { params: id('assetId'), body: Joi.object().keys({ ...assetFields, note: Joi.string().max(500).allow('') }).min(1) };
const assetOnly = { params: id('assetId') };
const assetDocument = { params: id('assetId'), body: Joi.object().keys({ type: Joi.string().trim().max(60).required() }) };
const assetActive = { params: id('assetId'), body: Joi.object().keys({ active: Joi.boolean().required() }) };
const assetRemoval = { params: id('assetId'), body: Joi.object().keys({ note: Joi.string().trim().max(500).allow('') }) };
const assignRider = { params: id('assetId'), body: Joi.object().keys({ riderId: Joi.string().custom(objectId).allow(null).required() }) };
const listAssets = { query: Joi.object().keys({ status: Joi.string().valid('pending_approval', 'active', 'inactive', 'removal_requested', 'removed', 'expired', 'expiring') }) };

const inviteRider = {
  body: Joi.object()
    .keys({ name: Joi.string().trim().max(120).allow(''), phone: phone.required(), email: Joi.string().email().allow('') }),
};
const riderOnly = { params: id('riderId') };
const riderActive = { params: id('riderId'), body: Joi.object().keys({ active: Joi.boolean().required() }) };
const riderRemoval = { params: id('riderId'), body: Joi.object().keys({ note: Joi.string().trim().max(500).allow('') }) };
const activity = { query: Joi.object().keys({ page: Joi.number().integer().min(1), limit: Joi.number().integer().min(1).max(100) }) };

// ---------------------------------------------------------------- admin

const listApprovals = {
  query: Joi.object().keys({
    status: Joi.string().valid('pending', 'approved', 'declined', 'cancelled', 'all'),
    type: Joi.string().valid('asset', 'documents', 'asset_change', 'removal', 'rider_removal', 'transfer', 'leaving'),
    page: Joi.number().integer().min(1),
    limit: Joi.number().integer().min(1).max(100),
  }),
};
const decide = {
  params: id('requestId'),
  body: Joi.object().keys({
    decision: Joi.string().valid('approve', 'decline').required(),
    reason: Joi.string().trim().max(500).allow(''),
    // bike sold (transfer requests)
    outcome: Joi.string().valid('remove', 'transfer'),
    toPartnerId: Joi.string().custom(objectId),
    toPartnerEmail: Joi.string().email().allow(''),
    reissueCode: Joi.boolean(),
  }),
};
const listPartners = {
  query: Joi.object().keys({
    filter: Joi.string().valid('paid_no_bikes', 'docs_pending', 'under_review', 'complete', 'unpaid', 'expiring', 'locked', 'all'),
    search: Joi.string().allow(''),
    page: Joi.number().integer().min(1),
    limit: Joi.number().integer().min(1).max(100),
  }),
};
const partnerOnly = { params: id('partnerId') };
const lockPartner = { params: id('partnerId'), body: Joi.object().keys({ locked: Joi.boolean().required(), reason: Joi.string().trim().max(500).allow('') }) };
const assetTerm = { params: id('assetId'), body: Joi.object().keys({ termStart: Joi.date(), termExpiry: Joi.date() }).min(1) };
const assetLock = { params: id('assetId'), body: Joi.object().keys({ locked: Joi.boolean().required() }) };
const fee = Joi.number().min(0).allow(null);
const updatePrice = {
  params: Joi.object().keys({ assetType: assetType.required() }),
  body: Joi.object().keys({ registrationFee: fee, brandingFee: fee, renewalFee: fee, rebrandingFee: fee }).min(1),
};
const updateSettings = {
  body: Joi.object().keys({
    requiredDocuments: Joi.array()
      .items(Joi.object().keys({ type: Joi.string().trim().pattern(/^[a-z0-9_]+$/).max(60).required(), label: Joi.string().trim().max(120).required() }))
      .min(1)
      .unique('type'),
    commissionRate: Joi.number().min(0).max(100),
    cashJobFee: Joi.number().integer().min(0).max(1000000),
  }).min(1),
};
const verifyLicence = { params: Joi.object().keys({ token: Joi.string().hex().max(80).required() }) };

// ---------------------------------------------------------------- Phase 2: bike page, reports, lookup, migration

const bikeCode = Joi.object().keys({ code: Joi.string().trim().max(40).required() });
const publicBike = { params: bikeCode };
const createReport = {
  params: bikeCode,
  body: Joi.object().keys({
    category: Joi.string().valid('unsafe_riding', 'off_platform', 'overcharging', 'rude', 'damaged_goods', 'not_the_rider', 'other').default('other'),
    description: Joi.string().trim().min(10).max(2000).required()
      .messages({ 'string.min': 'Tell us a little more (at least 10 characters)' }),
    name: Joi.string().trim().max(120).allow(''),
    contact: Joi.string().trim().max(120).allow(''),
  }),
};
const lookup = { query: Joi.object().keys({ q: Joi.string().trim().max(300).required() }) };
const reissueCode = { params: id('assetId'), body: Joi.object().keys({ reason: Joi.string().trim().max(500).required() }) };
const listReports = {
  query: Joi.object().keys({
    status: Joi.string().valid('open', 'reviewing', 'resolved', 'dismissed', 'active', 'all'),
    assetId: Joi.string().custom(objectId),
    partnerId: Joi.string().custom(objectId),
    page: Joi.number().integer().min(1),
    limit: Joi.number().integer().min(1).max(100),
  }),
};
const updateReport = {
  params: id('reportId'),
  body: Joi.object().keys({
    status: Joi.string().valid('open', 'reviewing', 'resolved', 'dismissed'),
    note: Joi.string().trim().max(2000).allow(''),
  }).min(1),
};
const cell = Joi.alternatives().try(Joi.string().allow('').max(300), Joi.number()).allow(null);
const migrationRows = Joi.array().min(1).max(500).items(
  Joi.object().keys({
    line: Joi.number().integer(),
    companyName: cell, contactName: cell, email: cell, phone: cell, plate: cell, vehicleType: cell,
    riderPhone: cell, termEndDate: cell, chassisNumber: cell, engineNumber: cell, brand: cell, colour: cell, areaOfOperation: cell,
  }).unknown(false)
).required();
const migrationPreview = { body: Joi.object().keys({ rows: migrationRows }) };
const migrationImport = { body: Joi.object().keys({ name: Joi.string().trim().max(120).allow(''), rows: migrationRows }) };
const batchOnly = { params: id('batchId') };
const claimInvites = {
  params: id('batchId'),
  body: Joi.object().keys({ partnerIds: Joi.array().items(Joi.string().custom(objectId)), resend: Joi.boolean() }),
};
const claimPreview = { params: Joi.object().keys({ token: Joi.string().max(600).required() }) };
const claimAccount = { body: Joi.object().keys({ token: Joi.string().max(600).required(), password: Joi.string().required().custom(password) }) };

// ---------------------------------------------------------------- Phase 3: scan-to-book chat and jobs, sold bikes, leaving

const money = Joi.number().integer().min(100).max(10000000).messages({ 'number.min': 'Offer at least ₦100', 'number.max': 'That price is too high' });
const otpCode = Joi.alternatives().try(Joi.string().trim().max(10), Joi.number());
const deliveryOtp = { params: bikeCode, body: Joi.object().keys({ phone: phone.required() }) };
const createDelivery = {
  params: bikeCode,
  body: Joi.object().keys({
    phone: phone.required(),
    otp: otpCode.allow(''), // not needed while SMS OTP is switched off
    name: Joi.string().trim().max(80).allow(''),
    pickup: Joi.string().trim().min(3).max(300).required(),
    dropoff: Joi.string().trim().min(3).max(300).required(),
    description: Joi.string().trim().min(3).max(1000).required(),
  }),
};
const deliveryToken = Joi.string().hex().length(48).required();
const threadWindow = { since: Joi.date().iso(), before: Joi.date().iso() };
const customerThread = { params: id('requestId'), query: Joi.object().keys({ t: deliveryToken, ...threadWindow }) };
const customerMessage = { params: id('requestId'), query: Joi.object().keys({ t: deliveryToken }), body: Joi.object().keys({ body: Joi.string().trim().min(1).max(2000).required() }) };
const customerOffer = { params: id('requestId'), query: Joi.object().keys({ t: deliveryToken }), body: Joi.object().keys({ amount: money.required() }) };
const customerRate = {
  params: id('requestId'),
  query: Joi.object().keys({ t: deliveryToken }),
  body: Joi.object().keys({ score: Joi.number().integer().min(1).max(5).required(), comment: Joi.string().trim().max(1000).allow('') }),
};
const threadOnly = { params: id('requestId'), query: Joi.object().keys(threadWindow) };
const threadMessage = { params: id('requestId'), body: Joi.object().keys({ body: Joi.string().trim().min(1).max(2000).required() }) };
const threadOffer = { params: id('requestId'), body: Joi.object().keys({ amount: money.required() }) };
const threadDecline = { params: id('requestId'), body: Joi.object().keys({ reason: Joi.string().trim().max(500).allow('') }) };
const threadCancel = { params: id('requestId'), body: Joi.object().keys({ reason: Joi.string().trim().min(3).max(500).required() }) };
const listDeliveries = {
  query: Joi.object().keys({
    view: Joi.string().valid('active', 'open', 'jobs', 'closed', 'all'),
    search: Joi.string().trim().max(60).allow(''),
    partnerId: Joi.string().custom(objectId),
    page: Joi.number().integer().min(1),
    limit: Joi.number().integer().min(1).max(100),
  }),
};
const confirmJob = { params: id('jobId'), body: Joi.object().keys({ riderId: Joi.string().custom(objectId).allow(null, '') }) };
const jobStatus = {
  params: id('jobId'),
  body: Joi.object().keys({ status: Joi.string().valid('picked_up', 'delivered', 'cancelled').required(), note: Joi.string().trim().max(500).allow('') }),
};
const riderJob = { params: id('jobId'), query: Joi.object().keys({ t: deliveryToken }) };
const riderJobStatus = { params: id('jobId'), query: Joi.object().keys({ t: deliveryToken }), body: Joi.object().keys({ status: Joi.string().valid('picked_up', 'delivered').required() }) };
const reportSold = {
  params: id('assetId'),
  body: Joi.object().keys({
    note: Joi.string().trim().max(500).allow(''),
    newOwnerName: Joi.string().trim().max(120).allow(''),
    newOwnerPhone: phone.allow(''),
    newOwnerEmail: Joi.string().email().allow(''),
  }),
};
const notRenewing = { params: id('assetId'), body: Joi.object().keys({ note: Joi.string().trim().max(500).allow('') }) };
const leaving = { body: Joi.object().keys({ note: Joi.string().trim().max(500).allow('') }) };

// ---------------------------------------------------------------- Phase 4: paying through CarryGo, earnings, payouts
const customerPay = { params: id('requestId'), query: Joi.object().keys({ t: deliveryToken }) };
const customerPaymentCheck = { params: id('requestId'), query: Joi.object().keys({ t: deliveryToken }), body: Joi.object().keys({ reference: Joi.string().trim().max(80).required() }) };
const earnings = { query: Joi.object().keys({ page: Joi.number().integer().min(1), limit: Joi.number().integer().min(1).max(100) }) };
const saveBank = {
  body: Joi.object().keys({
    bankCode: Joi.string().trim().max(20).required(),
    accountNumber: Joi.string().trim().pattern(/^\d{10}$/).required().messages({ 'string.pattern.base': 'Account numbers have 10 digits' }),
  }),
};
const listBalances = { query: Joi.object().keys({ view: Joi.string().valid('owed', 'owing', 'all'), page: Joi.number().integer().min(1), limit: Joi.number().integer().min(1).max(100) }) };
const partnerLedger = { params: id('partnerId'), query: Joi.object().keys({ page: Joi.number().integer().min(1), limit: Joi.number().integer().min(1).max(100) }) };
const recordPayout = {
  params: id('partnerId'),
  body: Joi.object().keys({
    amount: Joi.number().integer().min(1).max(100000000).required(),
    reference: Joi.string().trim().min(3).max(120).required(),
    note: Joi.string().trim().max(500).allow(''),
  }),
};
const refundDelivery = {
  params: id('requestId'),
  body: Joi.object().keys({ amount: Joi.number().integer().min(1).max(10000000), reason: Joi.string().trim().min(3).max(500).required() }),
};

module.exports = {
  deliveryOtp, createDelivery, customerThread, customerMessage, customerOffer, customerRate,
  threadOnly, threadMessage, threadOffer, threadDecline, threadCancel, listDeliveries, confirmJob, jobStatus, riderJob, riderJobStatus,
  reportSold, notRenewing, leaving,
  customerPay, customerPaymentCheck, earnings, saveBank, listBalances, partnerLedger, recordPayout, refundDelivery,
  register, verifyEmail, login, loginLink, consumeLink, setPassword, updateProfile, initializePayment, paymentRef,
  createAsset, updateAsset, assetOnly, assetDocument, assetActive, assetRemoval, assignRider, listAssets,
  inviteRider, riderOnly, riderActive, riderRemoval, activity,
  listApprovals, decide, listPartners, partnerOnly, lockPartner, assetTerm, assetLock, updatePrice, updateSettings, verifyLicence,
  publicBike, createReport, lookup, reissueCode, listReports, updateReport,
  migrationPreview, migrationImport, batchOnly, claimInvites, claimPreview, claimAccount,
};
