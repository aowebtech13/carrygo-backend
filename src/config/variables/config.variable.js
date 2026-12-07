/* eslint-disable prettier/prettier */
// The country -> cities list (1.4 MB) lives in countries.json and is only loaded
// by the endpoint that returns it, instead of on every server start.
const RiderRegistrationFields = [
    // { name: 'riderCard', maxCount: 1 },  
    { name: 'healthCertificate', maxCount: 1 },
    { name: 'idCard', maxCount: 1 },
    { name: 'passport', maxCount: 1 },
    { name: 'originCertificate', maxCount: 1 },
    { name: 'lasra', maxCount: 1 },
    { name: 'guarantorForm', maxCount: 1 },
    { name: 'academicCredentials', maxCount: 1 },
    { name: 'roadWorthiness', maxCount: 1 },
    { name: 'vehicleReceipt', maxCount: 1 },
];

const DsoCarrierRegistrationFields = [
    // { name: 'riderCard', maxCount: 1 },  
    { name: 'idCard', maxCount: 1 },
    { name: 'passport', maxCount: 1 },
    { name: 'originCertificate', maxCount: 1 },
    { name: 'roadWorthiness', maxCount: 1 },
    { name: 'hackneyPermit', maxCount: 1 },
    { name: 'vehicleReceipt', maxCount: 1 },
];

const DsoRegistrationFields = [
    { name: 'cac', maxCount: 1 }, 
    { name: 'hackneyPermit', maxCount: 1 }, 
    { name: 'roadWorthiness', maxCount: 1 },
    { name: 'idCard', maxCount: 1 },
    { name: 'vehicleReceipt', maxCount: 1 },
];

const credentials = {
  apiKey: process.env.AFTKNP_API_KEY,         // use your sandbox app API key for development in the test environment
  username: process.env.AFTKNG_USERNAME      // use 'sandbox' for development in the test environment
};

module.exports = {
    credentials,
    DsoRegistrationFields,
    RiderRegistrationFields,
    DsoCarrierRegistrationFields
};