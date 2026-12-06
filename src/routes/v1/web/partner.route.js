/* eslint-disable prettier/prettier */
const express = require('express');
const rateLimit = require('express-rate-limit');
const validate = require('../../../middlewares/validate');
const { auth, checkKey } = require('../../../middlewares/auth');
const { requirePartner } = require('../../../middlewares/partnerAuth');
const v = require('../../../validations/partner.validation');
const c = require('../../../controllers/web/partner.controller');
const upload = require('../../../utils/multer');

/*
 * Partner (DSO) portal API, mounted at /v1/web/partners.
 * Everything below /me requires a signed-in partner; dashboard routes also
 * require a confirmed payment, and changes are blocked while locked.
 */
const router = express.Router();
const signedIn = [checkKey, auth()];
const unpaidOk = [...signedIn, requirePartner({ paid: false })];
const read = [...signedIn, requirePartner()];
const write = [...signedIn, requirePartner({ write: true })];
// public bike reports: anyone can send one, so keep it to a few per visitor
// (the app runs behind a load balancer without "trust proxy", so key on the forwarded client address)
const clientKey = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.ip;
const reportLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, keyGenerator: clientKey, message: { code: 429, message: 'Too many reports from this device. Try again in a few minutes.' } });
const codeLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 6, keyGenerator: clientKey, message: { code: 429, message: 'Too many codes requested. Try again in a few minutes.' } });
const chatLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, keyGenerator: clientKey });
const claimLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, keyGenerator: clientKey });

// public
router.get('/prices', checkKey, c.getPrices);
router.get('/licences/:token/verify', checkKey, validate(v.verifyLicence), c.verifyLicence);
router.get('/bikes/:code', checkKey, validate(v.publicBike), c.getPublicBike);
router.post('/bikes/:code/reports', checkKey, reportLimiter, upload.single('photo'), validate(v.createReport), c.reportBike);

// scan-to-book: request a delivery, chat with the partner, agree a price (customer has a private link)
router.post('/bikes/:code/requests/otp', checkKey, codeLimiter, validate(v.deliveryOtp), c.sendDeliveryCode);
router.post('/bikes/:code/requests', checkKey, codeLimiter, validate(v.createDelivery), c.createDelivery);
// Phase 4: the customer pays the agreed price through CarryGo (Paystack)
router.post('/requests/:requestId/pay', checkKey, chatLimiter, validate(v.customerPay), c.customerPay);
router.post('/requests/:requestId/payment/check', checkKey, chatLimiter, validate(v.customerPaymentCheck), c.customerPaymentCheck);
router.get('/requests/:requestId', checkKey, chatLimiter, validate(v.customerThread), c.customerThread);
router.post('/requests/:requestId/messages', checkKey, chatLimiter, validate(v.customerMessage), c.customerMessage);
router.post('/requests/:requestId/offer', checkKey, chatLimiter, validate(v.customerOffer), c.customerOffer);
router.post('/requests/:requestId/agree', checkKey, chatLimiter, validate(v.customerThread), c.customerAgree);
router.post('/requests/:requestId/cancel', checkKey, chatLimiter, validate(v.customerThread), c.customerCancel);
router.post('/requests/:requestId/rating', checkKey, chatLimiter, validate(v.customerRate), c.customerRate);
// rider's private job link (sent by SMS)
router.get('/rider-jobs/:jobId', checkKey, chatLimiter, validate(v.riderJob), c.riderJob);
router.post('/rider-jobs/:jobId/status', checkKey, chatLimiter, validate(v.riderJobStatus), c.riderJobStatus);

// migrated DSOs claiming their account
router.get('/claim/:token', checkKey, claimLimiter, validate(v.claimPreview), c.previewClaim);
router.post('/claim', checkKey, claimLimiter, validate(v.claimAccount), c.claimAccount);

// registration & sign-in
router.post('/email/verify', checkKey, validate(v.verifyEmail), c.verifyEmail);
router.post('/register', checkKey, validate(v.register), c.register);
router.post('/auth/login', checkKey, validate(v.login), c.login);
router.post('/auth/link', checkKey, validate(v.loginLink), c.requestLoginLink);
router.post('/auth/link/consume', checkKey, validate(v.consumeLink), c.consumeLoginLink);
router.put('/me/password', ...unpaidOk, validate(v.setPassword), c.setPassword);

// payments (registration payment is allowed before the dashboard unlocks)
router.post('/payments/quote', ...unpaidOk, validate(v.initializePayment), c.quotePayment);
router.post('/payments', ...unpaidOk, validate(v.initializePayment), c.initializePayment);
router.get('/payments', ...read, c.listPayments);
router.get('/payments/:reference', ...unpaidOk, validate(v.paymentRef), c.getPaymentStatus);

// dashboard & profile
router.get('/me', ...unpaidOk, c.getMe);
router.get('/me/dashboard', ...read, c.getDashboard);
router.put('/me', ...write, validate(v.updateProfile), c.updateProfile);
router.post('/me/photo', ...write, upload.single('file'), c.uploadPhoto);
router.post('/me/cac', ...write, upload.single('file'), c.uploadCac);
router.get('/me/activity', ...read, validate(v.activity), c.getActivity);
router.get('/me/licence.pdf', ...read, c.downloadLicence);
router.post('/me/leaving', ...write, validate(v.leaving), c.markLeaving);
// Phase 4: delivery earnings and the bank account CarryGo pays them into
router.get('/earnings', ...read, validate(v.earnings), c.getEarnings);
router.get('/banks', ...read, c.listBanks);
router.put('/earnings/bank', ...write, validate(v.saveBank), c.saveBank);
router.delete('/me/leaving', ...write, c.cancelLeaving);

// delivery chat (scan-to-book)
router.get('/deliveries', ...read, validate(v.listDeliveries), c.listDeliveries);
router.get('/deliveries/stats', ...read, c.deliveryStats);
router.get('/deliveries/:requestId', ...read, validate(v.threadOnly), c.partnerThread);
router.post('/deliveries/:requestId/messages', ...read, validate(v.threadMessage), c.partnerMessage);
router.post('/deliveries/:requestId/offer', ...read, validate(v.threadOffer), c.partnerOffer);
router.post('/deliveries/:requestId/agree', ...read, validate(v.threadOnly), c.partnerAgree);
router.post('/deliveries/:requestId/decline', ...read, validate(v.threadDecline), c.partnerDecline);
router.post('/jobs/:jobId/confirm', ...read, validate(v.confirmJob), c.confirmJob);
router.post('/jobs/:jobId/status', ...read, validate(v.jobStatus), c.partnerJobStatus);

// bikes
router.get('/assets', ...read, validate(v.listAssets), c.listAssets);
router.post('/assets', ...write, upload.array('photos', 5), validate(v.createAsset), c.createAsset);
router.get('/assets/:assetId', ...read, validate(v.assetOnly), c.getAsset);
router.put('/assets/:assetId', ...write, validate(v.updateAsset), c.updateAsset);
router.post('/assets/:assetId/documents', ...write, upload.single('file'), validate(v.assetDocument), c.uploadAssetDocument);
router.post('/assets/:assetId/active', ...write, validate(v.assetActive), c.setAssetActive);
router.post('/assets/:assetId/removal', ...write, validate(v.assetRemoval), c.requestAssetRemoval);
router.post('/assets/:assetId/rider', ...write, validate(v.assignRider), c.assignRider);
router.post('/assets/:assetId/sold', ...write, validate(v.reportSold), c.reportSold);
router.post('/assets/:assetId/not-renewing', ...write, validate(v.notRenewing), c.notRenewing);

// riders
router.get('/riders', ...read, c.listRiders);
router.post('/riders/invite', ...write, validate(v.inviteRider), c.inviteRider);
router.post('/riders/:riderId/active', ...write, validate(v.riderActive), c.setRiderActive);
router.post('/riders/:riderId/removal', ...write, validate(v.riderRemoval), c.requestRiderRemoval);

module.exports = router;
