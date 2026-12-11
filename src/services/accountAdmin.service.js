/* eslint-disable prettier/prettier */
/**
 * Admin tool for finding and deleting user accounts (customers, riders, DSOs).
 *
 * Deleting is a soft delete: the record stays so orders, payments and ledgers
 * keep pointing at it, but the account is closed and its email and phone are
 * released so they can be used to sign up again:
 *   - status becomes 'deleted' and every session is signed out
 *   - email and phone are replaced with placeholders unique to the account,
 *     so no app can sign in with them; the originals are kept in deletedEmail
 *     and deletedPhone for the record
 *   - a DSO's partnership is marked removed
 * Admin and sub-admin accounts are not handled here: use Manage Admins.
 */
const httpStatus = require('http-status');
const { User, Token, DSO, SubAdmin } = require('../models');
const ApiError = require('../utils/ApiError');
const common = require('./partnerCommon.service');
const logger = require('../config/logger');

const STAFF = ['admin', 'sub-admin'];
const MAX_LOOKUP = 50;

// Which sub-admin privilege covers each kind of account.
const PRIVILEGE_FOR = { rider: 'riders', dso: 'dsos' };
const privilegeFor = (userType) => PRIVILEGE_FOR[userType] || 'users';

const clean = (v) => String(v == null ? '' : v).trim();

/** 08031234567, +2348031234567 and 2348031234567 are the same number. */
const phoneVariants = (v) => {
  const digits = clean(v).replace(/\D/g, '');
  const out = new Set([clean(v), digits, `+${digits}`]);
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

const summary = (user) => ({
  id: String(user._id),
  name: [user.firstName, user.lastName].filter(Boolean).join(' '),
  email: user.deletedAt ? user.deletedEmail || '' : user.email,
  phone: user.deletedAt ? user.deletedPhone || '' : user.phone,
  userType: user.userType || 'user',
  status: user.status,
  createdAt: user.createdAt,
  deletedAt: user.deletedAt,
});

/**
 * Find the accounts behind a list of emails and phone numbers.
 * @param {string[]} identifiers
 * @returns {Promise<Array<{ query: string, accounts: object[] }>>}
 */
const lookup = async (identifiers) => {
  const queries = [...new Set((identifiers || []).map(clean).filter(Boolean))];
  if (!queries.length) throw new ApiError(httpStatus.BAD_REQUEST, 'Enter at least one email or phone number');
  if (queries.length > MAX_LOOKUP) throw new ApiError(httpStatus.BAD_REQUEST, `Look up at most ${MAX_LOOKUP} at a time`);

  return Promise.all(queries.map(async (query) => {
    let filter;
    if (query.includes('@')) {
      const email = query.toLowerCase();
      filter = { $or: [{ email }, { deletedEmail: email }] };
    } else {
      const phones = phoneVariants(query);
      filter = { $or: [{ phone: { $in: phones } }, { deletedPhone: { $in: phones } }] };
    }
    const users = await User.find(filter).sort({ createdAt: 1 }).limit(20);
    return { query, accounts: users.map(summary) };
  }));
};

/** Admins can delete anything here; sub-admins need the privilege for that kind of account. */
const assertCanDelete = async (actor, target) => {
  if (actor.userType === 'admin') return;
  if (actor.userType !== 'sub-admin') throw new ApiError(httpStatus.FORBIDDEN, 'Admin access required');
  const sub = await SubAdmin.findOne({ userId: actor.id });
  const mine = ((sub && sub.privileges) || []).map((p) => String(p).toLowerCase());
  const needed = privilegeFor(target.userType);
  if (!mine.includes(needed)) throw new ApiError(httpStatus.FORBIDDEN, "You don't have access to delete this kind of account");
};

/**
 * Close an account and free its email and phone number.
 * @param {string} userId
 * @param {object} actor the signed-in admin
 * @param {string} [reason]
 */
const deleteAccount = async (userId, actor, reason) => {
  const user = await User.findById(userId);
  if (!user) throw new ApiError(httpStatus.NOT_FOUND, 'Account not found');
  if (user.id === actor.id) throw new ApiError(httpStatus.BAD_REQUEST, "You can't delete your own account");
  if (STAFF.includes(user.userType)) throw new ApiError(httpStatus.BAD_REQUEST, 'Admin accounts are removed from Manage Admins');
  if (user.status === 'deleted' && user.deletedAt) throw new ApiError(httpStatus.BAD_REQUEST, 'This account is already deleted');
  await assertCanDelete(actor, user);

  const deleteReason = clean(reason).slice(0, 500);
  try {
    // Direct updates, not save(): older records often break today's schema rules
    // (short passwords, odd DSO fields) and save() would refuse the whole document.
    // Email and phone get placeholders unique to this account rather than being
    // cleared, so a unique index on either can never clash with another record.
    const set = {
      deletedEmail: user.email,
      deletedPhone: user.phone,
      deletedAt: new Date(),
      deletedBy: actor.id,
      status: 'deleted',
      online: false,
      email: `deleted.${user.id}@deleted.carrygo.invalid`,
      phone: `deleted-${user.id}`,
    };
    if (deleteReason) set.deleteReason = deleteReason;
    await User.collection.updateOne({ _id: user._id }, { $set: set });

    await Token.deleteMany({ user: user._id });

    if (user.userType === 'dso') {
      await DSO.collection.updateOne({ userId: user.id, registrationStatus: { $nin: [null, ''] } }, { $set: { partnerStatus: 'removed' } });
      await common.audit({
        actorId: actor.id, actorType: 'admin', action: 'account.deleted', targetType: 'partner', targetId: user.id, partnerId: user.id,
        meta: { reason: deleteReason },
      });
    }

    return summary(await User.collection.findOne({ _id: user._id }));
  } catch (error) {
    // Unexpected failures would otherwise reach the admin as a bare "Internal Server Error".
    logger.error(`[account-delete] ${user.id}: ${error.stack || error.message}`);
    throw new ApiError(httpStatus.INTERNAL_SERVER_ERROR, `Couldn't delete this account (${error.codeName || error.name || 'error'}: ${error.message})`);
  }
};

module.exports = { lookup, deleteAccount, phoneVariants };
