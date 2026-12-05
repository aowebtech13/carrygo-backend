/* eslint-disable prettier/prettier */
const httpStatus = require('http-status');
const ApiError = require('../utils/ApiError');
const { DSO, SubAdmin } = require('../models');

/**
 * Use after auth(): the signed-in user must be a partner (DSO).
 * @param {object} options
 * @param {boolean} [options.paid=true]   dashboard routes need a confirmed payment
 * @param {boolean} [options.write=false] mutating routes are blocked while locked
 */
const requirePartner = ({ paid = true, write = false } = {}) => async (req, res, next) => {
  try {
    if (!req.user || req.user.userType !== 'dso') throw new ApiError(httpStatus.FORBIDDEN, 'Partner account required');
    const dso = await DSO.findOne({ userId: req.user.id });
    if (!dso || !dso.registrationStatus) throw new ApiError(httpStatus.FORBIDDEN, 'Register as a partner first');
    if (dso.partnerStatus === 'removed') throw new ApiError(httpStatus.FORBIDDEN, 'This partnership has been removed');
    if (paid && dso.registrationStatus === 'details_entered') {
      throw new ApiError(httpStatus.PAYMENT_REQUIRED, 'Complete your payment to unlock the dashboard');
    }
    if (write && dso.partnerStatus === 'locked') {
      throw new ApiError(httpStatus.FORBIDDEN, 'Your partnership is locked, so your dashboard is read-only. Renew or contact CarryGo.');
    }
    req.partner = { id: req.user.id, user: req.user, dso };
    next();
  } catch (error) {
    next(error);
  }
};

/**
 * Use after auth(): the signed-in user must be a CarryGo admin. Sub-admins need
 * one of the listed privileges (matched case-insensitively).
 */
const requireAdmin = (...privileges) => async (req, res, next) => {
  try {
    const { user } = req;
    if (!user) throw new ApiError(httpStatus.UNAUTHORIZED, 'Please authenticate');
    if (user.userType === 'admin') return next();
    if (user.userType === 'sub-admin') {
      const sub = await SubAdmin.findOne({ userId: user.id });
      const mine = ((sub && sub.privileges) || []).map((p) => String(p).toLowerCase());
      if (!privileges.length || privileges.some((p) => mine.includes(String(p).toLowerCase()))) return next();
      throw new ApiError(httpStatus.FORBIDDEN, "You don't have access to this feature");
    }
    throw new ApiError(httpStatus.FORBIDDEN, 'Admin access required');
  } catch (error) {
    return next(error);
  }
};

module.exports = { requirePartner, requireAdmin };
