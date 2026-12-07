/* eslint-disable prettier/prettier, no-param-reassign */
/*
 * Phase 3 scan-to-book: request a delivery from the bike page, chat with the
 * bike's owner (the partner/DSO — riders are never in the chat), agree a
 * price, and run the job through accepted -> picked up -> delivered, then
 * rate it. CarryGo can read and post in every chat.
 *
 * Customers have no account: their phone is confirmed with a one-time code and
 * they get a private link (a random token, stored hashed). Riders get their own
 * private job link by SMS, since the rider app is unchanged.
 */
const crypto = require('crypto');
const httpStatus = require('http-status');
const ApiError = require('../utils/ApiError');
const {
  User, DSO, Rider, PartnerAsset, DeliveryRequest, DeliveryMessage, DeliveryJob,
} = require('../models');
const common = require('./partnerCommon.service');
const enforcement = require('./partnerEnforcement.service');
const earnings = require('./partnerEarnings.service');

// required lazily: otp.service sets up SMS clients that need production env vars
// eslint-disable-next-line global-require
const otpService = () => require('./otp.service');

const sha256 = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');
const newToken = () => crypto.randomBytes(24).toString('hex');
const sameHash = (token, hash) => {
  if (!token || !hash) return false;
  const a = Buffer.from(sha256(token));
  const b = Buffer.from(String(hash));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** 08031234567 and +2348031234567 are stored the same way: 08031234567. */
const localPhone = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.startsWith('234') && digits.length === 13) return `0${digits.slice(3)}`;
  if (/^[789]\d{9}$/.test(digits)) return `0${digits}`;
  return digits || String(phone || '').trim();
};

const naira = (n) => `₦${Number(n).toLocaleString('en-NG')}`;
const businessNameOf = (dso) => (dso && (dso.businessName || dso.companyName)) || 'CarryGo partner';
const fullName = (u) => (u ? `${u.firstName || ''} ${u.lastName || ''}`.trim() : '');
const chatLink = (requestId, token) => `${common.FRONTEND_URL}/d/${requestId}${token ? `?t=${token}` : ''}`;
const partnerChatLink = (requestId) => `${common.FRONTEND_URL}/partner/deliveries/${requestId}`;
const riderLink = (jobId, token) => `${common.FRONTEND_URL}/r/${jobId}?t=${token}`;

// ------------------------------------------------------------------ bikes

/** The bike behind a sticker code, only while it can take new bookings. */
const bookableBike = async (rawCode) => {
  const code = enforcement.normaliseCode(rawCode);
  const asset = code.length >= 4 ? await PartnerAsset.findOne({ shortCode: code }) : null;
  if (!asset) throw new ApiError(httpStatus.NOT_FOUND, "We couldn't find a CarryGo bike with this code.");
  const dso = await DSO.findOne({ userId: asset.partnerId });
  if (enforcement.publicState(asset, dso) !== 'active') throw new ApiError(httpStatus.BAD_REQUEST, "This bike isn't taking CarryGo bookings right now.");
  return { asset, dso };
};

/** New jobs need the bike to still be active (open jobs may finish after it expires). */
const assertStillBookable = async (assetId) => {
  const asset = await PartnerAsset.findById(assetId);
  const dso = asset && (await DSO.findOne({ userId: asset.partnerId }));
  if (!asset || enforcement.publicState(asset, dso) !== 'active') {
    throw new ApiError(httpStatus.BAD_REQUEST, "This bike's CarryGo partnership isn't active any more, so a new job can't start.");
  }
  return { asset, dso };
};

// ------------------------------------------------------------------ messages & notifications

const addMessage = async (request, senderType, { senderId, kind = 'text', body = '', amount } = {}) => {
  const message = await DeliveryMessage.create({ requestId: request.id, senderType, senderId, kind, body, amount });
  request.lastMessageAt = message.createdAt;
  request.lastMessageBy = senderType;
  if (senderType === 'partner') request.partnerReadAt = message.createdAt;
  if (senderType === 'customer') request.customerReadAt = message.createdAt;
  return message;
};

const notifyPartner = async (partnerId, subject, text, requestId) => {
  try {
    const { user, dso } = await common.getPartner(partnerId);
    const link = partnerChatLink(requestId);
    await Promise.all([
      common.notifyEmail(user.email, subject, `${text}\n\n${link}`, common.emailLayout(subject, `<p>${common.escapeHtml(text)}</p>${common.button(link, 'Open the chat')}`)),
      common.notifySms(common.partnerContactPhone(dso, user), `CarryGo: ${text} ${link}`),
    ]);
  } catch (e) {
    // partner may have been removed; the chat still works
  }
};

const notifyCustomer = (request, text) => common.notifySms(request.customerPhone, `CarryGo: ${text} ${chatLink(request.id)}`);

// ------------------------------------------------------------------ presenting

const presentJob = async (job, role) => {
  if (!job) return null;
  const out = {
    id: job.id,
    status: job.status,
    agreedPrice: job.agreedPrice,
    history: job.history,
    rating: job.rating && job.rating.score ? job.rating : null,
    cancelReason: job.cancelReason,
    paymentMethod: job.paymentMethod,
    paymentStatus: job.paymentStatus,
    createdAt: job.createdAt,
    rider: null,
  };
  if (role !== 'customer') {
    out.commissionRate = job.commissionRate;
    out.commission = job.commission;
    out.cashFee = job.cashFee || 0;
    out.partnerShare = earnings.partnerShare(job);
  }
  if (role === 'carrygo') out.payment = await earnings.paymentSummary(job);
  if (job.riderId) {
    const [user, rider] = await Promise.all([User.findById(job.riderId).select('firstName lastName phone avatar'), Rider.findOne({ userId: job.riderId })]);
    const photo = (user && user.avatar) || (rider && rider.passport) || null;
    // customers see the rider like on the bike page: first name and photo only
    out.rider = role === 'customer'
      ? { firstName: (user && user.firstName) || 'Rider', photo }
      : { id: job.riderId, name: fullName(user), phone: user && user.phone, photo };
  }
  return out;
};

/**
 * One chat, shaped for whoever is looking at it.
 * @param {'customer'|'partner'|'carrygo'} role
 */
const THREAD_PAGE = 200; // newest messages sent when a chat is opened
const OLDER_PAGE = 100; // sent per "Show earlier messages"

const toDate = (v) => {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * The messages to send with a thread:
 *  - since: only messages from that time on (polling; the page merges them)
 *  - before: the page of messages just before that time (scrolling back)
 *  - neither: the newest THREAD_PAGE messages
 * Previously every open and every 5-second poll sent the first 500 messages,
 * so long chats were slow and their newest messages were cut off.
 */
const loadMessages = async (requestId, { since, before } = {}) => {
  const sinceAt = toDate(since);
  if (sinceAt) {
    const list = await DeliveryMessage.find({ requestId, createdAt: { $gte: sinceAt } }).sort({ createdAt: 1, _id: 1 }).limit(500);
    return { list, extra: { messagesSince: sinceAt } };
  }
  const beforeAt = toDate(before);
  const size = beforeAt ? OLDER_PAGE : THREAD_PAGE;
  const filter = beforeAt ? { requestId, createdAt: { $lt: beforeAt } } : { requestId };
  const newest = await DeliveryMessage.find(filter).sort({ createdAt: -1, _id: -1 }).limit(size + 1);
  const hasOlder = newest.length > size;
  return { list: newest.slice(0, size).reverse(), extra: beforeAt ? { messagesBefore: beforeAt, hasOlder } : { hasOlder } };
};

const presentThread = async (request, role, window = {}) => {
  const [loaded, job, dso, asset] = await Promise.all([
    loadMessages(request.id, window),
    request.jobId ? DeliveryJob.findById(request.jobId) : null,
    DSO.findOne({ userId: request.partnerId }),
    PartnerAsset.findById(request.assetId).select('assignedRiderId photos'),
  ]);
  const out = {
    id: request.id,
    status: request.status,
    plateNumber: request.plateNumber,
    shortCode: request.shortCode,
    pickup: request.pickup,
    dropoff: request.dropoff,
    description: request.description,
    customerName: request.customerName,
    offer: request.offer && request.offer.amount != null ? { amount: request.offer.amount, by: request.offer.by, at: request.offer.at } : null,
    agreedBy: request.agreedBy,
    closedReason: request.closedReason,
    createdAt: request.createdAt,
    partner: { businessName: businessNameOf(dso) },
    bikePhoto: (asset && asset.photos && asset.photos[0]) || null,
    messages: loaded.list.map((m) => ({ id: m.id, senderType: m.senderType, kind: m.kind, body: m.body, amount: m.amount, createdAt: m.createdAt })),
    ...loaded.extra,
    job: await presentJob(job, role),
  };
  if (role !== 'customer') {
    out.customerPhone = request.customerPhone;
    out.partnerId = request.partnerId;
    out.assetId = request.assetId;
    out.defaultRiderId = (asset && asset.assignedRiderId) || null;
  }
  return out;
};

// ------------------------------------------------------------------ customer

/** Step 1: text a one-time code to the customer's phone. */
const sendRequestCode = async (rawCode, phone) => {
  await bookableBike(rawCode);
  await otpService().sendOtp(localPhone(phone));
  return { sent: true };
};

/** Step 2: confirm the code, create the request and open the chat. */
const createRequest = async (rawCode, body) => {
  const { asset, dso } = await bookableBike(rawCode);
  const phone = localPhone(body.phone);
  await otpService().verifyOtp(phone, String(body.otp));
  const token = newToken();
  const request = new DeliveryRequest({
    assetId: asset.id,
    partnerId: asset.partnerId,
    shortCode: asset.shortCode,
    plateNumber: asset.plateNumber,
    customerPhone: phone,
    customerName: body.name || undefined,
    pickup: body.pickup,
    dropoff: body.dropoff,
    description: body.description,
    customerTokenHash: sha256(token),
  });
  await addMessage(request, 'system', { kind: 'event', body: `Delivery requested: ${body.pickup} to ${body.dropoff}. ${businessNameOf(dso)} will reply here.` });
  await request.save();
  await common.audit({ actorType: 'system', action: 'delivery.requested', targetType: 'delivery', targetId: request.id, partnerId: asset.partnerId, meta: { plateNumber: asset.plateNumber } });
  await Promise.all([
    notifyPartner(asset.partnerId, 'New delivery request', `New delivery request for ${asset.plateNumber}: ${body.pickup} to ${body.dropoff}. Reply and agree a price.`, request.id),
    common.notifySms(phone, `CarryGo: your delivery request to ${businessNameOf(dso)} is open. Keep this link to chat and track it: ${chatLink(request.id, token)}`),
  ]);
  return { requestId: request.id, token };
};

const loadForCustomer = async (requestId, token) => {
  const request = /^[0-9a-fA-F]{24}$/.test(String(requestId)) ? await DeliveryRequest.findById(requestId).select('+customerTokenHash') : null;
  if (!request || !sameHash(token, request.customerTokenHash)) throw new ApiError(httpStatus.NOT_FOUND, 'This chat link is invalid. Open the link we sent by SMS.');
  return request;
};

const loadForPartner = async (partnerId, requestId) => {
  const request = await DeliveryRequest.findOne({ _id: requestId, partnerId: String(partnerId) });
  if (!request) throw new ApiError(httpStatus.NOT_FOUND, 'Chat not found');
  return request;
};

const loadAny = async (requestId) => {
  const request = await DeliveryRequest.findById(requestId);
  if (!request) throw new ApiError(httpStatus.NOT_FOUND, 'Chat not found');
  return request;
};

const markRead = async (request, role) => {
  const field = { customer: 'customerReadAt', partner: 'partnerReadAt' }[role];
  if (field) await DeliveryRequest.updateOne({ _id: request.id }, { $set: { [field]: new Date() } });
};

/** @param {{since?: string, before?: string}} window which messages to include */
const viewThread = async (request, role, window = {}) => {
  if (!window.before) await markRead(request, role);
  return presentThread(request, role, window);
};

// ------------------------------------------------------------------ chat actions (shared)

const chatOpen = async (request) => {
  if (['declined', 'cancelled'].includes(request.status)) return false;
  if (request.status === 'job') {
    const job = await DeliveryJob.findById(request.jobId).select('status');
    return !!job && !['delivered', 'cancelled'].includes(job.status);
  }
  return true;
};

/**
 * @param {'customer'|'partner'|'carrygo'} role
 */
const postMessage = async (request, role, actorId, body) => {
  if (role !== 'carrygo' && !(await chatOpen(request))) throw new ApiError(httpStatus.BAD_REQUEST, 'This chat is closed.');
  const partnerHadReplied = role === 'partner' && (await DeliveryMessage.exists({ requestId: request.id, senderType: 'partner' }));
  await addMessage(request, role, { senderId: actorId, body });
  await request.save();
  if (role === 'partner' && !partnerHadReplied) await notifyCustomer(request, `${request.plateNumber}'s owner replied to your delivery request.`);
  if (role === 'carrygo') await notifyCustomer(request, 'CarryGo sent a message about your delivery.');
  return presentThread(request, role);
};

const createJob = async (request) => {
  await assertStillBookable(request.assetId);
  const settings = await common.getSettings();
  const rate = Number(settings.commissionRate) || 0;
  const cashFee = Math.max(0, Math.round(Number(settings.cashJobFee) || 0));
  const price = request.offer.amount;
  const job = await DeliveryJob.create({
    requestId: request.id,
    assetId: request.assetId,
    partnerId: request.partnerId,
    customerPhone: request.customerPhone,
    customerName: request.customerName,
    pickup: request.pickup,
    dropoff: request.dropoff,
    description: request.description,
    agreedPrice: price,
    commissionRate: rate,
    commission: Math.round((price * rate) / 100),
    cashFee,
    status: 'agreed',
    history: [{ status: 'agreed', at: new Date(), by: 'both' }],
  });
  request.status = 'job';
  request.jobId = job.id;
  await addMessage(request, 'system', { kind: 'event', body: `Price agreed: ${naira(price)}. The partner will confirm and assign a rider.` });
  await common.audit({ actorType: 'system', action: 'delivery.job_agreed', targetType: 'job', targetId: job.id, partnerId: request.partnerId, meta: { plateNumber: request.plateNumber, agreedPrice: price } });
  await notifyPartner(request.partnerId, 'Delivery price agreed', `Price agreed for ${request.plateNumber}: ${naira(price)}, ${request.pickup} to ${request.dropoff}. Confirm and assign a rider.`, request.id);
  return job;
};

const makeOffer = async (request, role, actorId, amount) => {
  if (request.status !== 'open') throw new ApiError(httpStatus.BAD_REQUEST, 'A price can only be offered while the request is open.');
  request.offer = { amount, by: role, at: new Date() };
  request.agreedBy = [role]; // offering a price counts as agreeing to it
  await addMessage(request, role, { senderId: actorId, kind: 'offer', amount, body: `Offered ${naira(amount)}` });
  await request.save();
  if (role === 'partner') await notifyCustomer(request, `${request.plateNumber}'s owner offered ${naira(amount)} for your delivery. Open the chat to agree.`);
  return presentThread(request, role);
};

const agree = async (request, role, actorId) => {
  if (request.status !== 'open') throw new ApiError(httpStatus.BAD_REQUEST, 'This request is no longer open.');
  if (!request.offer || request.offer.amount == null) throw new ApiError(httpStatus.BAD_REQUEST, 'Offer a price first.');
  if (!request.agreedBy.includes(role)) {
    // check before recording, so a failed job start leaves the offer as it was
    if (request.agreedBy.length) await assertStillBookable(request.assetId);
    request.agreedBy = [...request.agreedBy, role];
    await addMessage(request, role, { senderId: actorId, kind: 'agree', amount: request.offer.amount, body: `Agreed to ${naira(request.offer.amount)}` });
  }
  if (request.agreedBy.includes('customer') && request.agreedBy.includes('partner')) await createJob(request);
  await request.save();
  return presentThread(request, role);
};

// ------------------------------------------------------------------ customer-only

const customerCancel = async (request) => {
  if (request.status === 'open') {
    request.status = 'cancelled';
    request.closedReason = 'Cancelled by the customer';
    await addMessage(request, 'system', { kind: 'event', body: 'The customer cancelled this request.' });
    await request.save();
    return presentThread(request, 'customer');
  }
  if (request.status === 'job') {
    const job = await DeliveryJob.findById(request.jobId);
    if (!job || !['agreed', 'accepted'].includes(job.status)) throw new ApiError(httpStatus.BAD_REQUEST, 'The rider has already picked this up, so it can’t be cancelled here. Message the partner instead.');
    // eslint-disable-next-line no-use-before-define
    await changeJobStatus(job, { type: 'customer' }, 'cancelled', 'Cancelled by the customer'); // refunds a paid job
    return presentThread(await DeliveryRequest.findById(request.id), 'customer');
  }
  throw new ApiError(httpStatus.BAD_REQUEST, 'This request is already closed.');
};

const rateJob = async (request, score, comment) => {
  const job = request.jobId && (await DeliveryJob.findById(request.jobId));
  if (!job || job.status !== 'delivered') throw new ApiError(httpStatus.BAD_REQUEST, 'You can rate the delivery once it’s delivered.');
  if (job.rating && job.rating.score) throw new ApiError(httpStatus.BAD_REQUEST, 'You’ve already rated this delivery. Thank you!');
  job.rating = { score, comment: comment || undefined, at: new Date() };
  await job.save();
  await common.audit({ actorType: 'system', action: 'delivery.rated', targetType: 'job', targetId: job.id, partnerId: job.partnerId, meta: { score, plateNumber: request.plateNumber } });
  return presentThread(request, 'customer');
};

// ------------------------------------------------------------------ paying through CarryGo (Phase 4)

const jobOf = async (request) => (request.jobId ? DeliveryJob.findById(request.jobId) : null);

/** Starts a Paystack checkout for the agreed price. */
const customerPay = async (request) => earnings.startPayment(request, await jobOf(request));

/** After checkout: confirm with Paystack, then return the chat. */
const customerPaymentCheck = async (request, reference) => {
  await earnings.checkPayment(request, reference);
  return presentThread(await DeliveryRequest.findById(request.id), 'customer');
};

/** CarryGo refunds the customer (full or part). */
const adminRefund = async (adminUser, requestId, body) => {
  await earnings.adminRefund(adminUser, requestId, body);
  return presentThread(await DeliveryRequest.findById(requestId), 'carrygo');
};

// ------------------------------------------------------------------ jobs

const STATUS_TEXT = {
  accepted: 'Job accepted',
  picked_up: 'Package picked up',
  delivered: 'Delivered',
  cancelled: 'Job cancelled',
};
const NEXT = { agreed: ['cancelled'], accepted: ['picked_up', 'cancelled'], picked_up: ['delivered', 'cancelled'] };

/**
 * Moves a job along. actor.type: partner | rider | carrygo | customer.
 * Riders keep a job they're on even if deactivated mid-job.
 */
const changeJobStatus = async (job, actor, status, note) => {
  const allowed = NEXT[job.status] || [];
  if (!allowed.includes(status)) throw new ApiError(httpStatus.BAD_REQUEST, `This job is ${job.status.replace('_', ' ')}, so it can't be marked ${status.replace('_', ' ')}.`);
  if (actor.type === 'rider' && status === 'cancelled') throw new ApiError(httpStatus.FORBIDDEN, 'Ask the partner to cancel this job.');
  if (status === 'cancelled' && ['partner', 'carrygo'].includes(actor.type) && !note) throw new ApiError(httpStatus.BAD_REQUEST, 'Give a reason for cancelling.');
  const previousStatus = job.status;
  job.status = status;
  if (status === 'cancelled') job.cancelReason = note;
  job.history.push({ status, at: new Date(), by: actor.type, note });
  await job.save();

  const request = await DeliveryRequest.findById(job.requestId);
  const who = { partner: 'the partner', rider: 'the rider', carrygo: 'CarryGo', customer: 'the customer' }[actor.type];
  await addMessage(request, 'system', { kind: 'event', body: `${STATUS_TEXT[status]}${status === 'cancelled' ? ` by ${who}${note ? `: ${note}` : ''}` : ''}.` });
  await request.save();
  await common.audit({ actorId: actor.id, actorType: { carrygo: 'admin', partner: 'partner' }[actor.type] || 'system', action: `delivery.job_${status}`, targetType: 'job', targetId: job.id, partnerId: job.partnerId, meta: { plateNumber: request.plateNumber, by: actor.type, note } });

  if (status === 'picked_up') await notifyCustomer(request, 'Your package has been picked up.');
  if (status === 'delivered') await notifyCustomer(request, 'Your package has been delivered. Rate your delivery:');
  if (status === 'cancelled' && actor.type !== 'customer') await notifyCustomer(request, `Your delivery was cancelled${note ? `: ${note}` : ''}.`);
  if (status === 'cancelled' && actor.type !== 'partner') await notifyPartner(job.partnerId, 'Delivery cancelled', `The delivery for ${request.plateNumber} was cancelled by ${who}.`, request.id);
  // Phase 4: book the partner's earnings, or refund a paid job cancelled before pickup
  if (status === 'delivered') await earnings.settleJob(job);
  if (status === 'cancelled') await earnings.onJobCancelled(job, previousStatus);
  return job;
};

const findPartnerJob = async (partnerId, jobId) => {
  const job = await DeliveryJob.findOne({ _id: jobId, partnerId: String(partnerId) });
  if (!job) throw new ApiError(httpStatus.NOT_FOUND, 'Job not found');
  return job;
};

/**
 * The partner confirms the job and assigns a rider (by default the rider on
 * the scanned bike). Also used to reassign before pickup.
 */
const confirmJob = async (partnerId, jobId, riderId) => {
  const job = await findPartnerJob(partnerId, jobId);
  if (!['agreed', 'accepted'].includes(job.status)) throw new ApiError(httpStatus.BAD_REQUEST, 'The rider can only be changed before pickup.');
  const asset = await PartnerAsset.findById(job.assetId);
  const chosen = riderId || (asset && asset.assignedRiderId);
  if (!chosen) throw new ApiError(httpStatus.BAD_REQUEST, 'Choose a rider for this job.');
  const [rider, user] = await Promise.all([Rider.findOne({ userId: String(chosen), partnerId: String(partnerId) }), User.findById(chosen)]);
  if (!rider || !user) throw new ApiError(httpStatus.NOT_FOUND, 'Rider not found in your fleet');
  if (user.status !== 'approved' || rider.partnerStatus === 'inactive') throw new ApiError(httpStatus.BAD_REQUEST, 'Choose an approved, active rider.');

  const first = job.status === 'agreed';
  const token = newToken();
  job.riderId = String(chosen);
  job.riderTokenHash = sha256(token);
  if (first) {
    job.status = 'accepted';
    job.history.push({ status: 'accepted', at: new Date(), by: 'partner' });
  }
  await job.save();

  const request = await DeliveryRequest.findById(job.requestId);
  await addMessage(request, 'system', { kind: 'event', body: first ? `Job accepted. ${user.firstName || 'Your rider'} is assigned and will head to the pickup.` : `Rider changed to ${user.firstName || 'another rider'}.` });
  await request.save();
  await common.audit({ actorId: String(partnerId), actorType: 'partner', action: first ? 'delivery.job_accepted' : 'delivery.rider_changed', targetType: 'job', targetId: job.id, partnerId: String(partnerId), meta: { riderId: job.riderId, plateNumber: request.plateNumber } });
  await Promise.all([
    common.notifySms(user.phone, `CarryGo job: ${request.pickup} to ${request.dropoff}, ${naira(job.agreedPrice)}. Details and status: ${riderLink(job.id, token)}`),
    first ? notifyCustomer(request, `Your delivery is confirmed. ${user.firstName || 'Your rider'} will pick it up.`) : null,
  ]);
  return presentThread(request, 'partner');
};

const partnerJobStatus = async (partnerId, jobId, status, note) => {
  const job = await findPartnerJob(partnerId, jobId);
  await changeJobStatus(job, { type: 'partner', id: String(partnerId) }, status, note);
  return presentThread(await DeliveryRequest.findById(job.requestId), 'partner');
};

const declineRequest = async (partnerId, requestId, reason) => {
  const request = await loadForPartner(partnerId, requestId);
  if (request.status !== 'open') throw new ApiError(httpStatus.BAD_REQUEST, 'Only open requests can be declined.');
  request.status = 'declined';
  request.closedReason = reason;
  await addMessage(request, 'system', { kind: 'event', body: `The partner declined this request${reason ? `: ${reason}` : ''}.` });
  await request.save();
  await notifyCustomer(request, `Your delivery request for ${request.plateNumber} was declined${reason ? `: ${reason}` : ''}.`);
  return presentThread(request, 'partner');
};

// ------------------------------------------------------------------ rider link

const loadJobForRider = async (jobId, token) => {
  const job = /^[0-9a-fA-F]{24}$/.test(String(jobId)) ? await DeliveryJob.findById(jobId).select('+riderTokenHash') : null;
  if (!job || !sameHash(token, job.riderTokenHash)) throw new ApiError(httpStatus.NOT_FOUND, 'This job link is invalid or you are no longer the rider on it.');
  return job;
};

const presentRiderJob = async (job) => {
  const [request, dso] = await Promise.all([DeliveryRequest.findById(job.requestId), DSO.findOne({ userId: job.partnerId })]);
  return {
    id: job.id,
    status: job.status,
    pickup: job.pickup,
    dropoff: job.dropoff,
    description: job.description,
    agreedPrice: job.agreedPrice,
    customerName: job.customerName,
    customerPhone: job.customerPhone, // needed to meet the customer at pickup and drop-off
    plateNumber: request && request.plateNumber,
    partner: { businessName: businessNameOf(dso), phone: dso && (dso.callPhone || dso.whatsappPhone) },
    history: job.history,
    // paid: don't collect cash; refunded/other: collect the agreed price in cash
    paymentStatus: job.paymentStatus,
  };
};

const riderView = async (jobId, token) => presentRiderJob(await loadJobForRider(jobId, token));

const riderStatus = async (jobId, token, status) => {
  const job = await loadJobForRider(jobId, token);
  await changeJobStatus(job, { type: 'rider', id: job.riderId }, status);
  return presentRiderJob(job);
};

// ------------------------------------------------------------------ lists

const summarise = async (requests, unreadFor) => {
  const jobs = await DeliveryJob.find({ _id: { $in: requests.map((r) => r.jobId).filter(Boolean) } });
  const jobMap = new Map(jobs.map((j) => [j.id, j]));
  // Last message of every chat on the page in one query (was one query per chat).
  const lastRows = requests.length ? await DeliveryMessage.aggregate([
    { $match: { requestId: { $in: requests.map((r) => r.id) } } },
    { $sort: { requestId: 1, createdAt: -1 } },
    { $group: { _id: '$requestId', body: { $first: '$body' }, senderType: { $first: '$senderType' }, createdAt: { $first: '$createdAt' } } },
  ]) : [];
  const lastMap = new Map(lastRows.map((m) => [m._id, m]));
  const lastBodies = requests.map((r) => lastMap.get(r.id) || null);
  return requests.map((r, i) => {
    const job = r.jobId && jobMap.get(r.jobId);
    const last = lastBodies[i];
    return {
      id: r.id,
      status: r.status,
      plateNumber: r.plateNumber,
      pickup: r.pickup,
      dropoff: r.dropoff,
      customerName: r.customerName,
      customerPhone: r.customerPhone,
      offer: r.offer && r.offer.amount != null ? r.offer.amount : null,
      job: job ? { id: job.id, status: job.status, agreedPrice: job.agreedPrice, paymentStatus: job.paymentStatus, rating: job.rating && job.rating.score ? job.rating.score : null } : null,
      lastMessage: last ? { body: last.body, senderType: last.senderType, createdAt: last.createdAt } : null,
      lastMessageAt: r.lastMessageAt,
      unread: unreadFor === 'partner' ? r.lastMessageBy !== 'partner' && (!r.partnerReadAt || r.lastMessageAt > r.partnerReadAt) : false,
      partnerId: r.partnerId,
      createdAt: r.createdAt,
    };
  });
};

const VIEW_FILTERS = {
  active: { status: { $in: ['open', 'job'] } },
  open: { status: 'open' },
  jobs: { status: 'job' },
  closed: { status: { $in: ['declined', 'cancelled'] } },
};

const listForPartner = async (partnerId, { view = 'active', page = 1, limit = 30 } = {}) => {
  const filter = { partnerId: String(partnerId), ...(VIEW_FILTERS[view] || {}) };
  const result = await DeliveryRequest.paginate(filter, { sortBy: 'lastMessageAt:desc', page, limit });
  result.results = await summarise(result.results, 'partner');
  return result;
};

const listForAdmin = async ({ view = 'all', search, partnerId, page = 1, limit = 30 } = {}) => {
  const filter = { ...(VIEW_FILTERS[view] || {}) };
  if (partnerId) filter.partnerId = partnerId;
  if (search) {
    const q = String(search).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const digits = String(search).replace(/\D/g, '');
    const or = [];
    if (q.length >= 3) or.push({ plateNumber: new RegExp(q.split('').join('[^A-Z0-9]*')) }, { shortCode: q });
    if (digits.length >= 4) or.push({ customerPhone: new RegExp(localPhone(digits).slice(-10)) });
    if (or.length) filter.$or = or;
  }
  const result = await DeliveryRequest.paginate(filter, { sortBy: 'lastMessageAt:desc', page, limit });
  const rows = await summarise(result.results, 'carrygo');
  const dsos = await DSO.find({ userId: { $in: [...new Set(rows.map((r) => r.partnerId))] } });
  const dsoMap = new Map(dsos.map((d) => [d.userId, d]));
  result.results = rows.map((r) => ({ ...r, partner: { id: r.partnerId, businessName: businessNameOf(dsoMap.get(r.partnerId)) } }));
  return result;
};

const adminCancelJob = async (adminUser, requestId, reason) => {
  const request = await loadAny(requestId);
  if (request.status === 'open') {
    request.status = 'cancelled';
    request.closedReason = reason;
    await addMessage(request, 'system', { kind: 'event', body: `CarryGo closed this request: ${reason}.` });
    await request.save();
    await notifyCustomer(request, `CarryGo closed your delivery request: ${reason}.`);
    await common.audit({ actorId: adminUser.id, actorType: 'admin', action: 'delivery.request_closed', targetType: 'delivery', targetId: request.id, partnerId: request.partnerId, meta: { reason } });
  } else if (request.status === 'job') {
    await changeJobStatus(await DeliveryJob.findById(request.jobId), { type: 'carrygo', id: adminUser.id }, 'cancelled', reason);
  } else throw new ApiError(httpStatus.BAD_REQUEST, 'This request is already closed.');
  return presentThread(await DeliveryRequest.findById(request.id), 'carrygo');
};

// ------------------------------------------------------------------ partner stats (dashboard, renewal leverage)

const partnerStats = async (partnerId) => {
  const pid = String(partnerId);
  const [requests, jobs, unreadDocs] = await Promise.all([
    DeliveryRequest.countDocuments({ partnerId: pid }),
    DeliveryJob.find({ partnerId: pid }).select('status rating agreedPrice'),
    DeliveryRequest.find({ partnerId: pid, status: { $in: ['open', 'job'] } }).select('lastMessageAt lastMessageBy partnerReadAt'),
  ]);
  const rated = jobs.filter((j) => j.rating && j.rating.score);
  const delivered = jobs.filter((j) => j.status === 'delivered');
  return {
    requests,
    jobs: jobs.filter((j) => j.status !== 'cancelled').length,
    delivered: delivered.length,
    earned: delivered.reduce((n, j) => n + (j.agreedPrice || 0), 0),
    awaitingConfirmation: jobs.filter((j) => j.status === 'agreed').length,
    ratingAvg: rated.length ? Math.round((rated.reduce((n, j) => n + j.rating.score, 0) / rated.length) * 10) / 10 : null,
    ratingCount: rated.length,
    unread: unreadDocs.filter((r) => r.lastMessageBy !== 'partner' && (!r.partnerReadAt || r.lastMessageAt > r.partnerReadAt)).length,
    balance: await earnings.balanceOf(pid), // owed to the partner (negative: owes CarryGo)
  };
};

module.exports = {
  localPhone,
  sendRequestCode,
  createRequest,
  loadForCustomer,
  loadForPartner,
  loadAny,
  viewThread,
  postMessage,
  makeOffer,
  agree,
  customerCancel,
  rateJob,
  confirmJob,
  partnerJobStatus,
  declineRequest,
  riderView,
  riderStatus,
  listForPartner,
  listForAdmin,
  adminCancelJob,
  partnerStats,
  changeJobStatus,
  customerPay,
  customerPaymentCheck,
  adminRefund,
};
