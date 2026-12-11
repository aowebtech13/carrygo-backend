const express = require('express');
const authRoute = require('./auth.route');
const userRoute = require('./user.route');
const dsoRoute = require('./dso.route');
const riderRoute = require('./rider.route');
const extrasRoute = require('./extras.route');
const orderRoute = require('./order.route');
const chatRoute = require('./chat.route');
const reviewRoute = require('./review.route');
const requestRoute = require('./request.route');
const dashboardRoute = require('./dashboard.route');
const transactionRoute = require('./transaction.route');
const shopRoute = require('./shop.route');
const offerRoute = require('./offer.route');
const partnerRoute = require('./partner.route');
const partnerAdminRoute = require('./partnerAdmin.route');
const accountAdminRoute = require('./accountAdmin.route');
const partnerController = require('../../../controllers/web/partner.controller');

const router = express.Router();

// Paystack calls this directly, so no cg-key; the request signature is checked instead.
router.post('/webhooks/paystack', partnerController.paystackWebhook);

const defaultRoutes = [
  {
    path: '/auth',
    route: authRoute,
  },
  {
    path: '/users',
    route: userRoute,
  },
  {
    path: '/dsos',
    route: dsoRoute,
  },
  {
    path: '/riders',
    route: riderRoute,
  },
  {
    path: '/extras',
    route: extrasRoute,
  },
  {
    path: '/orders',
    route: orderRoute,
  },
  {
    path: '/chats',
    route: chatRoute,
  },
  {
    path: '/reviews',
    route: reviewRoute,
  },
  {
    path: '/requests',
    route: requestRoute,
  },
  {
    path: '/dashboard',
    route: dashboardRoute,
  },
  {
    path: '/transactions',
    route: transactionRoute,
  },
  {
    path: '/shops',
    route: shopRoute,
  },
  {
    path: '/offers',
    route: offerRoute,
  },
  {
    path: '/partners',
    route: partnerRoute,
  },
  {
    path: '/partner-admin',
    route: partnerAdminRoute,
  },
  {
    path: '/admin-accounts',
    route: accountAdminRoute,
  },
];

defaultRoutes.forEach((route) => {
  router.use(route.path, route.route);
});

module.exports = router;
