/* eslint-disable prettier/prettier */
const mongoose = require('mongoose');
const { paginate } = require('./plugins');
const toJSON = require('./plugins/partnerToJSON.plugin'); // keeps timestamps

/*
 * Phase 3 scan-to-book: a customer scans a bike, requests a delivery and chats
 * with the bike's owner (the partner/DSO, never the rider). When both agree a
 * price the request becomes a job.
 *
 *  DeliveryRequest — the request and its chat state (PRD scan_requests)
 *  DeliveryMessage — chat messages (customer, partner, CarryGo, system)
 *  DeliveryJob     — the agreed job: price, rider, statuses, rating
 */

const requestSchema = mongoose.Schema(
  {
    assetId: { type: String, required: true, index: true },
    partnerId: { type: String, required: true, index: true },
    shortCode: { type: String, uppercase: true },
    plateNumber: { type: String, uppercase: true },
    customerPhone: { type: String, required: true, trim: true, index: true },
    customerName: { type: String, trim: true },
    pickup: { type: String, required: true, trim: true },
    dropoff: { type: String, required: true, trim: true },
    description: { type: String, required: true, trim: true },
    // open (chatting) -> job (price agreed) | declined (partner) | cancelled (customer or CarryGo)
    status: { type: String, enum: ['open', 'job', 'declined', 'cancelled'], default: 'open', index: true },
    offer: {
      amount: { type: Number, default: null },
      by: { type: String, enum: ['customer', 'partner', null], default: null },
      at: { type: Date },
    },
    agreedBy: { type: [String], default: [] }, // who has agreed to the current offer
    customerTokenHash: { type: String, required: true, select: false },
    customerReadAt: { type: Date, default: Date.now },
    partnerReadAt: { type: Date, default: null },
    lastMessageAt: { type: Date, default: Date.now, index: true },
    lastMessageBy: { type: String },
    jobId: { type: String, default: null },
    closedReason: { type: String, trim: true },
  },
  { timestamps: true }
);
// Delivery chat lists: one partner's chats, most recent first.
requestSchema.index({ partnerId: 1, lastMessageAt: -1 });
requestSchema.plugin(toJSON);
requestSchema.plugin(paginate);

const messageSchema = mongoose.Schema(
  {
    requestId: { type: String, required: true },
    senderType: { type: String, enum: ['customer', 'partner', 'carrygo', 'system'], required: true },
    senderId: { type: String },
    kind: { type: String, enum: ['text', 'offer', 'agree', 'event'], default: 'text' },
    body: { type: String, trim: true, default: '' },
    amount: { type: Number },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
// A chat's messages newest-first (open, poll, scroll back, last message in lists).
messageSchema.index({ requestId: 1, createdAt: -1 });
messageSchema.plugin(toJSON);

const JOB_STATUSES = ['agreed', 'accepted', 'picked_up', 'delivered', 'cancelled'];
const jobSchema = mongoose.Schema(
  {
    requestId: { type: String, required: true, unique: true },
    assetId: { type: String, required: true, index: true },
    partnerId: { type: String, required: true, index: true },
    riderId: { type: String, default: null, index: true },
    customerPhone: { type: String, trim: true },
    customerName: { type: String, trim: true },
    pickup: { type: String, trim: true },
    dropoff: { type: String, trim: true },
    description: { type: String, trim: true },
    agreedPrice: { type: Number, required: true, min: 0 },
    commissionRate: { type: Number, default: 0 }, // percent, from settings when agreed
    commission: { type: Number, default: 0 }, // naira CarryGo keeps if paid through CarryGo
    cashFee: { type: Number, default: 0 }, // naira the partner owes CarryGo if paid in cash
    // agreed (waiting for the partner to confirm and assign a rider) -> accepted -> picked_up -> delivered; or cancelled
    status: { type: String, enum: JOB_STATUSES, default: 'agreed', index: true },
    history: { type: [{ status: String, at: Date, by: String, note: String, _id: false }], default: [] },
    riderTokenHash: { type: String, select: false },
    cancelReason: { type: String, trim: true },
    rating: {
      score: { type: Number, min: 1, max: 5 },
      comment: { type: String, trim: true },
      at: { type: Date },
    },
    // Phase 4: cash to the partner (default), or paid through CarryGo (Paystack)
    paymentMethod: { type: String, enum: ['cash', 'carrygo'], default: 'cash' },
    paymentStatus: { type: String, enum: ['not_applicable', 'pending', 'paid', 'refunded'], default: 'not_applicable' },
    paymentId: { type: String, default: null },
  },
  { timestamps: true }
);
jobSchema.plugin(toJSON);
jobSchema.plugin(paginate);
jobSchema.statics.JOB_STATUSES = JOB_STATUSES;

module.exports = {
  DeliveryRequest: mongoose.model('DeliveryRequest', requestSchema),
  DeliveryMessage: mongoose.model('DeliveryMessage', messageSchema),
  DeliveryJob: mongoose.model('DeliveryJob', jobSchema),
};
