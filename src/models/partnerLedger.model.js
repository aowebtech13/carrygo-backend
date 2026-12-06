/* eslint-disable prettier/prettier */
const mongoose = require('mongoose');
const { paginate } = require('./plugins');
const toJSON = require('./plugins/partnerToJSON.plugin'); // keeps timestamps

/*
 * Phase 4: paying for scan-to-book deliveries through CarryGo (PRD S9).
 *  DeliveryPayment — a customer's Paystack payment for one job (and its refund)
 *  PartnerLedger   — every naira CarryGo owes a partner, or the partner owes CarryGo.
 *                    The balance is the sum of `amount` (positive = owed to the partner).
 *  PartnerPayout   — money CarryGo sent to a partner's bank account
 */

const paymentSchema = mongoose.Schema(
  {
    jobId: { type: String, required: true, index: true },
    requestId: { type: String, required: true, index: true },
    partnerId: { type: String, required: true, index: true },
    amount: { type: Number, required: true, min: 0 }, // naira; must equal the job's agreed price
    email: { type: String, trim: true }, // Paystack needs one; generated from the customer's phone
    reference: { type: String, required: true, unique: true },
    authorizationUrl: { type: String },
    // pending -> success; or abandoned (checkout never completed)
    status: { type: String, enum: ['pending', 'success', 'abandoned'], default: 'pending', index: true },
    method: { type: String }, // card | bank_transfer (from Paystack)
    paidAt: { type: Date },
    fulfilledAt: { type: Date, default: null }, // claimed once, so webhook + polling can't both apply it
    refund: {
      status: { type: String, enum: ['pending', 'processed', 'failed'] },
      amount: { type: Number },
      reason: { type: String, trim: true },
      by: { type: String }, // system | admin id
      at: { type: Date },
      error: { type: String },
    },
  },
  { timestamps: true }
);
paymentSchema.plugin(toJSON);
paymentSchema.plugin(paginate);

const LEDGER_TYPES = [
  'job_earning', // + agreed price less commission, when a paid job is delivered
  'cash_fee', // - flat fee CarryGo charges on a delivered cash job
  'cash_fee_reversal', // + a cash fee undone because the job was paid online after all
  'refund_reversal', // - an earning taken back because CarryGo refunded the customer
  'payout', // - money sent to the partner
];
const ledgerSchema = mongoose.Schema(
  {
    partnerId: { type: String, required: true, index: true },
    type: { type: String, enum: LEDGER_TYPES, required: true },
    amount: { type: Number, required: true }, // signed naira
    // one entry per (type, job) — makes settling a job safe to repeat
    key: { type: String, unique: true, sparse: true },
    jobId: { type: String, index: true },
    paymentId: { type: String },
    payoutId: { type: String },
    plateNumber: { type: String },
    note: { type: String, trim: true },
    createdBy: { type: String }, // system | admin id
  },
  { timestamps: true }
);
ledgerSchema.plugin(toJSON);
ledgerSchema.plugin(paginate);
ledgerSchema.statics.LEDGER_TYPES = LEDGER_TYPES;

const payoutSchema = mongoose.Schema(
  {
    partnerId: { type: String, required: true, index: true },
    amount: { type: Number, required: true, min: 1 },
    reference: { type: String, trim: true, required: true }, // bank transfer reference
    note: { type: String, trim: true },
    bank: { bankName: String, accountNumber: String, accountName: String, _id: false },
    paidAt: { type: Date, default: Date.now },
    createdBy: { type: String, required: true },
  },
  { timestamps: true }
);
payoutSchema.plugin(toJSON);
payoutSchema.plugin(paginate);

module.exports = {
  DeliveryPayment: mongoose.model('DeliveryPayment', paymentSchema),
  PartnerLedger: mongoose.model('PartnerLedger', ledgerSchema),
  PartnerPayout: mongoose.model('PartnerPayout', payoutSchema),
};
