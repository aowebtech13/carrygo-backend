/* eslint-disable no-console */
const moment = require('moment');
const mongoose = require('mongoose');
const validator = require('validator');
const bcrypt = require('bcryptjs');
const { toJSON, paginate } = require('./plugins');
// const { roles } = require('../config/roles');

const userSchema = mongoose.Schema(
  {
    firstName: {
      type: String,
      trim: true,
    },
    uniqueId: {
      type: String, 
    },
    lastName: {
      type: String,
      trim: true,
    },
    avatar: {
      type: String,
      trim: true,
    },
    avatarId: {
      type: String,
      trim: true,
    },
    dob: {
      type: String,
      trim: true,
    },
    country: {
      type: String,
      trim: true,
    },
    state: {
      type: String,
      trim: true,
    },
    online: {
      type: Boolean,
      default: false,
    },
    lastSeen: {
      type: Date,
      default: moment().add(1, 'hours')
    },
    gender: {
      type: String,
      trim: true,
    },
    userType: { // riders/dsos/admin/investors...
      type: String,
      trim: true,
    },
    phone: {
      type: String,
      trim: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      lowercase: true,
      validate(value) {
        if (!validator.isEmail(value)) {
          throw new Error('Invalid email');
        }
      },
    },
    password: {
      type: String,
      trim: true,
      minlength: 8,
      validate(value) {
        if (!value.match(/\d/) || !value.match(/[a-zA-Z]/)) {
          throw new Error('Password must contain at least one letter and one number');
        }
      },
      private: true, // used by the toJSON plugin
    },
    // role: {
    //   type: String,
    //   enum: roles,
    //   default: 'user',
    // },
    status: {
      type: String,
      default: 'pending',
      trim: true,
    },
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    cashPayment: {
      type: Boolean,
      default: false,
    },
    walletPayment: {
      type: Boolean,
      default: false,
    },
    // Set when an admin deletes the account (see accountAdmin.service.js)
    deletedEmail: { type: String, trim: true, lowercase: true },
    deletedPhone: { type: String, trim: true },
    deletedAt: { type: Date },
    deletedBy: { type: String },
    deleteReason: { type: String, trim: true },
  },
  {
    timestamps: true,
  }
);

// add plugin that converts mongoose to json
userSchema.plugin(toJSON);
userSchema.plugin(paginate);

/**
 * Check if email is taken
 * @param {string} email - The user's email
 * @param {ObjectId} [excludeUserId] - The id of the user to be excluded
 * @returns {Promise<boolean>}
 */
// How each account type is named in "already registered as ..." messages.
// Admin accounts are not named, so public sign-up checks don't reveal staff emails.
const ROLE_LABELS = { rider: 'a rider', dso: 'a DSO', admin: 'a staff account', 'sub-admin': 'a staff account' };
const roleLabel = (userType) => ROLE_LABELS[userType] || 'a CarryGo user';

const normalisePhone = (phone) => (phone.startsWith('0') ? `+234${phone.slice(1)}` : phone);

/**
 * Find the account that already uses this email, clearing out abandoned
 * (incomplete or deleted) sign-ups so the email can be reused.
 * @param {string} email
 * @returns {Promise<User|null>}
 */
userSchema.statics.findEmailOwner = async function (email) {
  const user = await this.findOne({ email });
  if (user && (user.status === 'incomplete' || user.status === 'deleted')) {
    await this.deleteMany({ email });
    return null;
  }
  return user;
};

/**
 * Find the account that already uses this phone number (same clean-up as above).
 * @param {string} phone
 * @returns {Promise<User|null>}
 */
userSchema.statics.findPhoneOwner = async function (phone) {
  const normalised = normalisePhone(phone);
  const user = await this.findOne({ phone: normalised });
  if (user && (user.status === 'incomplete' || user.status === 'deleted')) {
    await this.deleteMany({ phone: normalised });
    return null;
  }
  return user;
};

userSchema.statics.isEmailTaken = async function (email) {
  return !!(await this.findEmailOwner(email));
};

userSchema.statics.isPhoneNumberTaken = async function (phone) {
  return !!(await this.findPhoneOwner(phone));
};

/**
 * "This email is already registered as a DSO."
 * @param {'email'|'phone'} field
 * @param {User} owner
 */
userSchema.statics.takenMessage = function (field, owner) {
  const what = field === 'email' ? 'This email is' : 'This phone number is';
  return `${what} already registered as ${roleLabel(owner && owner.userType)}.`;
};

/**
 * Check if password matches the user's password
 * @param {string} password
 * @returns {Promise<boolean>}
 */
userSchema.methods.isPasswordMatch = async function (password) {
  const user = this;
  return bcrypt.compare(password, user.password);
};

userSchema.post('save', function(error, doc, next) {
  if (error.name === 'MongoServerError' && error.code === 11000) {
    next(new Error('There was a duplicate key error'));
  } else {
    next();
  }
});

userSchema.pre('save', async function (next) {
  const user = this;
  if (user.isModified('password')) {
    user.password = await bcrypt.hash(user.password, 10);
  }
  next();
});

/**
 * @typedef User
 */
const User = mongoose.model('User', userSchema);

module.exports = User;
