/* eslint-disable prettier/prettier */
const httpStatus = require('http-status');
const catchAsync = require('../../utils/catchAsync');
const adminService = require('../../services/partnerAdmin.service');
const licenceService = require('../../services/partnerLicence.service');
const common = require('../../services/partnerCommon.service');
const enforcement = require('../../services/partnerEnforcement.service');
const migration = require('../../services/partnerMigration.service');
const delivery = require('../../services/partnerDelivery.service');
const earnings = require('../../services/partnerEarnings.service');

const respond = (res, message, data, code = httpStatus.OK) => res.status(code).json({ status: true, code, message, data });

const listApprovals = catchAsync(async (req, res) => respond(res, 'Approvals retrieved', await adminService.listApprovals(req.query)));
const pendingCount = catchAsync(async (req, res) => respond(res, 'Pending approvals', { pending: await adminService.pendingCount() }));
const decide = catchAsync(async (req, res) => {
  const { decision, reason, outcome, toPartnerId, toPartnerEmail, reissueCode } = req.body;
  const request = await adminService.decide(req.params.requestId, req.user, decision, reason, { outcome, toPartnerId, toPartnerEmail, reissueCode });
  respond(res, decision === 'approve' ? 'Approved' : 'Declined', { request });
});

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

// enforcement
const lookup = catchAsync(async (req, res) => respond(res, 'Lookup done', await enforcement.lookup(req.query.q)));
const reissueCode = catchAsync(async (req, res) => respond(res, 'New code issued', { asset: await enforcement.reissueCode(req.params.assetId, req.user, req.body.reason) }));
const listReports = catchAsync(async (req, res) => respond(res, 'Reports retrieved', await enforcement.listReports(req.query)));
const reportCount = catchAsync(async (req, res) => respond(res, 'Open reports', { open: await enforcement.openReportCount() }));
const updateReport = catchAsync(async (req, res) => respond(res, 'Report updated', { report: await enforcement.updateReport(req.params.reportId, req.user, req.body) }));

// delivery chats (CarryGo can read every chat)
const listDeliveries = catchAsync(async (req, res) => respond(res, 'Chats', await delivery.listForAdmin(req.query)));
const getDelivery = catchAsync(async (req, res) => { res.set('Cache-Control', 'no-store'); respond(res, 'Chat', await delivery.viewThread(await delivery.loadAny(req.params.requestId), 'carrygo', { since: req.query.since, before: req.query.before })); });
const postDeliveryMessage = catchAsync(async (req, res) => respond(res, 'Sent', await delivery.postMessage(await delivery.loadAny(req.params.requestId), 'carrygo', req.user.id, req.body.body)));
const cancelDelivery = catchAsync(async (req, res) => respond(res, 'Cancelled', await delivery.adminCancelJob(req.user, req.params.requestId, req.body.reason)));

// migration
const previewMigration = catchAsync(async (req, res) => respond(res, 'File checked', await migration.preview(req.body.rows)));
const importMigration = catchAsync(async (req, res) => respond(res, 'Imported', { batch: await migration.importBatch(req.body.name, req.body.rows, req.user) }, httpStatus.CREATED));
const listBatches = catchAsync(async (req, res) => respond(res, 'Batches retrieved', { batches: await migration.listBatches() }));
const getBatch = catchAsync(async (req, res) => respond(res, 'Batch retrieved', await migration.getBatch(req.params.batchId)));
const sendClaimInvites = catchAsync(async (req, res) => {
  const result = await migration.sendClaimInvites(req.params.batchId, req.user, req.body);
  respond(res, result.sent ? `Sent ${result.sent} invite${result.sent === 1 ? '' : 's'}` : 'Everyone in this batch has already been invited', result);
});

// Phase 4: refunds, partner balances and payouts
const refundDelivery = catchAsync(async (req, res) => respond(res, 'Refund sent', await delivery.adminRefund(req.user, req.params.requestId, req.body)));
const listBalances = catchAsync(async (req, res) => respond(res, 'Balances', await earnings.listBalances(req.query)));
const partnerLedger = catchAsync(async (req, res) => { res.set('Cache-Control', 'no-store'); respond(res, 'Ledger', await earnings.partnerLedgerForAdmin(req.params.partnerId, req.query)); });
const recordPayout = catchAsync(async (req, res) => respond(res, 'Payout recorded', { payout: await earnings.recordPayout(req.user, req.params.partnerId, req.body) }, httpStatus.CREATED));

module.exports = {
  refundDelivery, listBalances, partnerLedger, recordPayout,
  listDeliveries, getDelivery, postDeliveryMessage, cancelDelivery,
  lookup, reissueCode, listReports, reportCount, updateReport,
  previewMigration, importMigration, listBatches, getBatch, sendClaimInvites,
  listApprovals, pendingCount, decide,
  listPartners, getPartner, lockPartner, remindPartner, downloadLicence,
  updateAssetTerm, lockAsset, debrandAsset, rebrandedAsset,
  getPrices, updatePrice, getSettings, updateSettings,
};
