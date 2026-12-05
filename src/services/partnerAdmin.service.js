/* eslint-disable prettier/prettier, no-param-reassign */
/*
 * CarryGo admin side of the partner programme: approvals queue, partner
 * lists and detail, locks, terms, de-branding, prices and settings.
 */
const httpStatus = require('http-status');
const ApiError = require('../utils/ApiError');
const {
  User, DSO, Rider, PartnerAsset, PartnerPayment, AssetSlot, AssetPrice, ApprovalRequest, PartnerAuditLog,
} = require('../models');
const common = require('./partnerCommon.service');
const licenceService = require('./partnerLicence.service');
const assetService = require('./partnerAsset.service');
const partnerService = require('./partner.service');

const DAY = 86400000;

// ------------------------------------------------------------------ approvals

const describeTarget = async (request) => {
  if (request.type === 'rider_removal') {
    const user = await User.findById(request.targetId).select('firstName lastName phone email avatar');
    return user ? { kind: 'rider', id: user.id, name: `${user.firstName || ''} ${user.lastName || ''}`.trim(), phone: user.phone, photo: user.avatar } : null;
  }
  const asset = await PartnerAsset.findById(request.targetId);
  return asset ? { kind: 'asset', ...(await assetService.presentAsset(asset)) } : null;
};

const listApprovals = async ({ status = 'pending', type, page = 1, limit = 20 } = {}) => {
  const filter = {};
  if (status && status !== 'all') filter.status = status;
  if (type) filter.type = type;
  const result = await ApprovalRequest.paginate(filter, { sortBy: 'createdAt:asc', page, limit });
  const partnerIds = [...new Set(result.results.map((r) => r.partnerId))];
  const [users, dsos] = await Promise.all([User.find({ _id: { $in: partnerIds } }), DSO.find({ userId: { $in: partnerIds } })]);
  const userMap = new Map(users.map((u) => [u.id, u]));
  const dsoMap = new Map(dsos.map((d) => [d.userId, d]));
  result.results = await Promise.all(
    result.results.map(async (r) => {
      const u = userMap.get(r.partnerId);
      const d = dsoMap.get(r.partnerId);
      return {
        ...r.toJSON(),
        partner: { id: r.partnerId, businessName: d && (d.businessName || d.companyName), name: u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() : '', email: u && u.email },
        target: await describeTarget(r),
      };
    })
  );
  return result;
};

const notifyPartner = async (partnerId, subject, message) => {
  const { user, dso } = await common.getPartner(partnerId);
  await Promise.all([
    common.notifyEmail(user.email, subject, message, common.emailLayout(subject, `<p>${common.escapeHtml(message)}</p>${common.button(`${common.FRONTEND_URL}/partner`, 'Open dashboard')}`)),
    common.notifySms(common.partnerContactPhone(dso, user), `CarryGo: ${message}`),
  ]);
};

const newShortCode = async () => {
  for (let i = 0; i < 10; i += 1) {
    const code = `CG${common.randomCode(6)}`;
    // eslint-disable-next-line no-await-in-loop
    if (!(await PartnerAsset.exists({ shortCode: code }))) return code;
  }
  throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, 'Could not generate a bike code');
};

const approveAsset = async (asset) => {
  const settings = await common.getSettings();
  const missing = settings.requiredDocuments.filter((d) => !asset.documents.some((doc) => doc.type === d.type && doc.status !== 'rejected'));
  if (missing.length) throw new ApiError(httpStatus.BAD_REQUEST, `Missing documents: ${missing.map((m) => m.label).join(', ')}`);
  const now = new Date();
  asset.status = 'active';
  asset.approvedAt = now;
  asset.termStart = now; // each bike's own 12-month term starts on its approval date
  asset.termExpiry = common.addTerm(now);
  asset.expiryAlertsSent = [];
  asset.docsStatus = 'approved';
  asset.declineReason = undefined;
  asset.documents.forEach((d) => { d.status = 'approved'; });
  if (!asset.shortCode) asset.shortCode = await newShortCode();
  await asset.save();
};

/**
 * Approve or decline a request.
 * @param {'approve'|'decline'} decision
 */
const decide = async (requestId, adminUser, decision, reason) => {
  const request = await ApprovalRequest.findById(requestId);
  if (!request) throw new ApiError(httpStatus.NOT_FOUND, 'Request not found');
  if (request.status !== 'pending') throw new ApiError(httpStatus.BAD_REQUEST, `This request was already ${request.status}`);
  if (decision === 'decline' && !reason) throw new ApiError(httpStatus.BAD_REQUEST, 'Give a reason for declining');
  const approve = decision === 'approve';
  const { partnerId } = request;
  let asset = null;
  if (request.type !== 'rider_removal') {
    asset = await PartnerAsset.findById(request.targetId);
    if (!asset) throw new ApiError(httpStatus.NOT_FOUND, 'Bike not found');
  }
  const plate = asset && asset.plateNumber;
  let message;

  switch (request.type) {
    case 'asset':
      if (approve) {
        await approveAsset(asset);
        await licenceService.syncLicence(partnerId, 'asset_approved');
        message = `${plate} is approved. Its 12-month term runs until ${asset.termExpiry.toDateString()}, and it's on your CarryGo licence.`;
      } else {
        asset.docsStatus = 'rejected';
        asset.declineReason = reason;
        asset.documents.forEach((d) => { if (d.status === 'pending') d.status = 'rejected'; });
        await asset.save();
        message = `${plate} wasn't approved: ${reason}. Fix this and upload the documents again from your dashboard.`;
      }
      break;
    case 'documents':
      asset.documents.forEach((d) => { if (d.status === 'pending') d.status = approve ? 'approved' : 'rejected'; });
      asset.docsStatus = approve ? 'approved' : 'rejected';
      asset.declineReason = approve ? undefined : reason;
      await asset.save();
      message = approve ? `The new documents for ${plate} are approved.` : `The new documents for ${plate} were declined: ${reason}.`;
      break;
    case 'asset_change':
      if (approve) {
        await assetService.assertNoDuplicate(request.payload, { partnerId, excludeId: asset._id });
        Object.assign(asset, request.payload);
        await asset.save();
        await licenceService.syncLicence(partnerId, 'asset_changed');
      }
      message = approve ? `The change to ${plate} is approved.` : `The change to ${plate} was declined: ${reason}.`;
      break;
    case 'removal':
      if (approve) {
        asset.status = 'removed';
        if (asset.assignedRiderId) await Rider.updateOne({ userId: asset.assignedRiderId }, { $set: { assignedAssetId: null } });
        asset.assignedRiderId = null;
        await asset.save();
        await licenceService.syncLicence(partnerId, 'asset_removed');
      } else {
        asset.status = (request.payload && request.payload.previousStatus) || 'active';
        await asset.save();
      }
      message = approve ? `${plate} has been removed from your fleet.` : `Your request to remove ${plate} was declined: ${reason}.`;
      break;
    case 'rider_removal':
      if (approve) {
        const rider = await Rider.findOne({ userId: request.targetId, partnerId });
        if (rider) {
          if (rider.assignedAssetId) await PartnerAsset.updateOne({ _id: rider.assignedAssetId }, { $set: { assignedRiderId: null } });
          rider.partnerId = null;
          rider.assignedAssetId = null;
          await rider.save();
        }
      }
      message = approve ? 'The rider has been removed from your fleet.' : `Your request to remove a rider was declined: ${reason}.`;
      break;
    default:
      throw new ApiError(httpStatus.BAD_REQUEST, 'This request type is handled in a later phase');
  }

  request.status = approve ? 'approved' : 'declined';
  request.reason = reason;
  request.decidedBy = adminUser.id;
  request.decidedAt = new Date();
  await request.save();
  await common.audit({ actorId: adminUser.id, actorType: 'admin', action: `approval.${request.type}.${request.status}`, targetType: request.type === 'rider_removal' ? 'rider' : 'asset', targetId: request.targetId, partnerId, meta: { reason, plateNumber: plate } });
  await common.recomputeRegistrationStatus(partnerId);
  if (message) await notifyPartner(partnerId, approve ? 'CarryGo approved your request' : 'CarryGo update on your request', message);
  return request;
};

// ------------------------------------------------------------------ partners

const FILTERS = {
  paid_no_bikes: (p) => p.registrationStatus === 'paid',
  docs_pending: (p) => p.registrationStatus === 'bikes_docs_pending',
  under_review: (p) => p.registrationStatus === 'under_review',
  complete: (p) => p.registrationStatus === 'complete',
  unpaid: (p) => p.registrationStatus === 'details_entered',
  expiring: (p) => p.expiringCount > 0,
  locked: (p) => p.partnerStatus === 'locked',
};

const summarisePartners = async (dsos) => {
  const ids = dsos.map((d) => d.userId);
  const [users, assets, slots] = await Promise.all([
    User.find({ _id: { $in: ids } }),
    PartnerAsset.find({ partnerId: { $in: ids }, status: { $nin: ['removed', 'transferred'] } }),
    AssetSlot.find({ partnerId: { $in: ids } }),
  ]);
  const now = new Date();
  const userMap = new Map(users.map((u) => [u.id, u]));
  return dsos.map((d) => {
    const u = userMap.get(d.userId);
    const mine = assets.filter((a) => a.partnerId === d.userId);
    const mySlots = slots.filter((s) => s.partnerId === d.userId);
    const expiries = mine.filter((a) => a.termExpiry).map((a) => a.termExpiry).sort((a, b) => a - b);
    return {
      id: d.userId,
      name: u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() : '',
      email: u && u.email,
      phone: d.callPhone || (u && u.phone),
      businessName: d.businessName || d.companyName,
      areaOfOperation: d.areaOfOperation,
      registrationStatus: d.registrationStatus,
      partnerStatus: d.partnerStatus,
      paidAt: d.paidAt,
      lastReminderAt: d.lastReminderAt,
      createdAt: d.createdAt,
      assetsTotal: mine.length,
      assetsActive: mine.filter((a) => a.status === 'active' && !a.locked && a.termState(now) !== 'expired').length,
      assetsPending: mine.filter((a) => !a.approvedAt).length,
      unfilledSlots: mySlots.reduce((n, s) => n + Math.max(s.quantityPaid - s.quantityUsed, 0), 0),
      expiringCount: mine.filter((a) => ['expiring_soon', 'expired'].includes(a.termState(now))).length,
      nextExpiry: expiries[0] || null,
    };
  });
};

const listPartners = async ({ filter, search, page = 1, limit = 20 } = {}) => {
  const query = { registrationStatus: { $ne: null } };
  const dsos = await DSO.find(query).sort({ createdAt: -1 });
  let rows = await summarisePartners(dsos);
  if (filter && FILTERS[filter]) rows = rows.filter(FILTERS[filter]);
  if (search) {
    const q = String(search).toLowerCase();
    rows = rows.filter((r) => [r.name, r.email, r.phone, r.businessName].some((v) => v && String(v).toLowerCase().includes(q)));
  }
  const counts = {};
  const all = await summarisePartners(dsos);
  Object.keys(FILTERS).forEach((k) => { counts[k] = all.filter(FILTERS[k]).length; });
  counts.all = all.length;
  const p = Math.max(parseInt(page, 10) || 1, 1);
  const l = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  return {
    results: rows.slice((p - 1) * l, p * l),
    page: p,
    limit: l,
    totalResults: rows.length,
    totalPages: Math.max(Math.ceil(rows.length / l), 1),
    counts,
  };
};

const getPartnerDetail = async (partnerId) => {
  const { user, dso } = await common.getPartner(partnerId);
  const pid = String(partnerId);
  const [assets, payments, riders, licence, activity, requests, slots] = await Promise.all([
    PartnerAsset.find({ partnerId: pid }).sort({ createdAt: 1 }),
    PartnerPayment.find({ partnerId: pid }).sort({ createdAt: -1 }).limit(50),
    partnerService.getRiders(pid),
    licenceService.getLicenceSummary(pid),
    PartnerAuditLog.find({ partnerId: pid }).sort({ createdAt: -1 }).limit(50),
    ApprovalRequest.find({ partnerId: pid }).sort({ createdAt: -1 }).limit(50),
    AssetSlot.find({ partnerId: pid }),
  ]);
  return {
    profile: partnerService.profileOf(user, dso),
    paidAt: dso.paidAt,
    completedAt: dso.completedAt,
    lastReminderAt: dso.lastReminderAt,
    assets: await Promise.all(assets.map((a) => assetService.presentAsset(a))),
    payments,
    riders,
    licence,
    activity,
    requests,
    slots,
  };
};

const setPartnerLock = async (partnerId, adminUser, locked, reason) => {
  const { dso } = await common.getPartner(partnerId);
  if (dso.partnerStatus === 'removed') throw new ApiError(httpStatus.BAD_REQUEST, 'This partner has been removed');
  dso.partnerStatus = locked ? 'locked' : 'active';
  dso.lockedReason = locked ? reason : undefined;
  await dso.save();
  await common.audit({ actorId: adminUser.id, actorType: 'admin', action: locked ? 'partner.locked' : 'partner.unlocked', targetType: 'partner', targetId: String(partnerId), partnerId: String(partnerId), meta: { reason } });
  await notifyPartner(
    partnerId,
    locked ? 'Your CarryGo partnership is locked' : 'Your CarryGo partnership is unlocked',
    locked ? `Your dashboard is read-only and your bikes won't get new jobs${reason ? `: ${reason}` : ''}. Renew or contact CarryGo to unlock it.` : 'Your dashboard and bikes are active again.'
  );
  return partnerService.profileOf((await common.getPartner(partnerId)).user, dso);
};

const sendDocsReminder = async (partnerId, actor) => {
  const { user, dso } = await common.getPartner(partnerId);
  const dash = await partnerService.getDashboard(partnerId);
  const todo = dash.checklist.filter((c) => !c.done && !c.optional && !c.waiting).map((c) => `• ${c.label}`);
  if (!todo.length) return { sent: false };
  const message = `You're nearly done. To finish your CarryGo registration:\n${todo.join('\n')}`;
  await Promise.all([
    common.notifyEmail(user.email, 'Finish your CarryGo registration', message, common.emailLayout('Finish your CarryGo registration', `<p>You're nearly done. To finish your registration:</p><ul>${todo.map((t) => `<li>${common.escapeHtml(t.slice(2))}</li>`).join('')}</ul>${common.button(`${common.FRONTEND_URL}/partner`, 'Open dashboard')}`)),
    common.notifySms(common.partnerContactPhone(dso, user), `CarryGo: finish your registration — ${todo.length} item${todo.length === 1 ? '' : 's'} left. Open your dashboard at ${common.FRONTEND_URL}/partner`),
  ]);
  dso.lastReminderAt = new Date();
  await dso.save();
  await common.audit({ actorId: actor ? actor.id : undefined, actorType: actor ? 'admin' : 'system', action: 'partner.reminded', targetType: 'partner', targetId: String(partnerId), partnerId: String(partnerId), meta: { items: todo.length } });
  return { sent: true, items: todo.length };
};

// ------------------------------------------------------------------ assets (admin)

const findAsset = async (assetId) => {
  const asset = await PartnerAsset.findById(assetId);
  if (!asset) throw new ApiError(httpStatus.NOT_FOUND, 'Bike not found');
  return asset;
};

const updateAssetTerm = async (assetId, adminUser, { termStart, termExpiry }) => {
  const asset = await findAsset(assetId);
  if (!asset.approvedAt) throw new ApiError(httpStatus.BAD_REQUEST, 'Approve the bike before editing its term');
  if (termStart) asset.termStart = new Date(termStart);
  if (termExpiry) {
    asset.termExpiry = new Date(termExpiry);
    asset.expiryAlertsSent = [];
  }
  if (asset.termStart && asset.termExpiry && asset.termExpiry <= asset.termStart) throw new ApiError(httpStatus.BAD_REQUEST, 'Expiry must be after the start date');
  await asset.save();
  await licenceService.syncLicence(asset.partnerId, 'term_edited');
  await common.audit({ actorId: adminUser.id, actorType: 'admin', action: 'asset.term_edited', targetType: 'asset', targetId: asset.id, partnerId: asset.partnerId, meta: { termStart: asset.termStart, termExpiry: asset.termExpiry } });
  return assetService.presentAsset(asset);
};

const setAssetLock = async (assetId, adminUser, locked) => {
  const asset = await findAsset(assetId);
  asset.locked = !!locked;
  await asset.save();
  await common.audit({ actorId: adminUser.id, actorType: 'admin', action: locked ? 'asset.locked' : 'asset.unlocked', targetType: 'asset', targetId: asset.id, partnerId: asset.partnerId, meta: { plateNumber: asset.plateNumber } });
  return assetService.presentAsset(asset);
};

const markAssetDebranded = async (assetId, adminUser) => {
  const asset = await findAsset(assetId);
  asset.status = 'removed';
  asset.debrandedAt = new Date();
  if (asset.assignedRiderId) await Rider.updateOne({ userId: asset.assignedRiderId }, { $set: { assignedAssetId: null } });
  asset.assignedRiderId = null;
  await asset.save();
  await ApprovalRequest.updateMany({ targetId: asset.id, status: 'pending' }, { $set: { status: 'cancelled' } });
  await licenceService.syncLicence(asset.partnerId, 'asset_debranded');
  await common.audit({ actorId: adminUser.id, actorType: 'admin', action: 'asset.debranded_removed', targetType: 'asset', targetId: asset.id, partnerId: asset.partnerId, meta: { plateNumber: asset.plateNumber } });
  return assetService.presentAsset(asset);
};

const markRebranded = async (assetId, adminUser) => {
  const asset = await findAsset(assetId);
  asset.rebrandingRequested = false;
  await asset.save();
  await common.audit({ actorId: adminUser.id, actorType: 'admin', action: 'asset.rebranded', targetType: 'asset', targetId: asset.id, partnerId: asset.partnerId });
  return assetService.presentAsset(asset);
};

// ------------------------------------------------------------------ prices & settings

const updatePrice = async (assetType, body, adminUser) => {
  await common.ensureDefaultPrices();
  const price = await AssetPrice.findOne({ assetType });
  if (!price) throw new ApiError(httpStatus.NOT_FOUND, 'Unknown asset type');
  ['registrationFee', 'brandingFee', 'renewalFee', 'rebrandingFee'].forEach((k) => {
    if (body[k] !== undefined) price[k] = body[k] === null || body[k] === '' ? null : Number(body[k]);
  });
  await price.save();
  await common.audit({ actorId: adminUser.id, actorType: 'admin', action: 'price.updated', targetType: 'price', targetId: assetType, meta: body });
  return price;
};

const updateSettings = async (body, adminUser) => {
  const settings = await common.getSettings();
  if (body.requiredDocuments) settings.requiredDocuments = body.requiredDocuments;
  await settings.save();
  await common.audit({ actorId: adminUser.id, actorType: 'admin', action: 'settings.updated', targetType: 'settings', meta: { requiredDocuments: (body.requiredDocuments || []).map((d) => d.type) } });
  return settings;
};

const pendingCount = () => ApprovalRequest.countDocuments({ status: 'pending' });

module.exports = {
  listApprovals,
  decide,
  listPartners,
  getPartnerDetail,
  setPartnerLock,
  sendDocsReminder,
  updateAssetTerm,
  setAssetLock,
  markAssetDebranded,
  markRebranded,
  updatePrice,
  updateSettings,
  pendingCount,
  notifyPartner,
  DAY,
};
