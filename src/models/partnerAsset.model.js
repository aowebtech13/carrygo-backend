/* eslint-disable prettier/prettier */
const mongoose = require('mongoose');
const { paginate } = require('./plugins');
const toJSON = require('./plugins/partnerToJSON.plugin'); // keeps timestamps

/**
 * A vehicle registered to a partner (DSO). Each asset has its own 12-month term,
 * which starts on the day CarryGo approves it.
 */
const ASSET_TYPES = ['motorcycle', 'truck_van', 'sedan_suv'];
const ASSET_STATUSES = [
  'pending_approval', // submitted, waiting for documents and/or CarryGo review
  'active',
  'inactive', // paused by the partner
  'removal_requested',
  'removed',
  'transfer_pending',
  'transferred',
];

const documentSchema = mongoose.Schema(
  {
    type: { type: String, required: true, trim: true }, // e.g. proof_of_ownership
    url: { type: String, required: true },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
    reason: { type: String, trim: true },
    uploadedAt: { type: Date, default: Date.now },
  },
  { _id: true }
);

const schema = mongoose.Schema(
  {
    partnerId: { type: String, required: true, index: true }, // partner's user id
    assetType: { type: String, enum: ASSET_TYPES, required: true },
    slotId: { type: String }, // the paid slot this asset used
    plateNumber: { type: String, trim: true, uppercase: true, index: true },
    // migrated bikes (imported from the old DSO list) may not have these yet
    chassisNumber: { type: String, trim: true, uppercase: true, required() { return !this.migrated; } },
    engineNumber: { type: String, trim: true, uppercase: true, required() { return !this.migrated; } },
    brand: { type: String, trim: true },
    colour: { type: String, trim: true },
    photos: { type: [String], default: [] },
    documents: { type: [documentSchema], default: [] },
    // missing -> submitted (all required uploaded, awaiting review) -> approved | rejected
    docsStatus: { type: String, enum: ['missing', 'submitted', 'approved', 'rejected'], default: 'missing' },
    status: { type: String, enum: ASSET_STATUSES, default: 'pending_approval', index: true },
    declineReason: { type: String, trim: true },
    locked: { type: Boolean, default: false }, // admin lock: no jobs, public page shows not active
    approvedAt: { type: Date },
    termStart: { type: Date },
    termExpiry: { type: Date, index: true },
    expiryAlertsSent: { type: [Number], default: [] }, // days-before values already alerted this term
    rebrandingRequested: { type: Boolean, default: false },
    debrandedAt: { type: Date },
    shortCode: { type: String, trim: true, uppercase: true, sparse: true, unique: true }, // printed under the QR sticker
    // codes CarryGo cancelled (lost/damaged sticker, misuse); scanning one says so
    retiredCodes: {
      type: [{ code: { type: String, uppercase: true }, retiredAt: Date, retiredBy: String, reason: String, _id: false }],
      default: [],
    },
    notRenewing: { type: Boolean, default: false }, // partner said they're leaving (no renewal alerts)
    debrandingScheduled: { type: Boolean, default: false }, // CarryGo accepted: de-brand and remove
    migrated: { type: Boolean, default: false }, // imported in the Phase 2 migration
    migrationBatchId: { type: String, index: true },
    assignedRiderId: { type: String, default: null },
    lastActivityAt: { type: Date, default: Date.now },
  },
  {
    timestamps: true,
  }
);

schema.index({ 'retiredCodes.code': 1 });
schema.plugin(toJSON);
schema.plugin(paginate);

/**
 * Term state derived from dates, so it is never stale.
 * @returns {'none'|'active'|'expiring_soon'|'expired'}
 */
schema.methods.termState = function termState(now = new Date()) {
  if (!this.termExpiry) return 'none';
  const ms = new Date(this.termExpiry).getTime() - now.getTime();
  if (ms <= 0) return 'expired';
  if (ms <= 30 * 24 * 60 * 60 * 1000) return 'expiring_soon';
  return 'active';
};

schema.statics.ASSET_TYPES = ASSET_TYPES;
schema.statics.ASSET_STATUSES = ASSET_STATUSES;

/**
 * @typedef PartnerAsset
 */
const PartnerAsset = mongoose.model('PartnerAsset', schema);
module.exports = PartnerAsset;
