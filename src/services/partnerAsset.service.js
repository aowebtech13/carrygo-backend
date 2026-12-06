/* eslint-disable prettier/prettier, no-param-reassign */
/*
 * Partner assets (bikes): add from a paid slot, documents, edits, pause,
 * removal requests and rider assignment. Anything that changes what's on the
 * road goes to the CarryGo approvals queue.
 */
const httpStatus = require('http-status');
const ApiError = require('../utils/ApiError');
const { User, Rider, PartnerAsset, AssetSlot, ApprovalRequest } = require('../models');
const common = require('./partnerCommon.service');

const IDENTITY_FIELDS = ['plateNumber', 'chassisNumber', 'engineNumber'];
const FREE_FIELDS = ['brand', 'colour'];
const ACTIVE_FOR_DUPLICATES = ['pending_approval', 'active', 'inactive', 'removal_requested', 'transfer_pending'];

const norm = (v) => (v == null ? v : String(v).trim().toUpperCase());

/**
 * Blocks a chassis or engine number already on another live asset, and logs
 * the attempt so CarryGo can see it.
 */
const assertNoDuplicate = async ({ chassisNumber, engineNumber }, { partnerId, excludeId } = {}) => {
  const or = [];
  if (chassisNumber) or.push({ chassisNumber: norm(chassisNumber) });
  if (engineNumber) or.push({ engineNumber: norm(engineNumber) });
  if (!or.length) return;
  const query = { $or: or, status: { $in: ACTIVE_FOR_DUPLICATES } };
  if (excludeId) query._id = { $ne: excludeId };
  const clash = await PartnerAsset.findOne(query);
  if (!clash) return;
  const field = clash.chassisNumber === norm(chassisNumber) ? 'chassis' : 'engine';
  await common.audit({
    actorId: partnerId, actorType: 'partner', action: 'asset.duplicate_blocked', targetType: 'asset', targetId: clash.id, partnerId,
    meta: { field, value: field === 'chassis' ? norm(chassisNumber) : norm(engineNumber), existingPartnerId: clash.partnerId },
  });
  throw new ApiError(httpStatus.CONFLICT, `A vehicle with this ${field} number is already registered with CarryGo. Contact CarryGo if you believe this is a mistake.`);
};

const findOwnAsset = async (partnerId, assetId) => {
  const asset = await PartnerAsset.findOne({ _id: assetId, partnerId: String(partnerId) });
  if (!asset) throw new ApiError(httpStatus.NOT_FOUND, 'Bike not found');
  return asset;
};

const presentAsset = async (asset, now = new Date()) => {
  const json = asset.toJSON();
  json.termState = asset.termState(now);
  json.daysLeft = asset.termExpiry ? Math.ceil((asset.termExpiry - now) / 86400000) : null;
  json.bikeUrl = asset.shortCode ? common.bikeUrl(asset.shortCode) : null;
  json.pendingRequests = await ApprovalRequest.find({ targetId: asset.id, status: 'pending' }).select('type note createdAt payload');
  if (asset.assignedRiderId) {
    const user = await User.findById(asset.assignedRiderId).select('firstName lastName phone avatar');
    json.assignedRider = user ? { id: user.id, name: `${user.firstName || ''} ${user.lastName || ''}`.trim(), phone: user.phone, photo: user.avatar } : null;
  }
  return json;
};

const listAssets = async (partnerId, { status } = {}) => {
  const query = { partnerId: String(partnerId) };
  if (status === 'expired' || status === 'expiring') {
    query.approvedAt = { $ne: null };
    query.status = { $nin: ['removed', 'transferred'] };
  } else if (status) query.status = status;
  else query.status = { $nin: ['removed', 'transferred'] };
  let assets = await PartnerAsset.find(query).sort({ termExpiry: 1, createdAt: 1 });
  const now = new Date();
  if (status === 'expired') assets = assets.filter((a) => a.termState(now) === 'expired');
  if (status === 'expiring') assets = assets.filter((a) => ['expiring_soon', 'expired'].includes(a.termState(now)));
  return Promise.all(assets.map((a) => presentAsset(a, now)));
};

const getAsset = async (partnerId, assetId) => presentAsset(await findOwnAsset(partnerId, assetId));

/**
 * Adds a bike using one paid slot of its type. If no slot is left, the partner
 * must pay first (HTTP 402).
 */
const createAsset = async (partnerId, body, files = []) => {
  const pid = String(partnerId);
  await assertNoDuplicate(body, { partnerId: pid });

  const slot = await AssetSlot.findOneAndUpdate(
    { partnerId: pid, assetType: body.assetType, $expr: { $lt: ['$quantityUsed', '$quantityPaid'] } },
    { $inc: { quantityUsed: 1 } },
    { new: true, sort: { createdAt: 1 } }
  );
  if (!slot) {
    throw new ApiError(httpStatus.PAYMENT_REQUIRED, 'You have no paid slots left for this vehicle type. Pay for another bike first.');
  }

  let asset;
  try {
    const photos = [];
    // eslint-disable-next-line no-restricted-syntax
    for (const file of files.slice(0, 5)) {
      // eslint-disable-next-line no-await-in-loop
      photos.push(await common.uploadFile(file, 'partners/assets'));
    }
    asset = await PartnerAsset.create({
      partnerId: pid,
      assetType: body.assetType,
      slotId: slot.id,
      plateNumber: norm(body.plateNumber),
      chassisNumber: norm(body.chassisNumber),
      engineNumber: norm(body.engineNumber),
      brand: body.brand,
      colour: body.colour,
      photos,
    });
  } catch (error) {
    await AssetSlot.updateOne({ _id: slot._id }, { $inc: { quantityUsed: -1 } }); // give the slot back
    throw error;
  }

  await common.audit({ actorId: pid, actorType: 'partner', action: 'asset.added', targetType: 'asset', targetId: asset.id, partnerId: pid, meta: { plateNumber: asset.plateNumber, assetType: asset.assetType } });
  await common.recomputeRegistrationStatus(pid);
  return presentAsset(asset);
};

/** Queues a full approval once every required document is uploaded. */
const submitIfComplete = async (asset, partnerId) => {
  const settings = await common.getSettings();
  const required = settings.requiredDocuments.map((d) => d.type);
  const hasAll = required.every((t) => asset.documents.some((d) => d.type === t && d.status !== 'rejected'));
  if (!hasAll) {
    if (asset.docsStatus !== 'rejected') asset.docsStatus = 'missing';
    return false;
  }
  asset.docsStatus = 'submitted';
  asset.declineReason = undefined;
  const type = asset.approvedAt ? 'documents' : 'asset';
  const exists = await ApprovalRequest.exists({ type, targetId: asset.id, status: 'pending' });
  if (!exists) {
    await ApprovalRequest.create({ type, targetId: asset.id, partnerId: String(partnerId), requestedBy: String(partnerId) });
  }
  return true;
};

const uploadDocument = async (partnerId, assetId, docType, file) => {
  const pid = String(partnerId);
  const asset = await findOwnAsset(pid, assetId);
  if (['removed', 'transferred'].includes(asset.status)) throw new ApiError(httpStatus.BAD_REQUEST, 'This bike has been removed');
  const settings = await common.getSettings();
  if (!settings.requiredDocuments.some((d) => d.type === docType)) throw new ApiError(httpStatus.BAD_REQUEST, 'Unknown document type');

  const url = await common.uploadFile(file, 'partners/documents');
  asset.documents = asset.documents.filter((d) => d.type !== docType);
  asset.documents.push({ type: docType, url, status: 'pending', uploadedAt: new Date() });
  // A previous decline is cleared once every rejected document has been replaced.
  if (asset.docsStatus === 'rejected' && !asset.documents.some((d) => d.status === 'rejected')) asset.docsStatus = 'missing';
  await submitIfComplete(asset, pid);
  await asset.save();

  await common.audit({ actorId: pid, actorType: 'partner', action: 'asset.document_uploaded', targetType: 'asset', targetId: asset.id, partnerId: pid, meta: { docType, plateNumber: asset.plateNumber } });
  await common.recomputeRegistrationStatus(pid);
  return presentAsset(asset);
};

/**
 * Edits a bike. Before approval every field is editable; after approval,
 * plate/chassis/engine changes become a request for CarryGo to approve.
 */
const updateAsset = async (partnerId, assetId, body) => {
  const pid = String(partnerId);
  const asset = await findOwnAsset(pid, assetId);
  if (['removed', 'transferred'].includes(asset.status)) throw new ApiError(httpStatus.BAD_REQUEST, 'This bike has been removed');

  FREE_FIELDS.forEach((k) => { if (body[k] !== undefined) asset[k] = body[k]; });
  const changes = {};
  IDENTITY_FIELDS.forEach((k) => {
    if (body[k] !== undefined && norm(body[k]) !== asset[k]) changes[k] = norm(body[k]);
  });
  if (Object.keys(changes).length) {
    await assertNoDuplicate(changes, { partnerId: pid, excludeId: asset._id });
    if (!asset.approvedAt) {
      Object.assign(asset, changes);
    } else {
      await ApprovalRequest.updateMany({ type: 'asset_change', targetId: asset.id, status: 'pending' }, { $set: { status: 'cancelled' } });
      await ApprovalRequest.create({ type: 'asset_change', targetId: asset.id, partnerId: pid, requestedBy: pid, payload: changes, note: body.note });
    }
  }
  await asset.save();
  await common.audit({ actorId: pid, actorType: 'partner', action: asset.approvedAt && Object.keys(changes).length ? 'asset.change_requested' : 'asset.updated', targetType: 'asset', targetId: asset.id, partnerId: pid, meta: { changes, fields: Object.keys(body) } });
  return presentAsset(asset);
};

/** Pause or resume an approved bike (no CarryGo approval needed). */
const setActive = async (partnerId, assetId, active) => {
  const pid = String(partnerId);
  const asset = await findOwnAsset(pid, assetId);
  if (!asset.approvedAt) throw new ApiError(httpStatus.BAD_REQUEST, 'Only approved bikes can be paused or resumed');
  if (!['active', 'inactive'].includes(asset.status)) throw new ApiError(httpStatus.BAD_REQUEST, `This bike is ${asset.status.replace('_', ' ')}`);
  asset.status = active ? 'active' : 'inactive';
  await asset.save();
  await common.audit({ actorId: pid, actorType: 'partner', action: active ? 'asset.resumed' : 'asset.paused', targetType: 'asset', targetId: asset.id, partnerId: pid, meta: { plateNumber: asset.plateNumber } });
  return presentAsset(asset);
};

const requestRemoval = async (partnerId, assetId, note) => {
  const pid = String(partnerId);
  const asset = await findOwnAsset(pid, assetId);
  if (['removed', 'transferred', 'removal_requested'].includes(asset.status)) throw new ApiError(httpStatus.BAD_REQUEST, 'Removal has already been requested or done');
  await ApprovalRequest.create({ type: 'removal', targetId: asset.id, partnerId: pid, requestedBy: pid, note, payload: { previousStatus: asset.status } });
  asset.status = 'removal_requested';
  await asset.save();
  await common.audit({ actorId: pid, actorType: 'partner', action: 'asset.removal_requested', targetType: 'asset', targetId: asset.id, partnerId: pid, meta: { note, plateNumber: asset.plateNumber } });
  return presentAsset(asset);
};

/**
 * P17: the partner reports a bike sold. CarryGo then removes it, or moves it
 * (and its QR) to the new owner's partner account.
 */
const reportSold = async (partnerId, assetId, { note, newOwnerName, newOwnerPhone, newOwnerEmail } = {}) => {
  const pid = String(partnerId);
  const asset = await findOwnAsset(pid, assetId);
  if (!asset.approvedAt) throw new ApiError(httpStatus.BAD_REQUEST, 'This bike isn’t approved yet. Request its removal instead.');
  if (['removed', 'transferred', 'transfer_pending'].includes(asset.status)) throw new ApiError(httpStatus.BAD_REQUEST, 'This bike has already been reported or removed');
  await ApprovalRequest.updateMany({ targetId: asset.id, type: { $in: ['removal', 'leaving'] }, status: 'pending' }, { $set: { status: 'cancelled' } });
  const previousStatus = asset.status === 'removal_requested' ? 'active' : asset.status;
  await ApprovalRequest.create({
    type: 'transfer', targetId: asset.id, partnerId: pid, requestedBy: pid, note,
    payload: { previousStatus, newOwner: { name: newOwnerName || undefined, phone: newOwnerPhone || undefined, email: newOwnerEmail ? String(newOwnerEmail).toLowerCase() : undefined } },
  });
  asset.status = 'transfer_pending';
  await asset.save();
  await common.audit({ actorId: pid, actorType: 'partner', action: 'asset.sold_reported', targetType: 'asset', targetId: asset.id, partnerId: pid, meta: { note, plateNumber: asset.plateNumber, newOwnerEmail } });
  return presentAsset(asset);
};

/** P18: the partner won't renew this bike. CarryGo then schedules de-branding. */
const markNotRenewing = async (partnerId, assetId, note) => {
  const pid = String(partnerId);
  const asset = await findOwnAsset(pid, assetId);
  if (!asset.approvedAt || ['removed', 'transferred', 'transfer_pending'].includes(asset.status)) throw new ApiError(httpStatus.BAD_REQUEST, 'Only approved bikes on your fleet can be marked as not renewing');
  if (asset.notRenewing) throw new ApiError(httpStatus.BAD_REQUEST, 'You’ve already told CarryGo you won’t renew this bike');
  await ApprovalRequest.create({ type: 'leaving', targetId: asset.id, partnerId: pid, requestedBy: pid, note, payload: { scope: 'asset' } });
  asset.notRenewing = true;
  await asset.save();
  await common.audit({ actorId: pid, actorType: 'partner', action: 'asset.not_renewing', targetType: 'asset', targetId: asset.id, partnerId: pid, meta: { note, plateNumber: asset.plateNumber } });
  return presentAsset(asset);
};

/** Assign (or clear, with riderId null) the rider on a bike. One bike per rider. */
const assignRider = async (partnerId, assetId, riderUserId) => {
  const pid = String(partnerId);
  const asset = await findOwnAsset(pid, assetId);
  if (!asset.approvedAt || ['removed', 'transferred'].includes(asset.status)) throw new ApiError(httpStatus.BAD_REQUEST, 'Riders can only be assigned to approved bikes');

  if (riderUserId) {
    const rider = await Rider.findOne({ userId: String(riderUserId), partnerId: pid });
    if (!rider) throw new ApiError(httpStatus.NOT_FOUND, 'Rider not found');
    const user = await User.findById(riderUserId);
    if (!user || user.status !== 'approved') throw new ApiError(httpStatus.BAD_REQUEST, 'This rider hasn\'t been approved by CarryGo yet');
    if (rider.partnerStatus === 'inactive') throw new ApiError(httpStatus.BAD_REQUEST, 'Reactivate this rider before assigning a bike');
    // free the rider's previous bike and the bike's previous rider
    if (rider.assignedAssetId && rider.assignedAssetId !== asset.id) {
      await PartnerAsset.updateOne({ _id: rider.assignedAssetId }, { $set: { assignedRiderId: null } });
    }
    if (asset.assignedRiderId && asset.assignedRiderId !== String(riderUserId)) {
      await Rider.updateOne({ userId: asset.assignedRiderId }, { $set: { assignedAssetId: null } });
    }
    rider.assignedAssetId = asset.id;
    await rider.save();
    asset.assignedRiderId = String(riderUserId);
  } else {
    if (asset.assignedRiderId) await Rider.updateOne({ userId: asset.assignedRiderId }, { $set: { assignedAssetId: null } });
    asset.assignedRiderId = null;
  }
  asset.lastActivityAt = new Date();
  await asset.save();
  await common.audit({ actorId: pid, actorType: 'partner', action: riderUserId ? 'asset.rider_assigned' : 'asset.rider_unassigned', targetType: 'asset', targetId: asset.id, partnerId: pid, meta: { riderId: riderUserId || null, plateNumber: asset.plateNumber } });
  return presentAsset(asset);
};

module.exports = {
  listAssets,
  getAsset,
  createAsset,
  uploadDocument,
  updateAsset,
  setActive,
  requestRemoval,
  reportSold,
  markNotRenewing,
  assignRider,
  assertNoDuplicate,
  presentAsset,
  submitIfComplete,
};
