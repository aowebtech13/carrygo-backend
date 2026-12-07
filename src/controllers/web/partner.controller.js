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
const delivery = require('../../services/partnerDelivery.service');
const earnings = require('../../services/partnerEarnings.service');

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
// ---------------------------------------------------------------- scan-to-book (customer, no account)
const noStore = (res) => res.set('Cache-Control', 'no-store');
const sendDeliveryCode = catchAsync(async (req, res) => respond(res, 'Code sent', await delivery.sendRequestCode(req.params.code, req.body.phone)));
const createDelivery = catchAsync(async (req, res) => respond(res, 'Request sent', await delivery.createRequest(req.params.code, req.body), httpStatus.CREATED));
// ?since= (poll for new messages) or ?before= (load earlier ones)
const threadWindow = (req) => ({ since: req.query.since, before: req.query.before });
const customerRequest = (req) => delivery.loadForCustomer(req.params.requestId, req.query.t);
const customerThread = catchAsync(async (req, res) => { noStore(res); respond(res, 'Chat', await delivery.viewThread(await customerRequest(req), 'customer', threadWindow(req))); });
const customerMessage = catchAsync(async (req, res) => respond(res, 'Sent', await delivery.postMessage(await customerRequest(req), 'customer', null, req.body.body)));
const customerOffer = catchAsync(async (req, res) => respond(res, 'Offer sent', await delivery.makeOffer(await customerRequest(req), 'customer', null, req.body.amount)));
const customerAgree = catchAsync(async (req, res) => respond(res, 'Agreed', await delivery.agree(await customerRequest(req), 'customer', null)));
const customerCancel = catchAsync(async (req, res) => respond(res, 'Cancelled', await delivery.customerCancel(await customerRequest(req))));
const customerRate = catchAsync(async (req, res) => respond(res, 'Thanks for rating', await delivery.rateJob(await customerRequest(req), req.body.score, req.body.comment)));
// rider's private job link
const riderJob = catchAsync(async (req, res) => { noStore(res); respond(res, 'Job', await delivery.riderView(req.params.jobId, req.query.t)); });
const riderJobStatus = catchAsync(async (req, res) => respond(res, 'Updated', await delivery.riderStatus(req.params.jobId, req.query.t, req.body.status)));

// ---------------------------------------------------------------- partner: delivery chat
const listDeliveries = catchAsync(async (req, res) => respond(res, 'Chats', await delivery.listForPartner(pid(req), req.query)));
const partnerRequest = (req) => delivery.loadForPartner(pid(req), req.params.requestId);
const partnerThread = catchAsync(async (req, res) => { noStore(res); respond(res, 'Chat', await delivery.viewThread(await partnerRequest(req), 'partner', threadWindow(req))); });
const partnerMessage = catchAsync(async (req, res) => respond(res, 'Sent', await delivery.postMessage(await partnerRequest(req), 'partner', pid(req), req.body.body)));
const partnerOffer = catchAsync(async (req, res) => respond(res, 'Offer sent', await delivery.makeOffer(await partnerRequest(req), 'partner', pid(req), req.body.amount)));
const partnerAgree = catchAsync(async (req, res) => respond(res, 'Agreed', await delivery.agree(await partnerRequest(req), 'partner', pid(req))));
const partnerDecline = catchAsync(async (req, res) => respond(res, 'Declined', await delivery.declineRequest(pid(req), req.params.requestId, req.body.reason)));
const confirmJob = catchAsync(async (req, res) => respond(res, 'Job confirmed', await delivery.confirmJob(pid(req), req.params.jobId, req.body.riderId || null)));
const partnerJobStatus = catchAsync(async (req, res) => respond(res, 'Job updated', await delivery.partnerJobStatus(pid(req), req.params.jobId, req.body.status, req.body.note)));
const deliveryStats = catchAsync(async (req, res) => respond(res, 'Delivery stats', await delivery.partnerStats(pid(req))));

// ---------------------------------------------------------------- sold bikes, not renewing, leaving
const reportSold = catchAsync(async (req, res) => respond(res, 'Sent to CarryGo', { asset: await assetService.reportSold(pid(req), req.params.assetId, req.body) }));
const notRenewing = catchAsync(async (req, res) => respond(res, 'Sent to CarryGo', { asset: await assetService.markNotRenewing(pid(req), req.params.assetId, req.body.note) }));
const markLeaving = catchAsync(async (req, res) => respond(res, 'Sent to CarryGo', { profile: await partnerService.markLeaving(pid(req), req.body.note) }));
const cancelLeaving = catchAsync(async (req, res) => respond(res, 'You’re staying with CarryGo', { profile: await partnerService.cancelLeaving(pid(req)) }));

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

// ---------------------------------------------------------------- Phase 4: paying through CarryGo, earnings
const customerPay = catchAsync(async (req, res) => respond(res, 'Checkout ready', await delivery.customerPay(await customerRequest(req))));
const customerPaymentCheck = catchAsync(async (req, res) => respond(res, 'Payment checked', await delivery.customerPaymentCheck(await customerRequest(req), req.body.reference)));
const getEarnings = catchAsync(async (req, res) => { noStore(res); respond(res, 'Earnings', await earnings.earningsFor(pid(req), req.query)); });
const listBanks = catchAsync(async (req, res) => respond(res, 'Banks', { banks: await earnings.listBanks() }));
const saveBank = catchAsync(async (req, res) => respond(res, 'Bank account saved', { bank: await earnings.saveBank(pid(req), req.body) }));

module.exports = {
  customerPay, customerPaymentCheck, getEarnings, listBanks, saveBank,
  sendDeliveryCode, createDelivery, customerThread, customerMessage, customerOffer, customerAgree, customerCancel, customerRate,
  riderJob, riderJobStatus,
  listDeliveries, partnerThread, partnerMessage, partnerOffer, partnerAgree, partnerDecline, confirmJob, partnerJobStatus, deliveryStats,
  reportSold, notRenewing, markLeaving, cancelLeaving,
  getPublicBike, reportBike, previewClaim, claimAccount,
  getPrices, verifyLicence,
  verifyEmail, register, login, requestLoginLink, consumeLoginLink, setPassword,
  getDashboard, getMe, updateProfile, uploadPhoto, uploadCac, getActivity,
  quotePayment, initializePayment, getPaymentStatus, listPayments, paystackWebhook,
  listAssets, getAsset, createAsset, updateAsset, uploadAssetDocument, setAssetActive, requestAssetRemoval, assignRider,
  listRiders, inviteRider, setRiderActive, requestRiderRemoval,
  downloadLicence,
};
