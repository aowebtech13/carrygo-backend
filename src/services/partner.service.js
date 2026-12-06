/* eslint-disable prettier/prettier */
/*
 * Partner (DSO) accounts: registration, sign-in, dashboard, profile and riders.
 * A partner is a User with userType 'dso' plus its DSO record.
 */
const ID = require('nodejs-unique-numeric-id-generator');
const httpStatus = require('http-status');
const moment = require('moment');
const jwt = require('jsonwebtoken');
const ApiError = require('../utils/ApiError');
const config = require('../config/config');
const { tokenTypes } = require('../config/tokens');
const {
  User, DSO, Rider, Token, PartnerAsset, PartnerPayment, AssetSlot, ApprovalRequest, PartnerInvite, PartnerAuditLog,
} = require('../models');
const tokenService = require('./token.service');
const { checkUniqueId } = require('./extras.service');
const common = require('./partnerCommon.service');
const licenceService = require('./partnerLicence.service');
const deliveryService = require('./partnerDelivery.service');

const LOGIN_LINK_HOURS = 24;

/** A migrated DSO signing in by any route has claimed their account. */
const markClaimed = async (dso) => {
  if (dso && dso.migrationBatchId && !dso.claimedAt) {
    await DSO.updateOne({ _id: dso._id }, { $set: { claimedAt: new Date() } });
  }
};

const normaliseEmail = (email) => String(email || '').trim().toLowerCase();

// ------------------------------------------------------------------ registration

const EMAIL_TOKEN_MINUTES = 30;
const EMAIL_TOKEN_TYPE = 'partnerEmail';

/**
 * Registration step "2/5": checks the email OTP (sent with
 * POST /v1/web/auth/otp/email/send) and returns a short-lived signed token that
 * proves the email on the next step, where the account is created.
 */
const verifyEmailForRegistration = async (email, otp) => {
  const normalised = normaliseEmail(email);
  // required lazily: otp.service sets up SMS clients that need production env vars
  // eslint-disable-next-line global-require
  await require('./otp.service').verifyOtp(normalised, String(otp));
  const emailToken = jwt.sign({ sub: normalised, type: EMAIL_TOKEN_TYPE }, config.jwt.secret, { expiresIn: `${EMAIL_TOKEN_MINUTES}m` });
  return { emailToken, expiresInMinutes: EMAIL_TOKEN_MINUTES };
};

const assertEmailProof = async (email, body) => {
  if (body.emailToken) {
    try {
      const payload = jwt.verify(body.emailToken, config.jwt.secret);
      if (payload.type === EMAIL_TOKEN_TYPE && payload.sub === email) return;
    } catch (e) {
      // fall through
    }
    throw new ApiError(httpStatus.UNAUTHORIZED, 'Your email confirmation has expired. Go back and confirm your email again.');
  }
  // eslint-disable-next-line global-require
  await require('./otp.service').verifyOtp(email, String(body.otp));
};

/**
 * Registration step "3/5": personal and business details (and a password),
 * proven by the email token from the previous step (or an OTP directly). Also
 * lets an existing DSO or a partner who didn't finish paying pick up where they
 * left off — the email proof shows they own the address.
 */
const register = async (body) => {
  const email = normaliseEmail(body.email);
  await assertEmailProof(email, body);

  const profile = {
    firstName: body.firstName,
    lastName: body.lastName,
    gender: body.gender,
  };
  const partnerFields = {
    businessName: body.businessName,
    companyName: body.businessName,
    businessAddress: body.businessAddress,
    officeLocation: body.businessAddress,
    areaOfOperation: body.areaOfOperation,
    whatsappPhone: body.whatsappPhone,
    callPhone: body.callPhone,
    cacNumber: body.cacNumber || undefined,
    cac: body.cacNumber || undefined,
  };

  let user = await User.findOne({ email });
  if (user && user.userType !== 'dso') {
    throw new ApiError(httpStatus.CONFLICT, 'This email is already used by another CarryGo account. Use a different email for your partner account.');
  }

  if (!user) {
    if (await User.isPhoneNumberTaken(body.callPhone)) {
      throw new ApiError(httpStatus.CONFLICT, 'This phone number is already used by another CarryGo account');
    }
    user = await User.create({
      ...profile,
      email,
      phone: body.callPhone,
      userType: 'dso',
      status: 'incomplete',
      isEmailVerified: true,
      uniqueId: await checkUniqueId(ID.generate(new Date().toJSON())),
    });
  } else {
    Object.assign(user, profile, { isEmailVerified: true });
  }
  if (body.password) user.password = body.password; // hashed by the User model
  await user.save();

  let dso = await DSO.findOne({ userId: user.id });
  if (!dso) dso = new DSO({ userId: user.id });
  Object.keys(partnerFields).forEach((k) => {
    if (partnerFields[k] !== undefined) dso[k] = partnerFields[k];
  });
  if (!dso.registrationStatus) dso.registrationStatus = 'details_entered';
  await dso.save();

  await common.audit({ actorId: user.id, actorType: 'partner', action: 'partner.registered', targetType: 'partner', targetId: user.id, partnerId: user.id });
  const tokens = await tokenService.generateAuthTokens(user);
  return { partnerId: user.id, registrationStatus: dso.registrationStatus, tokens };
};

// ------------------------------------------------------------------ sign-in

const login = async (email, password) => {
  const user = await User.findOne({ email: normaliseEmail(email) });
  if (!user || user.userType !== 'dso' || !user.password || !(await user.isPasswordMatch(password))) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'Incorrect email or password');
  }
  const dso = await DSO.findOne({ userId: user.id });
  if (!dso || !dso.registrationStatus) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'This account isn\'t set up for the partner dashboard yet. Register to continue.');
  }
  if (dso.partnerStatus === 'removed') throw new ApiError(httpStatus.FORBIDDEN, 'This partnership has been removed');
  await markClaimed(dso);
  const tokens = await tokenService.generateAuthTokens(user);
  return { partnerId: user.id, registrationStatus: dso.registrationStatus, tokens };
};

/** One-time sign-in link (24h), emailed after payment or on request. */
const createLoginLink = async (partnerId) => {
  const expires = moment().add(LOGIN_LINK_HOURS, 'hours');
  const token = tokenService.generateToken(partnerId, expires, tokenTypes.PARTNER_LOGIN);
  await tokenService.saveToken(token, partnerId, expires, tokenTypes.PARTNER_LOGIN);
  return `${common.FRONTEND_URL}/partner/auth/link?token=${encodeURIComponent(token)}`;
};

/** "Email me a sign-in link". Always succeeds so emails can't be probed. */
const requestLoginLink = async (email) => {
  const user = await User.findOne({ email: normaliseEmail(email) });
  if (!user || user.userType !== 'dso') return;
  const dso = await DSO.findOne({ userId: user.id });
  if (!dso || !dso.registrationStatus || dso.partnerStatus === 'removed') return;
  const link = await createLoginLink(user.id);
  await common.notifyEmail(
    user.email,
    'Your CarryGo sign-in link',
    `Sign in to your partner dashboard: ${link}\n\nThis link works once and expires in ${LOGIN_LINK_HOURS} hours. If you didn't ask for it, ignore this email.`,
    common.emailLayout('Sign in to CarryGo', `<p>Use this button to sign in to your partner dashboard.</p>${common.button(link, 'Sign in')}<p style="color:#64748b;font-size:13px">This link works once and expires in ${LOGIN_LINK_HOURS} hours. If you didn't ask for it, ignore this email.</p>`)
  );
};

const consumeLoginLink = async (token) => {
  let tokenDoc;
  try {
    tokenDoc = await tokenService.verifyToken(token, tokenTypes.PARTNER_LOGIN);
  } catch (error) {
    throw new ApiError(httpStatus.UNAUTHORIZED, 'This sign-in link is invalid or has expired. Request a new one.');
  }
  await Token.deleteOne({ _id: tokenDoc._id }); // single use
  const user = await User.findById(tokenDoc.user);
  if (!user || user.userType !== 'dso') throw new ApiError(httpStatus.UNAUTHORIZED, 'Account not found');
  const dso = await DSO.findOne({ userId: user.id });
  await markClaimed(dso);
  const tokens = await tokenService.generateAuthTokens(user);
  return { partnerId: user.id, registrationStatus: dso && dso.registrationStatus, needsPassword: !user.password, tokens };
};

const setPassword = async (partnerId, { password, currentPassword }) => {
  const user = await User.findById(partnerId);
  if (user.password && !(currentPassword && (await user.isPasswordMatch(currentPassword)))) {
    throw new ApiError(httpStatus.BAD_REQUEST, 'Your current password is incorrect');
  }
  user.password = password;
  await user.save();
  await common.audit({ actorId: user.id, actorType: 'partner', action: 'partner.password_set', targetType: 'partner', targetId: user.id, partnerId: user.id });
};

// ------------------------------------------------------------------ dashboard

const riderBrief = (rider, user) => ({
  id: user ? user.id : rider.userId,
  firstName: user && user.firstName,
  lastName: user && user.lastName,
  name: user ? `${user.firstName || ''} ${user.lastName || ''}`.trim() : '',
  phone: user && user.phone,
  photo: (user && user.avatar) || rider.passport || null,
  accountStatus: user && user.status, // CarryGo approval: pending/approved/blocked/deleted
  partnerStatus: rider.partnerStatus || 'active',
  assignedAssetId: rider.assignedAssetId || null,
});

const getRiders = async (partnerId) => {
  const riders = await Rider.find({ partnerId: String(partnerId) });
  const users = await User.find({ _id: { $in: riders.map((r) => r.userId) } });
  const byId = new Map(users.map((u) => [u.id, u]));
  return riders
    .map((r) => riderBrief(r, byId.get(String(r.userId))))
    .filter((r) => r.accountStatus !== 'deleted');
};

const profileOf = (user, dso) => ({
  id: user.id,
  firstName: user.firstName,
  lastName: user.lastName,
  gender: user.gender,
  email: user.email,
  hasPassword: !!user.password,
  businessName: dso.businessName || dso.companyName,
  businessAddress: dso.businessAddress || dso.officeLocation,
  areaOfOperation: dso.areaOfOperation,
  whatsappPhone: dso.whatsappPhone,
  callPhone: dso.callPhone || user.phone,
  cacNumber: dso.cacNumber || dso.cac,
  cacDoc: dso.cacDoc,
  photo: dso.photo || user.avatar,
  registrationStatus: dso.registrationStatus,
  partnerStatus: dso.partnerStatus,
  lockedReason: dso.lockedReason,
  partnershipStart: dso.partnershipStart,
  notRenewing: !!dso.notRenewing,
  leavingAcceptedAt: dso.leavingAcceptedAt || null,
});

const getDashboard = async (partnerId) => {
  const { user, dso } = await common.getPartner(partnerId);
  const pid = String(partnerId);
  const [assets, slots, riders, settings, licence, prices, pendingRequests, deliveries] = await Promise.all([
    PartnerAsset.find({ partnerId: pid, status: { $nin: ['removed', 'transferred'] } }).sort({ createdAt: 1 }),
    AssetSlot.find({ partnerId: pid }),
    getRiders(pid),
    common.getSettings(),
    licenceService.getLicenceSummary(pid),
    common.getPrices(),
    ApprovalRequest.find({ partnerId: pid, status: 'pending' }).select('type targetId createdAt'),
    deliveryService.partnerStats(pid),
  ]);
  const now = new Date();

  const slotsByType = {};
  slots.forEach((s) => {
    const row = slotsByType[s.assetType] || { assetType: s.assetType, paid: 0, used: 0 };
    row.paid += s.quantityPaid;
    row.used += s.quantityUsed;
    slotsByType[s.assetType] = row;
  });
  const slotSummary = Object.values(slotsByType).map((r) => ({ ...r, unfilled: Math.max(r.paid - r.used, 0) }));
  const unfilled = slotSummary.reduce((n, r) => n + r.unfilled, 0);

  const requiredTypes = settings.requiredDocuments.map((d) => d.type);
  const missingDocs = assets
    .filter((a) => !a.approvedAt)
    .map((a) => ({
      assetId: a.id,
      plateNumber: a.plateNumber,
      missing: requiredTypes.filter((t) => !a.documents.some((d) => d.type === t && d.status !== 'rejected')),
      declineReason: a.declineReason,
    }))
    .filter((a) => a.missing.length || a.declineReason);

  const checklist = [];
  if (!user.password) checklist.push({ key: 'password', label: 'Set a password for your account', done: false });
  if (unfilled) checklist.push({ key: 'add_assets', label: `Add details for ${unfilled} paid bike${unfilled === 1 ? '' : 's'}`, done: false });
  missingDocs.forEach((m) => checklist.push({
    key: `docs:${m.assetId}`,
    assetId: m.assetId,
    label: m.declineReason
      ? `${m.plateNumber}: CarryGo declined — ${m.declineReason}`
      : `${m.plateNumber}: upload ${m.missing.length} vehicle document${m.missing.length === 1 ? '' : 's'}`,
    done: false,
  }));
  const awaiting = assets.filter((a) => !a.approvedAt && a.docsStatus === 'submitted').length;
  if (awaiting) checklist.push({ key: 'review', label: `${awaiting} bike${awaiting === 1 ? ' is' : 's are'} waiting for CarryGo approval`, done: false, waiting: true });
  if (!(dso.cacNumber || dso.cac)) checklist.push({ key: 'cac', label: 'Add your CAC number (optional)', done: false, optional: true });

  const expiries = assets
    .filter((a) => a.termExpiry)
    .map((a) => ({ assetId: a.id, plateNumber: a.plateNumber, termExpiry: a.termExpiry, termState: a.termState(now), daysLeft: Math.ceil((a.termExpiry - now) / 86400000) }))
    .sort((a, b) => a.termExpiry - b.termExpiry);

  return {
    profile: profileOf(user, dso),
    statusMessage: common.STATUS_MESSAGES[dso.registrationStatus] || '',
    locked: dso.partnerStatus === 'locked',
    counts: {
      assetsTotal: assets.length,
      assetsActive: assets.filter((a) => a.status === 'active' && !a.locked && a.termState(now) !== 'expired').length,
      assetsPending: assets.filter((a) => !a.approvedAt).length,
      ridersTotal: riders.length,
      ridersActive: riders.filter((r) => r.accountStatus === 'approved' && r.partnerStatus === 'active').length,
      unfilledSlots: unfilled,
    },
    slots: slotSummary,
    expiries,
    expiringSoon: expiries.filter((e) => e.termState === 'expiring_soon' || e.termState === 'expired'),
    checklist,
    licence,
    pendingRequests,
    prices: prices.map((p) => ({ assetType: p.assetType, label: p.label, registrationFee: p.registrationFee, brandingFee: p.brandingFee, renewalFee: p.renewalFee, rebrandingFee: p.rebrandingFee, available: p.isPriced() })),
    requiredDocuments: settings.requiredDocuments,
    deliveries, // scan-to-book: requests, jobs, ratings, unread chats
  };
};

// ------------------------------------------------------------------ profile

const PROFILE_USER_FIELDS = ['firstName', 'lastName', 'gender'];
const PROFILE_DSO_FIELDS = ['businessName', 'businessAddress', 'areaOfOperation', 'whatsappPhone', 'callPhone', 'cacNumber'];

const updateProfile = async (partnerId, body) => {
  const { user, dso } = await common.getPartner(partnerId);
  PROFILE_USER_FIELDS.forEach((k) => { if (body[k] !== undefined) user[k] = body[k]; });
  PROFILE_DSO_FIELDS.forEach((k) => { if (body[k] !== undefined) dso[k] = body[k]; });
  if (body.businessName !== undefined) dso.companyName = body.businessName;
  if (body.businessAddress !== undefined) dso.officeLocation = body.businessAddress;
  if (body.cacNumber !== undefined) dso.cac = body.cacNumber;
  await Promise.all([user.save(), dso.save()]);
  await common.audit({ actorId: user.id, actorType: 'partner', action: 'partner.profile_updated', targetType: 'partner', targetId: user.id, partnerId: user.id, meta: { fields: Object.keys(body) } });
  return profileOf(user, dso);
};

const uploadProfileFile = async (partnerId, kind, file) => {
  const { user, dso } = await common.getPartner(partnerId);
  const url = await common.uploadFile(file, kind === 'photo' ? 'partners/photos' : 'partners/cac');
  if (kind === 'photo') dso.photo = url;
  else dso.cacDoc = url;
  await dso.save();
  await common.audit({ actorId: user.id, actorType: 'partner', action: `partner.${kind}_uploaded`, targetType: 'partner', targetId: user.id, partnerId: user.id });
  return profileOf(user, dso);
};

// ------------------------------------------------------------------ riders

const findOwnRider = async (partnerId, riderUserId) => {
  const rider = await Rider.findOne({ userId: String(riderUserId), partnerId: String(partnerId) });
  if (!rider) throw new ApiError(httpStatus.NOT_FOUND, 'Rider not found');
  return rider;
};

const inviteRider = async (partnerId, { name, phone, email }) => {
  const { dso } = await common.getPartner(partnerId);
  const invite = await PartnerInvite.create({ partnerId: String(partnerId), name, phone, email });
  const link = `${common.FRONTEND_URL}/dso-rider-registration?partner=${encodeURIComponent(String(partnerId))}`;
  const business = dso.businessName || dso.companyName || 'your partner';
  const text = `${business} has invited you to ride with CarryGo. Sign up here: ${link}`;
  await Promise.all([
    common.notifySms(phone, text),
    email ? common.notifyEmail(email, `${business} invited you to ride with CarryGo`, text, common.emailLayout('You\'re invited to ride with CarryGo', `<p>${common.escapeHtml(business)} has invited you to ride with CarryGo. Sign up, and CarryGo will review your details.</p>${common.button(link, 'Sign up as a rider')}`)) : null,
  ]);
  await common.audit({ actorId: String(partnerId), actorType: 'partner', action: 'rider.invited', targetType: 'invite', targetId: invite.id, partnerId: String(partnerId), meta: { phone, email } });
  return { invite, link };
};

const setRiderActive = async (partnerId, riderUserId, active) => {
  const rider = await findOwnRider(partnerId, riderUserId);
  rider.partnerStatus = active ? 'active' : 'inactive';
  await rider.save();
  await common.audit({ actorId: String(partnerId), actorType: 'partner', action: active ? 'rider.reactivated' : 'rider.deactivated', targetType: 'rider', targetId: String(riderUserId), partnerId: String(partnerId) });
  return rider;
};

const requestRiderRemoval = async (partnerId, riderUserId, note) => {
  await findOwnRider(partnerId, riderUserId);
  const existing = await ApprovalRequest.findOne({ type: 'rider_removal', targetId: String(riderUserId), status: 'pending' });
  if (existing) return existing;
  const request = await ApprovalRequest.create({ type: 'rider_removal', targetId: String(riderUserId), partnerId: String(partnerId), requestedBy: String(partnerId), note });
  await common.audit({ actorId: String(partnerId), actorType: 'partner', action: 'rider.removal_requested', targetType: 'rider', targetId: String(riderUserId), partnerId: String(partnerId), meta: { note } });
  return request;
};

const listInvites = (partnerId) => PartnerInvite.find({ partnerId: String(partnerId) }).sort({ createdAt: -1 }).limit(50);

/**
 * Links a newly registered rider to the partner they picked (or were invited by).
 * Accepts the partner's user id; older clients sent a display name, which is ignored.
 */
const linkRiderToPartner = async (riderUserId, partnerId, contact = {}) => {
  if (!partnerId || !/^[0-9a-fA-F]{24}$/.test(String(partnerId))) return false;
  const partner = await User.findById(partnerId);
  if (!partner || partner.userType !== 'dso') return false;
  await Rider.updateOne({ userId: String(riderUserId) }, { $set: { partnerId: String(partnerId), partnerStatus: 'active' } });
  const or = [];
  if (contact.phone) or.push({ phone: contact.phone });
  if (contact.email) or.push({ email: normaliseEmail(contact.email) });
  if (or.length) await PartnerInvite.updateMany({ partnerId: String(partnerId), status: { $in: ['sent', 'queued'] }, $or: or }, { $set: { status: 'joined' } });
  return true;
};

// ------------------------------------------------------------------ leaving (P18)

/** The partner won't renew any bike and is leaving CarryGo. CarryGo schedules de-branding. */
const markLeaving = async (partnerId, note) => {
  const { dso } = await common.getPartner(partnerId);
  const pid = String(partnerId);
  if (dso.notRenewing) throw new ApiError(httpStatus.BAD_REQUEST, 'You’ve already told CarryGo you’re leaving');
  await ApprovalRequest.create({ type: 'leaving', targetId: pid, partnerId: pid, requestedBy: pid, note, payload: { scope: 'partner' } });
  dso.notRenewing = true;
  await dso.save();
  await PartnerAsset.updateMany({ partnerId: pid, status: { $nin: ['removed', 'transferred'] } }, { $set: { notRenewing: true } });
  await common.audit({ actorId: pid, actorType: 'partner', action: 'partner.leaving', targetType: 'partner', targetId: pid, partnerId: pid, meta: { note } });
  return profileOf((await common.getPartner(partnerId)).user, dso);
};

/** Changed their mind before CarryGo acted on it. */
const cancelLeaving = async (partnerId) => {
  const { user, dso } = await common.getPartner(partnerId);
  const pid = String(partnerId);
  const pending = await ApprovalRequest.findOne({ type: 'leaving', partnerId: pid, targetId: pid, status: 'pending' });
  if (!pending) throw new ApiError(httpStatus.BAD_REQUEST, dso.leavingAcceptedAt ? 'CarryGo has already scheduled de-branding. Contact CarryGo to stay.' : 'You haven’t said you’re leaving');
  pending.status = 'cancelled';
  await pending.save();
  dso.notRenewing = false;
  await dso.save();
  await PartnerAsset.updateMany({ partnerId: pid, debrandingScheduled: { $ne: true } }, { $set: { notRenewing: false } });
  await common.audit({ actorId: pid, actorType: 'partner', action: 'partner.leaving_cancelled', targetType: 'partner', targetId: pid, partnerId: pid });
  return profileOf(user, dso);
};

// ------------------------------------------------------------------ activity

const getActivity = (partnerId, { page = 1, limit = 30 } = {}) =>
  PartnerAuditLog.paginate({ partnerId: String(partnerId) }, { sortBy: 'createdAt:desc', page, limit });

const getPayments = (partnerId) => PartnerPayment.find({ partnerId: String(partnerId), status: 'success' }).sort({ paidAt: -1 });

module.exports = {
  verifyEmailForRegistration,
  register,
  login,
  createLoginLink,
  requestLoginLink,
  consumeLoginLink,
  setPassword,
  getDashboard,
  updateProfile,
  uploadProfileFile,
  getRiders,
  inviteRider,
  setRiderActive,
  requestRiderRemoval,
  listInvites,
  linkRiderToPartner,
  getActivity,
  getPayments,
  profileOf,
  markLeaving,
  cancelLeaving,
};
