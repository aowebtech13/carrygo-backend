/* eslint-disable prettier/prettier */
const httpStatus = require('http-status');
const catchAsync = require('../../utils/catchAsync');
const partnerService = require('../../services/partner.service');
const assetService = require('../../services/partnerAsset.service');
const paymentService = require('../../services/partnerPayment.service');
const licenceService = require('../../services/partnerLicence.service');
const common = require('../../services/partnerCommon.service');
const enforcement = require('../../services/partnerEnforcement.service');
const migration = require('../../services/partnerMigration.service');

const respond = (res, message, data, code = httpStatus.OK) => res.status(code).json({ status: true, code, message, data });
const pid = (req) => req.partner.id;

// ---------------------------------------------------------------- public
const getPrices = catchAsync(async (req, res) => {
  const prices = await common.getPrices();
  respond(res, 'Prices retrieved', {
    prices: prices.map((p) => ({ assetType: p.assetType, label: p.label, registrationFee: p.registrationFee, brandingFee: p.brandingFee, renewalFee: p.renewalFee, rebrandingFee: p.rebrandingFee, available: p.isPriced() })),
  });
});
const verifyLicence = catchAsync(async (req, res) => respond(res, 'Licence checked', await licenceService.verifyLicence(req.params.token)));
const getPublicBike = catchAsync(async (req, res) => {
  res.set('Cache-Control', 'no-store'); // status must always be current
  respond(res, 'Bike checked', await enforcement.getPublicBike(req.params.code));
});
const reportBike = catchAsync(async (req, res) => respond(res, 'Thanks. CarryGo will look into this.', await enforcement.createReport(req.params.code, req.body, req.file), httpStatus.CREATED));
const previewClaim = catchAsync(async (req, res) => respond(res, 'Invite checked', await migration.previewClaim(req.params.token)));
const claimAccount = catchAsync(async (req, res) => respond(res, 'Account claimed', await migration.claimAccount(req.body.token, req.body.password)));

// ---------------------------------------------------------------- auth
const verifyEmail = catchAsync(async (req, res) => respond(res, 'Email confirmed', await partnerService.verifyEmailForRegistration(req.body.email, req.body.otp)));
const register = catchAsync(async (req, res) => respond(res, 'Details saved', await partnerService.register(req.body), httpStatus.CREATED));
const login = catchAsync(async (req, res) => respond(res, 'Signed in', await partnerService.login(req.body.email, req.body.password)));
const requestLoginLink = catchAsync(async (req, res) => {
  await partnerService.requestLoginLink(req.body.email);
  respond(res, 'If this email belongs to a partner account, a sign-in link is on its way.', {});
});
const consumeLoginLink = catchAsync(async (req, res) => respond(res, 'Signed in', await partnerService.consumeLoginLink(req.body.token)));
const setPassword = catchAsync(async (req, res) => {
  await partnerService.setPassword(pid(req), req.body);
  respond(res, 'Password saved', {});
});

// ---------------------------------------------------------------- dashboard & profile
const getDashboard = catchAsync(async (req, res) => respond(res, 'Dashboard retrieved', await partnerService.getDashboard(pid(req))));
const getMe = catchAsync(async (req, res) => respond(res, 'Profile retrieved', { profile: partnerService.profileOf(req.user, req.partner.dso) }));
const updateProfile = catchAsync(async (req, res) => respond(res, 'Profile updated', { profile: await partnerService.updateProfile(pid(req), req.body) }));
const uploadPhoto = catchAsync(async (req, res) => respond(res, 'Photo updated', { profile: await partnerService.uploadProfileFile(pid(req), 'photo', req.file) }));
const uploadCac = catchAsync(async (req, res) => respond(res, 'CAC certificate uploaded', { profile: await partnerService.uploadProfileFile(pid(req), 'cac', req.file) }));
const getActivity = catchAsync(async (req, res) => respond(res, 'Activity retrieved', await partnerService.getActivity(pid(req), req.query)));

// ---------------------------------------------------------------- payments
const quotePayment = catchAsync(async (req, res) => {
  const q = await paymentService.quote(pid(req), req.body);
  respond(res, 'Quote', { amount: q.amount, lines: q.lines });
});
const initializePayment = catchAsync(async (req, res) => respond(res, 'Payment started', await paymentService.initialize(pid(req), req.body), httpStatus.CREATED));
const getPaymentStatus = catchAsync(async (req, res) => respond(res, 'Payment status', await paymentService.getStatus(pid(req), req.params.reference)));
const listPayments = catchAsync(async (req, res) => respond(res, 'Payments retrieved', { payments: await paymentService.listPayments(pid(req)) }));

/**
 * Paystack webhook. A bad signature gets 401; any other failure becomes a 500,
 * so Paystack retries. Fulfilment is idempotent, so retries are safe.
 */
const paystackWebhook = catchAsync(async (req, res) => {
  await paymentService.handleWebhook(req.rawBody, req.headers['x-paystack-signature'], req.body);
  res.sendStatus(200);
});

// ---------------------------------------------------------------- assets
const listAssets = catchAsync(async (req, res) => respond(res, 'Bikes retrieved', { assets: await assetService.listAssets(pid(req), req.query) }));
const getAsset = catchAsync(async (req, res) => respond(res, 'Bike retrieved', { asset: await assetService.getAsset(pid(req), req.params.assetId) }));
const createAsset = catchAsync(async (req, res) => respond(res, 'Bike added', { asset: await assetService.createAsset(pid(req), req.body, req.files || []) }, httpStatus.CREATED));
const updateAsset = catchAsync(async (req, res) => respond(res, 'Bike updated', { asset: await assetService.updateAsset(pid(req), req.params.assetId, req.body) }));
const uploadAssetDocument = catchAsync(async (req, res) => respond(res, 'Document uploaded', { asset: await assetService.uploadDocument(pid(req), req.params.assetId, req.body.type, req.file) }));
const setAssetActive = catchAsync(async (req, res) => respond(res, 'Bike updated', { asset: await assetService.setActive(pid(req), req.params.assetId, req.body.active) }));
const requestAssetRemoval = catchAsync(async (req, res) => respond(res, 'Removal requested', { asset: await assetService.requestRemoval(pid(req), req.params.assetId, req.body.note) }));
const assignRider = catchAsync(async (req, res) => respond(res, 'Rider updated', { asset: await assetService.assignRider(pid(req), req.params.assetId, req.body.riderId) }));

// ---------------------------------------------------------------- riders
const listRiders = catchAsync(async (req, res) => respond(res, 'Riders retrieved', { riders: await partnerService.getRiders(pid(req)), invites: await partnerService.listInvites(pid(req)) }));
const inviteRider = catchAsync(async (req, res) => respond(res, 'Invite sent', await partnerService.inviteRider(pid(req), req.body), httpStatus.CREATED));
const setRiderActive = catchAsync(async (req, res) => {
  await partnerService.setRiderActive(pid(req), req.params.riderId, req.body.active);
  respond(res, req.body.active ? 'Rider reactivated' : 'Rider deactivated', {});
});
const requestRiderRemoval = catchAsync(async (req, res) => respond(res, 'Removal requested', { request: await partnerService.requestRiderRemoval(pid(req), req.params.riderId, req.body.note) }));

// ---------------------------------------------------------------- licence
const downloadLicence = catchAsync(async (req, res) => {
  const { buffer, filename } = await licenceService.renderLicencePdf(pid(req));
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${filename}"`, 'Cache-Control': 'no-store' });
  res.send(buffer);
});

module.exports = {
  getPublicBike, reportBike, previewClaim, claimAccount,
  getPrices, verifyLicence,
  verifyEmail, register, login, requestLoginLink, consumeLoginLink, setPassword,
  getDashboard, getMe, updateProfile, uploadPhoto, uploadCac, getActivity,
  quotePayment, initializePayment, getPaymentStatus, listPayments, paystackWebhook,
  listAssets, getAsset, createAsset, updateAsset, uploadAssetDocument, setAssetActive, requestAssetRemoval, assignRider,
  listRiders, inviteRider, setRiderActive, requestRiderRemoval,
  downloadLicence,
};
