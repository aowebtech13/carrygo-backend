/* eslint-disable prettier/prettier */
const httpStatus = require('http-status');
const catchAsync = require('../../utils/catchAsync');
const adminService = require('../../services/partnerAdmin.service');
const licenceService = require('../../services/partnerLicence.service');
const common = require('../../services/partnerCommon.service');

const respond = (res, message, data, code = httpStatus.OK) => res.status(code).json({ status: true, code, message, data });

const listApprovals = catchAsync(async (req, res) => respond(res, 'Approvals retrieved', await adminService.listApprovals(req.query)));
const pendingCount = catchAsync(async (req, res) => respond(res, 'Pending approvals', { pending: await adminService.pendingCount() }));
const decide = catchAsync(async (req, res) => respond(res, req.body.decision === 'approve' ? 'Approved' : 'Declined', { request: await adminService.decide(req.params.requestId, req.user, req.body.decision, req.body.reason) }));

const listPartners = catchAsync(async (req, res) => respond(res, 'Partners retrieved', await adminService.listPartners(req.query)));
const getPartner = catchAsync(async (req, res) => respond(res, 'Partner retrieved', await adminService.getPartnerDetail(req.params.partnerId)));
const lockPartner = catchAsync(async (req, res) => respond(res, req.body.locked ? 'Partner locked' : 'Partner unlocked', { profile: await adminService.setPartnerLock(req.params.partnerId, req.user, req.body.locked, req.body.reason) }));
const remindPartner = catchAsync(async (req, res) => {
  const result = await adminService.sendDocsReminder(req.params.partnerId, req.user);
  respond(res, result.sent ? 'Reminder sent' : 'Nothing to remind this partner about', result);
});
const downloadLicence = catchAsync(async (req, res) => {
  const { buffer, filename } = await licenceService.renderLicencePdf(req.params.partnerId);
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': `attachment; filename="${filename}"`, 'Cache-Control': 'no-store' });
  res.send(buffer);
});

const updateAssetTerm = catchAsync(async (req, res) => respond(res, 'Term updated', { asset: await adminService.updateAssetTerm(req.params.assetId, req.user, req.body) }));
const lockAsset = catchAsync(async (req, res) => respond(res, req.body.locked ? 'Bike locked' : 'Bike unlocked', { asset: await adminService.setAssetLock(req.params.assetId, req.user, req.body.locked) }));
const debrandAsset = catchAsync(async (req, res) => respond(res, 'Bike marked de-branded and removed', { asset: await adminService.markAssetDebranded(req.params.assetId, req.user) }));
const rebrandedAsset = catchAsync(async (req, res) => respond(res, 'Rebranding marked done', { asset: await adminService.markRebranded(req.params.assetId, req.user) }));

const getPrices = catchAsync(async (req, res) => respond(res, 'Prices retrieved', { prices: await common.getPrices() }));
const updatePrice = catchAsync(async (req, res) => respond(res, 'Price updated', { price: await adminService.updatePrice(req.params.assetType, req.body, req.user) }));
const getSettings = catchAsync(async (req, res) => respond(res, 'Settings retrieved', { settings: await common.getSettings() }));
const updateSettings = catchAsync(async (req, res) => respond(res, 'Settings updated', { settings: await adminService.updateSettings(req.body, req.user) }));

module.exports = {
  listApprovals, pendingCount, decide,
  listPartners, getPartner, lockPartner, remindPartner, downloadLicence,
  updateAssetTerm, lockAsset, debrandAsset, rebrandedAsset,
  getPrices, updatePrice, getSettings, updateSettings,
};
