/* eslint-disable prettier/prettier */
/*
 * Daily partner-programme jobs (08:00 Lagos time):
 *  - expiry alerts per bike at 30, 7 and 1 day(s) before, and once on expiry
 *  - reminders every 7 days while bikes or documents are missing
 */
const cron = require('node-cron');
const logger = require('../config/logger');
const { User, DSO, PartnerAsset } = require('../models');
const common = require('./partnerCommon.service');

const THRESHOLDS = [30, 7, 1, 0]; // 0 = "has expired"
const REMINDER_DAYS = 7;
const DAY = 86400000;

/**
 * Finds which alert (if any) is due for a bike. Thresholds already passed
 * without an alert are collapsed into one message (e.g. approved with 20 days
 * left -> one "30-day" alert, not none).
 * @returns {{threshold:number, mark:number[]}|null}
 */
const dueAlert = (asset, now = new Date()) => {
  if (!asset.termExpiry) return null;
  const daysLeft = Math.ceil((asset.termExpiry - now) / DAY);
  const sent = asset.expiryAlertsSent || [];
  const due = THRESHOLDS.filter((t) => (t === 0 ? daysLeft <= 0 : daysLeft <= t) && !sent.includes(t));
  if (!due.length) return null;
  return { threshold: Math.min(...due), mark: due, daysLeft };
};

const runExpiryAlerts = async (now = new Date()) => {
  const horizon = new Date(now.getTime() + 31 * DAY);
  const assets = await PartnerAsset.find({
    approvedAt: { $ne: null },
    status: { $nin: ['removed', 'transferred'] },
    notRenewing: { $ne: true }, // leaving: no renewal reminders
    termExpiry: { $lte: horizon },
  });

  const byPartner = new Map();
  assets.forEach((asset) => {
    const alert = dueAlert(asset, now);
    if (!alert) return;
    if (!byPartner.has(asset.partnerId)) byPartner.set(asset.partnerId, []);
    byPartner.get(asset.partnerId).push({ asset, alert });
  });

  let sent = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const [partnerId, items] of byPartner) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const [user, dso] = await Promise.all([User.findById(partnerId), DSO.findOne({ userId: partnerId })]);
      const lines = items.map(({ asset, alert }) =>
        alert.daysLeft <= 0
          ? `${asset.plateNumber}: partnership expired on ${asset.termExpiry.toDateString()}. It gets no new jobs until renewed.`
          : `${asset.plateNumber}: expires in ${alert.daysLeft} day${alert.daysLeft === 1 ? '' : 's'} (${asset.termExpiry.toDateString()})`
      );
      const expired = items.some(({ alert }) => alert.daysLeft <= 0);
      const subject = expired ? 'A CarryGo bike partnership has expired' : 'Your CarryGo bike partnership is expiring soon';
      const renewUrl = `${common.FRONTEND_URL}/partner/renew`;
      // eslint-disable-next-line no-await-in-loop
      await Promise.all([
        common.notifyEmail(
          user && user.email,
          subject,
          `${lines.join('\n')}\n\nRenew from your dashboard: ${renewUrl}`,
          common.emailLayout(subject, `<ul>${lines.map((l) => `<li>${common.escapeHtml(l)}</li>`).join('')}</ul>${common.button(renewUrl, 'Renew now')}`)
        ),
        common.notifySms(common.partnerContactPhone(dso, user), `CarryGo: ${lines[0]}${lines.length > 1 ? ` (+${lines.length - 1} more)` : ''}. Renew: ${renewUrl}`),
      ]);
      // eslint-disable-next-line no-restricted-syntax
      for (const { asset, alert } of items) {
        // eslint-disable-next-line no-await-in-loop
        await PartnerAsset.updateOne({ _id: asset._id }, { $addToSet: { expiryAlertsSent: { $each: alert.mark } } });
        // eslint-disable-next-line no-await-in-loop
        await common.audit({ actorType: 'system', action: alert.daysLeft <= 0 ? 'asset.expired_notice' : 'asset.expiry_alert', targetType: 'asset', targetId: asset.id, partnerId, meta: { daysLeft: alert.daysLeft, threshold: alert.threshold } });
      }
      sent += 1;
    } catch (error) {
      logger.error(`[partner-cron] expiry alert for ${partnerId} failed: ${error.message}`);
    }
  }
  return sent;
};

const runDocumentReminders = async (now = new Date()) => {
  const cutoff = new Date(now.getTime() - REMINDER_DAYS * DAY);
  const dsos = await DSO.find({
    registrationStatus: { $in: ['paid', 'bikes_docs_pending'] },
    partnerStatus: { $ne: 'removed' },
    paidAt: { $lte: cutoff },
    $or: [{ lastReminderAt: null }, { lastReminderAt: { $lte: cutoff } }],
  });
  // required lazily to avoid a require cycle
  // eslint-disable-next-line global-require
  const adminService = require('./partnerAdmin.service');
  let sent = 0;
  // eslint-disable-next-line no-restricted-syntax
  for (const dso of dsos) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const result = await adminService.sendDocsReminder(dso.userId);
      if (result.sent) sent += 1;
    } catch (error) {
      logger.error(`[partner-cron] reminder for ${dso.userId} failed: ${error.message}`);
    }
  }
  return sent;
};

const runDaily = async () => {
  const alerts = await runExpiryAlerts();
  const reminders = await runDocumentReminders();
  logger.info(`[partner-cron] expiry alerts: ${alerts} partner(s); document reminders: ${reminders}`);
};

let task = null;
let paymentTask = null;
let reconciling = false;

/** Every 3 minutes: confirm pending Paystack payments (no webhook needed). */
const runPaymentReconcile = async () => {
  if (reconciling) return; // previous run still going
  reconciling = true;
  try {
    // required lazily to avoid a require cycle
    // eslint-disable-next-line global-require
    const result = await require('./partnerPayment.service').reconcilePending();
    if (result.confirmed || result.expired) logger.info(`[partner-cron] payments: ${result.confirmed} confirmed, ${result.expired} closed as abandoned`);
    // eslint-disable-next-line global-require
    const deliveries = await require('./partnerEarnings.service').reconcilePending();
    if (deliveries.confirmed || deliveries.expired) logger.info(`[partner-cron] delivery payments: ${deliveries.confirmed} confirmed, ${deliveries.expired} closed as abandoned`);
  } catch (error) {
    logger.error(`[partner-cron] payment reconcile failed: ${error.message}`);
  } finally {
    reconciling = false;
  }
};

const start = () => {
  if (task || paymentTask) return;
  task = cron.schedule('0 8 * * *', () => runDaily().catch((e) => logger.error(`[partner-cron] ${e.message}`)), { timezone: 'Africa/Lagos' });
  paymentTask = cron.schedule('*/3 * * * *', runPaymentReconcile);
};

module.exports = { start, runDaily, runExpiryAlerts, runDocumentReminders, runPaymentReconcile, dueAlert };
