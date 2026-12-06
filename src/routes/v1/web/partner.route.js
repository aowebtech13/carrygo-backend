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
const claimLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30, keyGenerator: clientKey });

// public
router.get('/prices', checkKey, c.getPrices);
router.get('/licences/:token/verify', checkKey, validate(v.verifyLicence), c.verifyLicence);
router.get('/bikes/:code', checkKey, validate(v.publicBike), c.getPublicBike);
router.post('/bikes/:code/reports', checkKey, reportLimiter, upload.single('photo'), validate(v.createReport), c.reportBike);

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

// bikes
router.get('/assets', ...read, validate(v.listAssets), c.listAssets);
router.post('/assets', ...write, upload.array('photos', 5), validate(v.createAsset), c.createAsset);
router.get('/assets/:assetId', ...read, validate(v.assetOnly), c.getAsset);
router.put('/assets/:assetId', ...write, validate(v.updateAsset), c.updateAsset);
router.post('/assets/:assetId/documents', ...write, upload.single('file'), validate(v.assetDocument), c.uploadAssetDocument);
router.post('/assets/:assetId/active', ...write, validate(v.assetActive), c.setAssetActive);
router.post('/assets/:assetId/removal', ...write, validate(v.assetRemoval), c.requestAssetRemoval);
router.post('/assets/:assetId/rider', ...write, validate(v.assignRider), c.assignRider);

// riders
router.get('/riders', ...read, c.listRiders);
router.post('/riders/invite', ...write, validate(v.inviteRider), c.inviteRider);
router.post('/riders/:riderId/active', ...write, validate(v.riderActive), c.setRiderActive);
router.post('/riders/:riderId/removal', ...write, validate(v.riderRemoval), c.requestRiderRemoval);

module.exports = router;
