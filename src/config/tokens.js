const tokenTypes = {
  ACCESS: 'access',
  REFRESH: 'refresh',
  RESET_PASSWORD: 'resetPassword',
  VERIFY_EMAIL: 'verifyEmail',
  PARTNER_LOGIN: 'partnerLogin', // one-time dashboard link emailed to partners
  PARTNER_CLAIM: 'partnerClaim', // migrated DSO claiming their account
};

module.exports = {
  tokenTypes,
};
