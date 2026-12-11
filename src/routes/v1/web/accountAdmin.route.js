/* eslint-disable prettier/prettier */
const express = require('express');
const Joi = require('joi');
const httpStatus = require('http-status');
const validate = require('../../../middlewares/validate');
const { auth, checkKey } = require('../../../middlewares/auth');
const { requireAdmin } = require('../../../middlewares/partnerAuth');
const { objectId } = require('../../../validations/custom.validation');
const catchAsync = require('../../../utils/catchAsync');
const accounts = require('../../../services/accountAdmin.service');

/*
 * Admin tool for finding and deleting customer, rider and DSO accounts,
 * mounted at /v1/web/admin-accounts. Sub-admins need the Users, Riders or
 * DSOs privilege; the service checks the one that matches the account.
 */
const router = express.Router();
const admin = [checkKey, auth(), requireAdmin('users', 'riders', 'dsos')];

const lookupSchema = {
  body: Joi.object().keys({
    identifiers: Joi.array().items(Joi.string().trim().max(200).allow('')).min(1).max(50).required(),
  }),
};
const deleteSchema = {
  params: Joi.object().keys({ userId: Joi.string().custom(objectId).required() }),
  body: Joi.object().keys({ reason: Joi.string().trim().max(500).allow('') }),
};

const respond = (res, message, data) => res.status(httpStatus.OK).json({ status: true, code: httpStatus.OK, message, data });

router.post('/lookup', ...admin, validate(lookupSchema), catchAsync(async (req, res) => {
  respond(res, 'Accounts retrieved', { results: await accounts.lookup(req.body.identifiers) });
}));

router.post('/:userId/delete', ...admin, validate(deleteSchema), catchAsync(async (req, res) => {
  respond(res, 'Account deleted', { account: await accounts.deleteAccount(req.params.userId, req.user, req.body.reason) });
}));

module.exports = router;
