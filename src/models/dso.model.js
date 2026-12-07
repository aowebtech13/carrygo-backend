const mongoose = require('mongoose');
const { toJSON, paginate } = require('./plugins');

const schema = mongoose.Schema(
    {
      userId: {
        type: String,
        required: true,
        lowercase: true,
        trim: true,
        index: true, // every profile lookup is by userId
      },
      companyName: {
        type: String,
        trim: true,
      },
      companyDescription: {
        type: String,
        trim: true,
      },   
      cac: {
          type: String,
          // required: true,
          trim: true,
      },
      carrierMode: {
        type: String,
        trim: true,
      },
      hackneyPermit: {
            type: String,
            default: '',
            trim: true,
      },
      idCard: {
        type: String,
        default: '',
        trim: true,
      },
      selectedIdCard: {
        type: String,
        default: '',
        trim: true,
      },
      roadWorthiness: {
            type: String,
            // required: true,
            trim: true,
      },
      license: {
          type: String,
          default: '',
          trim: true,
      },
      vehicleModel: {
          type: String,
          // required: true,
          trim: true,
      },
      vehicleReceipt: {
        type: String,
        trim: true,
      },
      licensePlateNumber: {
          type: String,
          // required: true,
          trim: true,
      },
      engineNumber: {
          type: String,
          // required: true,
          trim: true,
      },
      chasisNumber: {
          type: String,
          // required: true,
          trim: true,
      },
      autoVin: {
          type: String,
          trim: true,
      },
      officeLocation: {
          type: String, 
          trim: true,
      },
      dateRegistered: {
          type: Date, 
          default: Date.now()
      },
      // ---- Partner programme (PRD: Partner Dashboard) ----
      businessName: { type: String, trim: true },
      businessAddress: { type: String, trim: true },
      areaOfOperation: { type: String, enum: ['island', 'mainland', null], default: null },
      whatsappPhone: { type: String, trim: true },
      callPhone: { type: String, trim: true },
      cacNumber: { type: String, trim: true },
      cacDoc: { type: String, trim: true },
      photo: { type: String, trim: true },
      // details_entered -> paid -> bikes_docs_pending -> under_review -> complete
      registrationStatus: {
        type: String,
        enum: ['details_entered', 'paid', 'bikes_docs_pending', 'under_review', 'complete', null],
        default: null,
        index: true,
      },
      // active | locked (read-only, no jobs) | removed (de-branded and removed)
      partnerStatus: { type: String, enum: ['active', 'locked', 'removed'], default: 'active', index: true },
      lockedReason: { type: String, trim: true },
      partnershipStart: { type: Date },
      paidAt: { type: Date },
      completedAt: { type: Date },
      lastReminderAt: { type: Date },
      // Phase 2 migration: existing DSOs imported from CSV, then invited to claim
      migrationBatchId: { type: String, index: true },
      claimInvitedAt: { type: Date },
      claimedAt: { type: Date },
      // P18: partner said they're leaving; when CarryGo accepts, bikes are de-branded and the partner removed
      notRenewing: { type: Boolean, default: false },
      leavingAcceptedAt: { type: Date },
      // Phase 4: where CarryGo sends delivery earnings (account name checked with Paystack)
      payoutBank: {
        bankCode: { type: String },
        bankName: { type: String },
        accountNumber: { type: String },
        accountName: { type: String },
        verifiedAt: { type: Date },
      },
    },
    {
      timestamps: true,
    }
);

// add plugin that converts mongoose to json
schema.plugin(toJSON);
schema.plugin(paginate);

/**
 * Check if email is taken
 * @param {string} email - The user's email
 * @param {ObjectId} [excludeUserId] - The id of the user to be excluded
 * @returns {Promise<boolean>}
 */
 schema.statics.isEmailTaken = async function (email, excludeUserId) {
    const dso = await this.findOne({ email, _id: { $ne: excludeUserId } });
    return !!dso;
  };

/**
 * @typedef DSO
 */
const DSO = mongoose.model('DSO', schema);

module.exports = DSO;
