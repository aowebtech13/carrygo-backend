/* eslint-disable prettier/prettier, no-await-in-loop, no-restricted-syntax, no-param-reassign */
/*
 * Phase 2 migration: move existing DSOs and their bikes onto partner accounts,
 * batch by batch. CarryGo uploads a CSV (parsed in the admin screen and sent
 * here as rows), checks a preview, imports it, then invites each partner to
 * claim their account and set a password.
 *
 * Imported bikes are already branded and approved, so they go straight in as
 * active, with the term end date from the CSV and a sticker code.
 */
const ID = require('nodejs-unique-numeric-id-generator');
const httpStatus = require('http-status');
const moment = require('moment');
const ApiError = require('../utils/ApiError');
const { tokenTypes } = require('../config/tokens');
const {
  User, DSO, Rider, Token, PartnerAsset, PartnerInvite, MigrationBatch,
} = require('../models');
const tokenService = require('./token.service');
const { checkUniqueId } = require('./extras.service');
const common = require('./partnerCommon.service');
const licenceService = require('./partnerLicence.service');

const CLAIM_DAYS = 30;
const MAX_ROWS = 500;
const LIVE = ['pending_approval', 'active', 'inactive', 'removal_requested', 'transfer_pending'];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\+?[0-9 ]{7,16}$/;

const clean = (v) => (v == null ? '' : String(v).trim());
const upper = (v) => clean(v).toUpperCase();
const compact = (v) => upper(v).replace(/[^A-Z0-9]/g, '');

const TYPE_WORDS = {
  motorcycle: 'motorcycle', motorbike: 'motorcycle', bike: 'motorcycle', okada: 'motorcycle', 'motor cycle': 'motorcycle',
  truck: 'truck_van', van: 'truck_van', truck_van: 'truck_van', 'truck / van': 'truck_van', 'truck/van': 'truck_van', bus: 'truck_van',
  car: 'sedan_suv', sedan: 'sedan_suv', suv: 'sedan_suv', sedan_suv: 'sedan_suv', 'sedan / suv': 'sedan_suv', 'sedan/suv': 'sedan_suv',
};

/** 2027-03-31, 31/03/2027, 31-03-2027 or 31 Mar 2027. */
const parseDate = (v) => {
  const text = clean(v);
  if (!text) return null;
  const m = moment(text, ['YYYY-MM-DD', 'DD/MM/YYYY', 'D/M/YYYY', 'DD-MM-YYYY', 'D-M-YYYY', 'D MMM YYYY', 'D MMMM YYYY'], true);
  return m.isValid() ? m.endOf('day').toDate() : undefined;
};

/** 08031234567, +2348031234567 and 2348031234567 are the same number. */
const phoneVariants = (v) => {
  const raw = clean(v);
  const digits = raw.replace(/\D/g, '');
  const out = new Set([raw, digits, `+${digits}`]);
  let local = null;
  if (digits.startsWith('234') && digits.length === 13) local = `0${digits.slice(3)}`;
  if (digits.startsWith('0') && digits.length === 11) local = digits;
  if (local) {
    out.add(local);
    out.add(`234${local.slice(1)}`);
    out.add(`+234${local.slice(1)}`);
  }
  return [...out].filter(Boolean);
};

const splitName = (name) => {
  const parts = clean(name).split(/\s+/).filter(Boolean);
  return { firstName: parts[0] || '', lastName: parts.slice(1).join(' ') };
};

const normaliseRow = (r, i) => {
  const vehicleText = clean(r.vehicleType).toLowerCase();
  return {
    line: Number(r.line) || i + 2, // CSV line number (header is line 1)
    companyName: clean(r.companyName),
    contactName: clean(r.contactName),
    email: clean(r.email).toLowerCase(),
    phone: clean(r.phone),
    plateNumber: upper(r.plate || r.plateNumber),
    vehicleType: vehicleText ? TYPE_WORDS[vehicleText] || null : 'motorcycle',
    vehicleTypeRaw: clean(r.vehicleType),
    riderPhone: clean(r.riderPhone),
    termEnd: parseDate(r.termEndDate),
    termEndRaw: clean(r.termEndDate),
    chassisNumber: upper(r.chassisNumber),
    engineNumber: upper(r.engineNumber),
    brand: clean(r.brand),
    colour: clean(r.colour),
    areaOfOperation: ['island', 'mainland'].includes(clean(r.areaOfOperation).toLowerCase()) ? clean(r.areaOfOperation).toLowerCase() : null,
    errors: [],
    warnings: [],
  };
};

/**
 * Checks every row without changing anything.
 * @returns {Promise<{rows: object[], summary: object}>}
 */
const preview = async (input) => {
  if (!Array.isArray(input) || !input.length) throw new ApiError(httpStatus.BAD_REQUEST, 'The file has no rows');
  if (input.length > MAX_ROWS) throw new ApiError(httpStatus.BAD_REQUEST, `Import at most ${MAX_ROWS} rows at a time. Split the file into batches.`);
  const rows = input.map(normaliseRow);
  const now = new Date();

  // ---- per-row checks
  rows.forEach((r) => {
    if (!r.companyName) r.errors.push('Company name is missing');
    if (!r.contactName) r.errors.push('Contact name is missing');
    if (!EMAIL_RE.test(r.email)) r.errors.push(r.email ? 'Email is not valid' : 'Email is missing');
    if (!PHONE_RE.test(r.phone)) r.errors.push(r.phone ? 'Phone is not valid' : 'Phone is missing');
    if (!r.plateNumber) r.errors.push('Plate is missing');
    if (!r.vehicleType) r.errors.push(`Vehicle type "${r.vehicleTypeRaw}" isn't one of motorcycle, truck/van, sedan/SUV`);
    if (!r.vehicleTypeRaw) r.warnings.push('No vehicle type: imported as a motorcycle');
    if (r.riderPhone && !PHONE_RE.test(r.riderPhone)) r.errors.push('Rider phone is not valid');
    if (r.termEnd === undefined) r.errors.push(`Term end date "${r.termEndRaw}" isn't a date (use YYYY-MM-DD or DD/MM/YYYY)`);
    else if (r.termEnd === null) r.warnings.push('No term end date: the term will run 12 months from import');
    else if (r.termEnd <= now) r.warnings.push('Term already ended: the bike page will say "Partnership expired"');
  });

  // ---- within the file
  const plates = new Map();
  const groups = new Map();
  rows.forEach((r) => {
    const key = compact(r.plateNumber);
    if (key) {
      if (plates.has(key)) r.errors.push(`Same plate as line ${plates.get(key)}`);
      else plates.set(key, r.line);
    }
    if (r.email) {
      const g = groups.get(r.email);
      if (!g) groups.set(r.email, r);
      else if (g.companyName.toLowerCase() !== r.companyName.toLowerCase() || !phoneVariants(g.phone).some((p) => phoneVariants(r.phone).includes(p))) {
        r.errors.push(`Company or phone differs from line ${g.line}, which has the same email`);
      }
    }
  });

  // ---- against the database
  const existingPlates = await PartnerAsset.find({ status: { $in: LIVE } }).select('plateNumber chassisNumber engineNumber');
  const plateSet = new Map(existingPlates.filter((a) => a.plateNumber).map((a) => [compact(a.plateNumber), a]));
  const chassisSet = new Set(existingPlates.map((a) => a.chassisNumber).filter(Boolean));
  const engineSet = new Set(existingPlates.map((a) => a.engineNumber).filter(Boolean));
  rows.forEach((r) => {
    if (r.plateNumber && plateSet.has(compact(r.plateNumber))) r.errors.push('This plate is already on a CarryGo partner account');
    if (r.chassisNumber && chassisSet.has(r.chassisNumber)) r.errors.push('This chassis number is already registered');
    if (r.engineNumber && engineSet.has(r.engineNumber)) r.errors.push('This engine number is already registered');
  });

  for (const [email, first] of groups) {
    const user = await User.findOne({ email });
    const members = rows.filter((r) => r.email === email);
    if (user && user.userType !== 'dso') {
      members.forEach((r) => r.errors.push('This email belongs to a non-partner CarryGo account'));
      // eslint-disable-next-line no-continue
      continue;
    }
    if (user) {
      const dso = await DSO.findOne({ userId: user.id });
      if (dso && dso.registrationStatus) first.warnings.push('Already has a partner account: bikes will be added to it');
      else first.warnings.push('Existing DSO: their account will be set up for the partner dashboard');
    } else if (PHONE_RE.test(first.phone)) {
      const phoneOwner = await User.findOne({ phone: { $in: phoneVariants(first.phone) } });
      if (phoneOwner) members.forEach((r) => r.errors.push('This phone number belongs to another CarryGo account'));
    }
  }

  for (const r of rows.filter((x) => x.riderPhone && PHONE_RE.test(x.riderPhone))) {
    const rider = await User.findOne({ phone: { $in: phoneVariants(r.riderPhone) }, userType: 'rider' });
    if (!rider) r.warnings.push("Rider isn't on CarryGo yet: they'll be invited by SMS with the claim invite");
  }

  const summary = {
    rows: rows.length,
    partners: groups.size,
    bikes: rows.length,
    rowsWithErrors: rows.filter((r) => r.errors.length).length,
    rowsWithWarnings: rows.filter((r) => r.warnings.length).length,
  };
  return { rows, summary };
};

const linkRider = async (asset, partnerId, riderPhone) => {
  const user = await User.findOne({ phone: { $in: phoneVariants(riderPhone) }, userType: 'rider' });
  const rider = user && (await Rider.findOne({ userId: user.id }));
  if (rider && (!rider.partnerId || String(rider.partnerId) === String(partnerId))) {
    if (rider.assignedAssetId && rider.assignedAssetId !== asset.id) {
      await PartnerAsset.updateOne({ _id: rider.assignedAssetId }, { $set: { assignedRiderId: null } });
    }
    rider.partnerId = String(partnerId);
    rider.partnerStatus = 'active';
    rider.assignedAssetId = asset.id;
    await rider.save();
    asset.assignedRiderId = user.id;
    await asset.save();
    return 'linked';
  }
  if (!rider) {
    await PartnerInvite.create({ partnerId: String(partnerId), phone: riderPhone, status: 'queued' });
    return 'invited';
  }
  return 'skipped'; // rides for another partner
};

/**
 * Imports a checked file. Refuses if any row still has errors.
 */
const importBatch = async (name, input, adminUser) => {
  const { rows, summary } = await preview(input);
  if (summary.rowsWithErrors) throw new ApiError(httpStatus.BAD_REQUEST, `${summary.rowsWithErrors} row${summary.rowsWithErrors === 1 ? ' has' : 's have'} errors. Fix the file and check it again.`);

  const batch = await MigrationBatch.create({ name: clean(name) || `Import ${moment().format('D MMM YYYY HH:mm')}`, createdBy: adminUser.id });
  const now = new Date();
  const byEmail = new Map();
  rows.forEach((r) => byEmail.set(r.email, [...(byEmail.get(r.email) || []), r]));

  for (const [email, group] of byEmail) {
    const first = group[0];
    let user = await User.findOne({ email });
    let created = false;
    if (!user) {
      const { firstName, lastName } = splitName(first.contactName);
      user = await User.create({
        firstName,
        lastName,
        email,
        phone: first.phone,
        userType: 'dso',
        status: 'incomplete',
        isEmailVerified: false,
        uniqueId: await checkUniqueId(ID.generate(new Date().toJSON())),
      });
      created = true;
    }
    let dso = await DSO.findOne({ userId: user.id });
    if (!dso) dso = new DSO({ userId: user.id });
    if (!dso.businessName) dso.businessName = first.companyName;
    if (!dso.companyName) dso.companyName = first.companyName;
    if (!dso.callPhone) dso.callPhone = first.phone;
    if (!dso.whatsappPhone) dso.whatsappPhone = first.phone;
    if (!dso.areaOfOperation && first.areaOfOperation) dso.areaOfOperation = first.areaOfOperation;
    const wasPartner = !!dso.registrationStatus;
    if (!wasPartner) {
      // they paid and were branded in the old process
      dso.registrationStatus = 'complete';
      dso.completedAt = now;
      dso.partnershipStart = dso.partnershipStart || dso.dateRegistered || now;
      dso.migrationBatchId = batch.id;
    }
    await dso.save();
    if (created || !wasPartner) batch.partnerIds.push(user.id);
    if (created) batch.partnersCreated += 1;
    else batch.partnersUpdated += 1;

    for (const r of group) {
      const termExpiry = r.termEnd || common.addTerm(now);
      const asset = await PartnerAsset.create({
        partnerId: user.id,
        assetType: r.vehicleType,
        plateNumber: r.plateNumber,
        chassisNumber: r.chassisNumber || undefined,
        engineNumber: r.engineNumber || undefined,
        brand: r.brand || undefined,
        colour: r.colour || undefined,
        status: 'active',
        docsStatus: 'approved',
        approvedAt: now,
        termStart: moment(termExpiry).subtract(common.TERM_MONTHS, 'months').toDate(),
        termExpiry,
        shortCode: await common.newShortCode(),
        migrated: true,
        migrationBatchId: batch.id,
      });
      batch.assetsCreated += 1;
      if (r.riderPhone) {
        const outcome = await linkRider(asset, user.id, r.riderPhone);
        if (outcome === 'linked') batch.ridersLinked += 1;
        if (outcome === 'invited') batch.ridersInvited += 1;
      }
    }
    await licenceService.syncLicence(user.id, 'migrated');
    await common.audit({ actorId: adminUser.id, actorType: 'admin', action: 'partner.migrated', targetType: 'partner', targetId: user.id, partnerId: user.id, meta: { batchId: batch.id, bikes: group.length } });
  }
  await batch.save();
  return batch;
};

// ------------------------------------------------------------------ batches & claim invites

const batchStats = async (batch) => {
  const [invited, claimed] = await Promise.all([
    DSO.countDocuments({ userId: { $in: batch.partnerIds }, claimInvitedAt: { $ne: null } }),
    DSO.countDocuments({ userId: { $in: batch.partnerIds }, claimedAt: { $ne: null } }),
  ]);
  return { ...batch.toJSON(), partners: batch.partnerIds.length, invited, claimed };
};

const listBatches = async () => {
  const batches = await MigrationBatch.find({}).sort({ createdAt: -1 }).limit(100);
  return Promise.all(batches.map(batchStats));
};

const getBatch = async (batchId) => {
  const batch = await MigrationBatch.findById(batchId);
  if (!batch) throw new ApiError(httpStatus.NOT_FOUND, 'Batch not found');
  const [users, dsos, assets] = await Promise.all([
    User.find({ _id: { $in: batch.partnerIds } }).select('firstName lastName email phone password'),
    DSO.find({ userId: { $in: batch.partnerIds } }),
    PartnerAsset.find({ migrationBatchId: batch.id }).select('partnerId plateNumber shortCode termExpiry assignedRiderId'),
  ]);
  const dsoMap = new Map(dsos.map((d) => [d.userId, d]));
  const partners = users.map((u) => {
    const d = dsoMap.get(u.id) || {};
    const mine = assets.filter((a) => a.partnerId === u.id);
    return {
      id: u.id,
      businessName: d.businessName || d.companyName,
      name: `${u.firstName || ''} ${u.lastName || ''}`.trim(),
      email: u.email,
      phone: d.callPhone || u.phone,
      bikes: mine.map((a) => ({ id: a.id, plateNumber: a.plateNumber, shortCode: a.shortCode, termExpiry: a.termExpiry, hasRider: !!a.assignedRiderId })),
      claimInvitedAt: d.claimInvitedAt || null,
      claimedAt: d.claimedAt || null,
    };
  });
  return { batch: await batchStats(batch), partners };
};

const claimLink = async (userId) => {
  await Token.deleteMany({ user: userId, type: tokenTypes.PARTNER_CLAIM });
  const expires = moment().add(CLAIM_DAYS, 'days');
  const token = tokenService.generateToken(userId, expires, tokenTypes.PARTNER_CLAIM);
  await tokenService.saveToken(token, userId, expires, tokenTypes.PARTNER_CLAIM);
  return `${common.FRONTEND_URL}/partner/claim?token=${encodeURIComponent(token)}`;
};

/**
 * Emails and texts each partner in the batch a link to claim their account.
 * By default only partners not yet invited; resend: true includes them too.
 * Riders queued during import are invited at the same time.
 */
const sendClaimInvites = async (batchId, adminUser, { partnerIds, resend = false } = {}) => {
  const batch = await MigrationBatch.findById(batchId);
  if (!batch) throw new ApiError(httpStatus.NOT_FOUND, 'Batch not found');
  let targets = batch.partnerIds;
  if (partnerIds && partnerIds.length) targets = targets.filter((id) => partnerIds.includes(id));
  const dsos = await DSO.find({ userId: { $in: targets }, claimedAt: null });
  let sent = 0;
  for (const dso of dsos) {
    if (!resend && dso.claimInvitedAt) continue; // eslint-disable-line no-continue
    const user = await User.findById(dso.userId);
    if (!user) continue; // eslint-disable-line no-continue
    const link = await claimLink(user.id);
    const business = dso.businessName || dso.companyName || 'your business';
    const bikes = await PartnerAsset.countDocuments({ partnerId: user.id, status: { $nin: ['removed', 'transferred'] } });
    const text = `CarryGo has moved ${business} onto the new partner dashboard. Claim your account to see your ${bikes} bike${bikes === 1 ? '' : 's'}, riders and licence: ${link}`;
    await Promise.all([
      common.notifyEmail(
        user.email,
        'Claim your CarryGo partner account',
        `${text}\n\nThis link expires in ${CLAIM_DAYS} days.`,
        common.emailLayout('Claim your partner account', `<p>Hi ${common.escapeHtml(user.firstName || '')},</p><p>CarryGo has moved <b>${common.escapeHtml(business)}</b> onto the new partner dashboard. Your ${bikes} bike${bikes === 1 ? ' is' : 's are'} already there.</p><p>Claim your account and set a password to see your fleet, riders, terms and CarryGo licence.</p>${common.button(link, 'Claim my account')}<p style="color:#64748b;font-size:13px">This link expires in ${CLAIM_DAYS} days.</p>`)
      ),
      common.notifySms(common.partnerContactPhone(dso, user), `CarryGo: ${text}`),
    ]);
    const queued = await PartnerInvite.find({ partnerId: user.id, status: 'queued' });
    for (const invite of queued) {
      const riderLink = `${common.FRONTEND_URL}/dso-rider-registration?partner=${encodeURIComponent(user.id)}`;
      await common.notifySms(invite.phone, `${business} has invited you to ride with CarryGo. Sign up here: ${riderLink}`);
      invite.status = 'sent';
      await invite.save();
    }
    dso.claimInvitedAt = new Date();
    await dso.save();
    await common.audit({ actorId: adminUser.id, actorType: 'admin', action: 'partner.claim_invited', targetType: 'partner', targetId: user.id, partnerId: user.id, meta: { batchId: batch.id } });
    sent += 1;
  }
  return { sent };
};

// ------------------------------------------------------------------ claiming (public)

const verifyClaimToken = async (token) => {
  try {
    const doc = await tokenService.verifyToken(token, tokenTypes.PARTNER_CLAIM);
    if (doc.expires < new Date()) throw new Error('expired');
    return doc;
  } catch (e) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'This invite link is invalid or has expired. Ask CarryGo to send a new one, or sign in with your email.');
  }
};

/** What the claim page shows before the partner sets a password. */
const previewClaim = async (token) => {
  const doc = await verifyClaimToken(token);
  const { user, dso } = await common.getPartner(doc.user);
  const bikes = await PartnerAsset.countDocuments({ partnerId: user.id, status: { $nin: ['removed', 'transferred'] } });
  return {
    businessName: dso.businessName || dso.companyName,
    firstName: user.firstName,
    email: user.email,
    phone: dso.callPhone || user.phone,
    bikes,
    alreadyClaimed: !!dso.claimedAt,
  };
};

/** Sets the password, marks the account claimed and signs the partner in. */
const claimAccount = async (token, password) => {
  const doc = await verifyClaimToken(token);
  const { user, dso } = await common.getPartner(doc.user);
  if (dso.partnerStatus === 'removed') throw new ApiError(httpStatus.FORBIDDEN, 'This partnership has been removed');
  user.password = password;
  user.isEmailVerified = true;
  await user.save();
  dso.claimedAt = dso.claimedAt || new Date();
  await dso.save();
  await Token.deleteMany({ user: user.id, type: tokenTypes.PARTNER_CLAIM });
  await common.audit({ actorId: user.id, actorType: 'partner', action: 'partner.claimed', targetType: 'partner', targetId: user.id, partnerId: user.id });
  const tokens = await tokenService.generateAuthTokens(user);
  return { partnerId: user.id, registrationStatus: dso.registrationStatus, tokens };
};

module.exports = {
  preview,
  importBatch,
  listBatches,
  getBatch,
  sendClaimInvites,
  previewClaim,
  claimAccount,
  phoneVariants,
  parseDate,
};
