/* eslint-disable prettier/prettier */
const express = require('express');
const validate = require('../../../middlewares/validate');
const { auth, checkKey } = require('../../../middlewares/auth');
const { requireAdmin } = require('../../../middlewares/partnerAuth');
const v = require('../../../validations/partner.validation');
const c = require('../../../controllers/web/partnerAdmin.controller');

/*
 * CarryGo admin side of the partner programme, mounted at /v1/web/partner-admin.
 * Real sign-in required (not just cg-key). Sub-admins need the "DSOs" privilege
 * ("Partners" also accepted); prices and settings need "Configuration".
 */
const router = express.Router();
const admin = [checkKey, auth(), requireAdmin('dsos', 'partners')];
const config = [checkKey, auth(), requireAdmin('configuration')];

router.get('/approvals', ...admin, validate(v.listApprovals), c.listApprovals);
router.get('/approvals/count', ...admin, c.pendingCount);
router.post('/approvals/:requestId', ...admin, validate(v.decide), c.decide);

router.get('/partners', ...admin, validate(v.listPartners), c.listPartners);
router.get('/partners/:partnerId', ...admin, validate(v.partnerOnly), c.getPartner);
router.post('/partners/:partnerId/lock', ...admin, validate(v.lockPartner), c.lockPartner);
router.post('/partners/:partnerId/remind', ...admin, validate(v.partnerOnly), c.remindPartner);
router.get('/partners/:partnerId/licence.pdf', ...admin, validate(v.partnerOnly), c.downloadLicence);

router.put('/assets/:assetId/term', ...admin, validate(v.assetTerm), c.updateAssetTerm);
router.post('/assets/:assetId/lock', ...admin, validate(v.assetLock), c.lockAsset);
router.post('/assets/:assetId/debranded', ...admin, validate(v.assetOnly), c.debrandAsset);
router.post('/assets/:assetId/rebranded', ...admin, validate(v.assetOnly), c.rebrandedAsset);

router.get('/prices', ...config, c.getPrices);
router.put('/prices/:assetType', ...config, validate(v.updatePrice), c.updatePrice);
router.get('/settings', ...config, c.getSettings);
router.put('/settings', ...config, validate(v.updateSettings), c.updateSettings);

module.exports = router;
