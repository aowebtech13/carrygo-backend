/* eslint-disable no-unused-vars */
/* eslint-disable import/order */
/* eslint-disable import/no-unresolved */
/* eslint-disable no-console */
/* eslint-disable camelcase */
/* eslint-disable no-use-before-define */
/* eslint-disable prettier/prettier */
const { credentials } = require('../config/variables/config.variable');
var axios = require('axios');
var FormData = require('form-data');


const httpStatus = require('http-status');
const Africastalking = require('africastalking')(credentials);
const moment = require('moment');
const ApiError = require('../utils/ApiError');
const { OTP }  = require('../models');
const { getRndInteger, isExpired } = require('../utils/extras');

/**
 * SMS (phone) OTP is switched off unless SMS_OTP_ENABLED=true. While it's off,
 * no codes are texted and phone numbers are accepted without a code. Email
 * OTP is not affected.
 */
const smsOtpEnabled = () => String(process.env.SMS_OTP_ENABLED).toLowerCase() === 'true';
const isEmail = (recipient) => String(recipient || '').includes('@');

/**
 * Send OTP
 * @param {String} recipient
 * @returns {object}
 */

const sendOtp = async(recipient) => {
    // const accountSid = process.env.TWILIO_ACCOUNT_SID;
    // const authToken = process.env.TWILIO_AUTH_TOKEN;
    // eslint-disable-next-line global-require
    // const client = require('twilio')(accountSid, authToken);

    // const send_message = await client.messages
    // .create({
        //     body: `Your OTP from CarryGo App is ${otp}`,
        //     from: recipient.startsWith("+234") ? 'CarryGo' : process.env.TWILIO_MOBILE_NUMBER,
        //     to: recipient
        // });
        // const send_message = await client.verify.services(process.env.SERVICE_ID)
        //          .verifications
        //          .create({to: recipient, channel: 'sms'})
        //          .then(verification => console.log(verification.sid))

    if (!smsOtpEnabled()) return 'sms_otp_disabled';

    const otp = await generateOtp(recipient)
    const sent = await sendSmsWithKudi(
        recipient,
        `Use this code: ${otp} to Verify your phone number with CarryGo. Otp expires in 5 minutes`
    )
    // tell the user when the text didn't go, instead of saying it was sent
    if (!sent) throw new ApiError(httpStatus.BAD_GATEWAY, "We couldn't send the text message. Please try again in a moment.");
    return 'send_message';
};

const sendSmsWithKudi = async(recipient, message) =>{
    try {
        const data = new FormData();
        data.append('token', process.env.KUDISMS_API_KEY);
        data.append('senderID', process.env.KUDISMS_SENDER_ID);
        data.append('recipients', recipient.replace(/^\+/, ''));
        data.append('message', message);

        const url = 'https://my.kudisms.net/api/corporate'

        const response = await axios.post(url, data, { headers: data.getHeaders(), timeout: 15000 });
        console.log('Response:', response.data);
        // KudiSMS answers 200 with { status: 'error', msg } when it doesn't send (e.g. no balance)
        const body = response.data;
        if (body && typeof body === 'object' && /error|fail/i.test(String(body.status || ''))) return false;
      } catch (error) {
        console.error('fail',error.message);
        return false;
      }

    return true
}

const verifyOtp = async (mobileNumber,otp) => {
    if (!smsOtpEnabled() && !isEmail(mobileNumber)) return true;

    // compare saved otp/mobile number with the incoming one
    const savedOtp = await getUnusedOTP(mobileNumber);
    
    if(!savedOtp){
        throw new ApiError(httpStatus.UNAUTHORIZED, 'Invalid OTP');
    }

    if(savedOtp.otp !== otp){
        throw new ApiError(httpStatus.BAD_REQUEST, 'Invalid OTP');

    }
    const is_expired = isExpired(savedOtp.expires);

    if(is_expired){
        throw new ApiError(httpStatus.UNAUTHORIZED, 'OTP expired already');
    }

    await blacklistOTP(mobileNumber);
    return true;
};

const getUnusedOTP = async(mobileNumber) =>{
    const otp = await OTP.findOne({ mobileNumber, blacklisted: false });
    return otp;
}

const blacklistOTP = async(mobileNumber) =>{
    const blacklisted = await OTP.updateOne({mobileNumber},{"$set":{blacklisted: true}})
    if (!blacklisted) {
        throw new ApiError(httpStatus.BAD_REQUEST, 'Error blacklisting OTP');
    }
    return blacklisted;
}

const generateOtp = async(recipient)=>{
    // Resending keeps the same code while it's still valid, so every message the
    // user received works (a new code each time made earlier ones fail).
    const current = await OTP.findOne({ mobileNumber: recipient, blacklisted: false });
    const otp = current && !isExpired(current.expires) ? current.otp : getRndInteger(100000,999999);
    const expires = moment().add(process.env.OTP_EXPIRATION_TIME, 'minutes');
    // atomic upsert so concurrent requests for the same recipient can't create duplicate OTP docs
    await OTP.findOneAndUpdate(
        { mobileNumber: recipient },
        { $set: { otp, expires, blacklisted: false } },
        { upsert: true, setDefaultsOnInsert: true }
    );
    return otp;
}

module.exports = {
    sendOtp,
    sendSmsWithKudi,
    verifyOtp,
    generateOtp,
    smsOtpEnabled,
};
