/* eslint-disable prettier/prettier */
const mongoose = require('mongoose');
const { paginate } = require('./plugins');
const toJSON = require('./plugins/partnerToJSON.plugin'); // keeps timestamps

/*
 * Smaller partner-programme collections, kept together:
 *  AssetSlot        — assets paid for (type + quantity) and how many are used
 *  AssetPrice       — fees per asset type (admin-configurable)
 *  PartnerSetting   — single settings document (required vehicle documents)
 *  PartnerLicence   — the partner's CarryGo licence (PDF is generated on demand)
 *  ApprovalRequest  — the admin approvals queue
 *  PartnerInvite    — riders invited by a partner
 *  PartnerAuditLog  — who did what, when
 */

const assetSlotSchema = mongoose.Schema(
  {
    partnerId: { type: String, required: true, index: true },
    paymentId: { type: String, required: true, unique: true },
    assetType: { type: String, required: true },
    quantityPaid: { type: Number, required: true, min: 0 },
    quantityUsed: { type: Number, default: 0, min: 0 },
  },
  { timestamps: true }
);
assetSlotSchema.plugin(toJSON);

const assetPriceSchema = mongoose.Schema(
  {
    assetType: { type: String, required: true, unique: true },
    label: { type: String, required: true },
    registrationFee: { type: Number, default: null },
    brandingFee: { type: Number, default: null },
    renewalFee: { type: Number, default: null },
    rebrandingFee: { type: Number, default: null },
  },
  { timestamps: true }
);
assetPriceSchema.plugin(toJSON);
// An asset type is offered at checkout only once its prices are set.
assetPriceSchema.methods.isPriced = function isPriced() {
  return this.registrationFee != null && this.brandingFee != null;
};

const partnerSettingSchema = mongoose.Schema(
  {
    key: { type: String, default: 'default', unique: true },
    requiredDocuments: {
      type: [{ type: { type: String, required: true }, label: { type: String, required: true } }],
      default: [
        { type: 'proof_of_ownership', label: 'Proof of ownership (e.g. purchase receipt)' },
        { type: 'vehicle_licence', label: 'Vehicle licence / registration' },
        { type: 'roadworthiness', label: 'Roadworthiness certificate' },
      ],
    },
    commissionRate: { type: Number, default: 0 }, // Phase 3+
  },
  { timestamps: true }
);
partnerSettingSchema.plugin(toJSON);

const licenceSchema = mongoose.Schema(
  {
    partnerId: { type: String, required: true, unique: true },
    licenceNumber: { type: String, required: true, unique: true },
    verifyToken: { type: String, required: true, unique: true },
    version: { type: Number, default: 1 },
    validFrom: { type: Date },
    validTo: { type: Date },
    issuedAt: { type: Date, default: Date.now },
    status: { type: String, enum: ['active', 'expired', 'revoked'], default: 'active' },
  },
  { timestamps: true }
);
licenceSchema.plugin(toJSON);

const approvalSchema = mongoose.Schema(
  {
    // asset: new asset with its documents; documents: documents re-uploaded after approval;
    // asset_change: plate/chassis/engine edit on an approved asset; removal: remove an asset;
    // rider_removal: remove a rider from the partner
    type: { type: String, enum: ['asset', 'documents', 'asset_change', 'removal', 'rider_removal', 'transfer'], required: true },
    targetId: { type: String, required: true, index: true },
    partnerId: { type: String, required: true, index: true },
    requestedBy: { type: String },
    payload: { type: Object, default: {} },
    note: { type: String, trim: true }, // partner's reason
    status: { type: String, enum: ['pending', 'approved', 'declined', 'cancelled'], default: 'pending', index: true },
    reason: { type: String, trim: true }, // admin's reason
    decidedBy: { type: String },
    decidedAt: { type: Date },
  },
  { timestamps: true }
);
approvalSchema.plugin(toJSON);
approvalSchema.plugin(paginate);

const inviteSchema = mongoose.Schema(
  {
    partnerId: { type: String, required: true, index: true },
    name: { type: String, trim: true },
    phone: { type: String, trim: true },
    email: { type: String, trim: true, lowercase: true },
    status: { type: String, enum: ['sent', 'joined'], default: 'sent' },
  },
  { timestamps: true }
);
inviteSchema.plugin(toJSON);

const auditSchema = mongoose.Schema(
  {
    actorId: { type: String },
    actorType: { type: String, enum: ['partner', 'admin', 'system', 'paystack'], required: true },
    action: { type: String, required: true },
    targetType: { type: String },
    targetId: { type: String },
    partnerId: { type: String, index: true },
    meta: { type: Object, default: {} },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
auditSchema.plugin(toJSON);
auditSchema.plugin(paginate);

module.exports = {
  AssetSlot: mongoose.model('AssetSlot', assetSlotSchema),
  AssetPrice: mongoose.model('AssetPrice', assetPriceSchema),
  PartnerSetting: mongoose.model('PartnerSetting', partnerSettingSchema),
  PartnerLicence: mongoose.model('PartnerLicence', licenceSchema),
  ApprovalRequest: mongoose.model('ApprovalRequest', approvalSchema),
  PartnerInvite: mongoose.model('PartnerInvite', inviteSchema),
  PartnerAuditLog: mongoose.model('PartnerAuditLog', auditSchema),
};
