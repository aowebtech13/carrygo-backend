/* eslint-disable prettier/prettier, no-param-reassign */
/*
 * Phase 2 "scan-to-book": the public bike page behind each QR sticker,
 * "Report this bike or rider", and CarryGo's enforcement tools (lookup by plate
 * or code, cancel and reissue a sticker code, reports queue).
 *
 * The public page never shows a rider's full name or phone number, nor the
 * bike's chassis/engine numbers.
 */
const httpStatus = require('http-status');
const ApiError = require('../utils/ApiError');
const { User, DSO, Rider, PartnerAsset, BikeReport } = require('../models');
const common = require('./partnerCommon.service');
const assetService = require('./partnerAsset.service');

// still branded and on the road while one of these is pending
const ON_ROAD = ['active', 'removal_requested', 'transfer_pending'];

/** "cg-abc 234", "https://carrygo.org/b/CGABC234" -> "CGABC234" */
const normaliseCode = (raw) => {
  let text = String(raw || '').trim();
  const fromUrl = /\/b\/([^/?#\s]+)/i.exec(text);
  if (fromUrl) text = decodeURIComponent(fromUrl[1]);
  return text.toUpperCase().replace(/[^A-Z0-9]/g, '');
};

/** Matches a plate however it was typed: "lag 123 ab" finds "LAG-123AB". */
const plateRegex = (code) => new RegExp(`^[^A-Z0-9]*${code.split('').join('[^A-Z0-9]*')}[^A-Z0-9]*$`);

/**
 * What the public page should say about a bike.
 * @returns {'active'|'expired'|'not_active'|'removed'|'transferred'}
 */
const publicState = (asset, dso, now = new Date()) => {
  if (asset.status === 'transferred') return 'transferred';
  if (asset.status === 'removed' || (dso && dso.partnerStatus === 'removed')) return 'removed';
  if (!asset.approvedAt) return 'not_active';
  if (!asset.termExpiry || asset.termExpiry <= now) return 'expired';
  if (asset.locked || (dso && dso.partnerStatus === 'locked') || !ON_ROAD.includes(asset.status)) return 'not_active';
  return 'active';
};

/** The rider currently assigned to the bike, if they still ride for its owner. */
const currentRider = async (asset) => {
  if (!asset.assignedRiderId) return null;
  const [user, rider] = await Promise.all([
    User.findById(asset.assignedRiderId).select('firstName lastName phone avatar status'),
    Rider.findOne({ userId: String(asset.assignedRiderId) }),
  ]);
  if (!user || !rider || String(rider.partnerId || '') !== String(asset.partnerId) || user.status === 'deleted') return null;
  return {
    user,
    rider,
    verified: user.status === 'approved' && (rider.partnerStatus || 'active') === 'active',
    photo: user.avatar || rider.passport || null,
  };
};

/** Phone in WhatsApp's international form (08031234567 -> 2348031234567), or null. */
const whatsappNumber = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('234') && digits.length === 13) return digits;
  if (digits.startsWith('0') && digits.length === 11) return `234${digits.slice(1)}`;
  if (/^[789]\d{9}$/.test(digits)) return `234${digits}`;
  return digits.length >= 10 ? digits : null;
};

const businessNameOf = (dso) => (dso && (dso.businessName || dso.companyName)) || 'CarryGo partner';

const findByCode = async (code) => {
  const asset = await PartnerAsset.findOne({ shortCode: code });
  if (asset) return { asset, retired: false };
  const old = await PartnerAsset.findOne({ 'retiredCodes.code': code });
  return old ? { asset: old, retired: true } : null;
};

// ------------------------------------------------------------------ public

/**
 * Public bike page data (S2/S3).
 */
const getPublicBike = async (rawCode) => {
  const code = normaliseCode(rawCode);
  const found = code.length >= 4 ? await findByCode(code) : null;
  if (!found) throw new ApiError(httpStatus.NOT_FOUND, "We couldn't find a CarryGo bike with this code. It may be fake.");
  if (found.retired) {
    // a cancelled sticker: say so, and show nothing that could help someone use it
    return { code, state: 'cancelled', bookable: false, reportable: true };
  }
  const { asset } = found;
  const dso = await DSO.findOne({ userId: asset.partnerId });
  const state = publicState(asset, dso);
  const out = {
    code,
    state,
    bookable: state === 'active',
    reportable: true,
    plateNumber: asset.plateNumber,
    assetType: asset.assetType,
    brand: asset.brand,
    colour: asset.colour,
    photo: asset.photos[0] || null,
    partner: null,
    rider: null,
    validTo: null,
  };
  if (state === 'removed' || state === 'transferred') return out; // no current owner to show
  out.partner = { businessName: businessNameOf(dso), photo: (dso && dso.photo) || null, whatsapp: null };
  // bookings go to the bike's owner on WhatsApp (never the rider), and only while it's active
  if (state === 'active') {
    let phone = dso && (dso.whatsappPhone || dso.callPhone);
    if (!phone) {
      const owner = await User.findById(asset.partnerId).select('phone');
      phone = owner && owner.phone;
    }
    out.partner.whatsapp = whatsappNumber(phone);
  }
  out.validTo = asset.termExpiry || null;
  if (state === 'active') {
    const r = await currentRider(asset);
    if (r) out.rider = { firstName: r.user.firstName || 'Rider', photo: r.photo, verified: r.verified };
  }
  return out;
};

/**
 * "Report this bike or rider" (S7). Linked to the bike, its owner and the rider
 * assigned at that moment, and lands in the admin queue.
 */
const createReport = async (rawCode, body, file) => {
  const code = normaliseCode(rawCode);
  const found = code.length >= 4 ? await findByCode(code) : null;
  if (!found) throw new ApiError(httpStatus.NOT_FOUND, "We couldn't find a CarryGo bike with this code.");
  const { asset } = found;
  const photo = file ? await common.uploadFile(file, 'partners/reports') : undefined;
  const report = await BikeReport.create({
    assetId: asset.id,
    partnerId: asset.partnerId,
    riderId: asset.assignedRiderId || null,
    shortCode: code,
    plateNumber: asset.plateNumber,
    category: body.category || 'other',
    description: body.description,
    photo,
    reporterName: body.name || undefined,
    reporterContact: body.contact || undefined,
  });
  await common.audit({
    actorType: 'system', action: 'report.created', targetType: 'report', targetId: report.id,
    meta: { assetId: asset.id, partnerId: asset.partnerId, plateNumber: asset.plateNumber, category: report.category, retiredCode: found.retired },
  });
  return { id: report.id, reference: report.id.slice(-6).toUpperCase() };
};

// ------------------------------------------------------------------ admin: lookup

const fullName = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() : '');

const describeForAdmin = async (asset, matchedBy, now = new Date()) => {
  const [owner, dso, rider, openReports, totalReports] = await Promise.all([
    User.findById(asset.partnerId).select('firstName lastName email phone'),
    DSO.findOne({ userId: asset.partnerId }),
    currentRider(asset),
    BikeReport.countDocuments({ assetId: asset.id, status: { $in: ['open', 'reviewing'] } }),
    BikeReport.countDocuments({ assetId: asset.id }),
  ]);
  return {
    matchedBy,
    state: publicState(asset, dso, now),
    asset: {
      id: asset.id,
      plateNumber: asset.plateNumber,
      shortCode: asset.shortCode,
      bikeUrl: asset.shortCode ? common.bikeUrl(asset.shortCode) : null,
      retiredCodes: asset.retiredCodes,
      assetType: asset.assetType,
      brand: asset.brand,
      colour: asset.colour,
      chassisNumber: asset.chassisNumber,
      engineNumber: asset.engineNumber,
      photo: asset.photos[0] || null,
      status: asset.status,
      locked: asset.locked,
      migrated: asset.migrated,
      approvedAt: asset.approvedAt,
      termStart: asset.termStart,
      termExpiry: asset.termExpiry,
      termState: asset.termState(now),
      daysLeft: asset.termExpiry ? Math.ceil((asset.termExpiry - now) / 86400000) : null,
      debrandedAt: asset.debrandedAt,
    },
    owner: {
      id: asset.partnerId,
      businessName: businessNameOf(dso),
      name: fullName(owner),
      email: owner && owner.email,
      phone: (dso && dso.callPhone) || (owner && owner.phone),
      partnerStatus: dso && dso.partnerStatus,
      registrationStatus: dso && dso.registrationStatus,
    },
    rider: rider
      ? { id: rider.user.id, name: fullName(rider.user), phone: rider.user.phone, photo: rider.photo, verified: rider.verified, accountStatus: rider.user.status }
      : null,
    reports: { open: openReports, total: totalReports },
  };
};

/**
 * Enforcement lookup: by sticker code (current or cancelled), plate, or a
 * scanned bike-page URL.
 */
const lookup = async (q) => {
  const code = normaliseCode(q);
  if (code.length < 3) throw new ApiError(httpStatus.BAD_REQUEST, 'Enter at least 3 letters or numbers of the plate or code');
  const [byCode, byRetired, byPlate] = await Promise.all([
    PartnerAsset.find({ shortCode: code }).limit(1),
    PartnerAsset.find({ 'retiredCodes.code': code }).limit(5),
    PartnerAsset.find({ plateNumber: plateRegex(code) }).sort({ updatedAt: -1 }).limit(20),
  ]);
  const seen = new Set();
  const hits = [];
  const add = (list, matchedBy) => list.forEach((a) => { if (!seen.has(a.id)) { seen.add(a.id); hits.push({ a, matchedBy }); } });
  add(byCode, 'code');
  add(byRetired, 'cancelled_code');
  add(byPlate, 'plate');
  const now = new Date();
  return { query: code, results: await Promise.all(hits.map((h) => describeForAdmin(h.a, h.matchedBy, now))) };
};

/**
 * Cancels a bike's sticker code and gives it a new one. The old sticker then
 * shows "This code has been cancelled".
 */
const reissueCode = async (assetId, adminUser, reason) => {
  const asset = await PartnerAsset.findById(assetId);
  if (!asset) throw new ApiError(httpStatus.NOT_FOUND, 'Bike not found');
  if (!asset.approvedAt) throw new ApiError(httpStatus.BAD_REQUEST, 'This bike gets its code when CarryGo approves it');
  const old = asset.shortCode;
  if (old) asset.retiredCodes.push({ code: old, retiredAt: new Date(), retiredBy: adminUser.id, reason });
  asset.shortCode = await common.newShortCode();
  await asset.save();
  await common.audit({
    actorId: adminUser.id, actorType: 'admin', action: 'asset.code_reissued', targetType: 'asset', targetId: asset.id, partnerId: asset.partnerId,
    meta: { plateNumber: asset.plateNumber, oldCode: old, newCode: asset.shortCode, reason },
  });
  try {
    const { user, dso } = await common.getPartner(asset.partnerId);
    const message = `The sticker code for ${asset.plateNumber} was changed to ${asset.shortCode}. The old sticker no longer works — CarryGo will fit a new one, or print it from your dashboard.`;
    await Promise.all([
      common.notifyEmail(user.email, 'New sticker code for your bike', message, common.emailLayout('New sticker code', `<p>${common.escapeHtml(message)}</p>${common.button(`${common.FRONTEND_URL}/partner/assets/${asset.id}`, 'Open bike')}`)),
      common.notifySms(common.partnerContactPhone(dso, user), `CarryGo: ${message}`),
    ]);
  } catch (e) {
    // partner may have been removed; the code change still stands
  }
  return assetService.presentAsset(asset);
};

// ------------------------------------------------------------------ admin: reports

const REPORT_STATUSES = ['open', 'reviewing', 'resolved', 'dismissed'];

const listReports = async ({ status = 'open', assetId, partnerId, page = 1, limit = 20 } = {}) => {
  const filter = {};
  if (status === 'active') filter.status = { $in: ['open', 'reviewing'] };
  else if (status && status !== 'all') filter.status = status;
  if (assetId) filter.assetId = assetId;
  if (partnerId) filter.partnerId = partnerId;
  const result = await BikeReport.paginate(filter, { sortBy: 'createdAt:desc', page, limit });
  const partnerIds = [...new Set(result.results.map((r) => r.partnerId).filter(Boolean))];
  const riderIds = [...new Set(result.results.map((r) => r.riderId).filter(Boolean))];
  const [dsos, riders] = await Promise.all([
    DSO.find({ userId: { $in: partnerIds } }),
    User.find({ _id: { $in: riderIds } }).select('firstName lastName phone avatar'),
  ]);
  const dsoMap = new Map(dsos.map((d) => [d.userId, d]));
  const riderMap = new Map(riders.map((u) => [u.id, u]));
  result.results = result.results.map((r) => {
    const rider = r.riderId && riderMap.get(r.riderId);
    return {
      ...r.toJSON(),
      reference: r.id.slice(-6).toUpperCase(),
      partner: r.partnerId ? { id: r.partnerId, businessName: businessNameOf(dsoMap.get(r.partnerId)) } : null,
      rider: rider ? { id: rider.id, name: fullName(rider), phone: rider.phone, photo: rider.avatar } : null,
    };
  });
  const grouped = await BikeReport.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]);
  const counts = { all: 0 };
  REPORT_STATUSES.forEach((s) => { counts[s] = 0; });
  grouped.forEach((g) => { counts[g._id] = g.n; counts.all += g.n; });
  counts.active = counts.open + counts.reviewing;
  result.counts = counts;
  return result;
};

const updateReport = async (reportId, adminUser, { status, note }) => {
  const report = await BikeReport.findById(reportId);
  if (!report) throw new ApiError(httpStatus.NOT_FOUND, 'Report not found');
  if (status) report.status = status;
  if (note !== undefined) report.adminNote = note;
  report.handledBy = adminUser.id;
  report.handledAt = new Date();
  await report.save();
  await common.audit({
    actorId: adminUser.id, actorType: 'admin', action: `report.${report.status}`, targetType: 'report', targetId: report.id,
    meta: { assetId: report.assetId, partnerId: report.partnerId, note },
  });
  return report;
};

const openReportCount = () => BikeReport.countDocuments({ status: 'open' });

module.exports = {
  normaliseCode,
  whatsappNumber,
  publicState,
  getPublicBike,
  createReport,
  lookup,
  reissueCode,
  listReports,
  updateReport,
  openReportCount,
};
