/* eslint-disable prettier/prettier */
const mongoose = require('mongoose');
const { paginate } = require('./plugins');
const toJSON = require('./plugins/partnerToJSON.plugin'); // keeps timestamps

/**
 * Partner programme payments. Only the Paystack webhook (or a server-side
 * Paystack verification) can move a payment to `success`.
 */
const schema = mongoose.Schema(
  {
    partnerId: { type: String, required: true, index: true },
    purpose: { type: String, enum: ['registration', 'asset_addition', 'renewal'], required: true },
    provider: { type: String, default: 'paystack' },
    method: { type: String }, // card | bank_transfer (from Paystack's channel)
    assetType: { type: String, enum: ['motorcycle', 'truck_van', 'sedan_suv'] },
    quantity: { type: Number, default: 1 },
    assetIds: { type: [String], default: [] }, // renewal only
    rebranding: { type: Boolean, default: false }, // renewal only
    registrationFee: { type: Number, default: 0 },
    brandingFee: { type: Number, default: 0 },
    renewalFee: { type: Number, default: 0 },
    rebrandingFee: { type: Number, default: 0 },
    amount: { type: Number, required: true }, // naira
    currency: { type: String, default: 'NGN' },
    reference: { type: String, required: true, unique: true },
    authorizationUrl: { type: String },
    status: { type: String, enum: ['pending', 'success', 'failed', 'abandoned'], default: 'pending', index: true },
    paidAt: { type: Date },
    fulfilledAt: { type: Date }, // slots created / terms extended (idempotency guard)
  },
  { timestamps: true }
);

schema.plugin(toJSON);
schema.plugin(paginate);

/**
 * @typedef PartnerPayment
 */
const PartnerPayment = mongoose.model('PartnerPayment', schema);
module.exports = PartnerPayment;
