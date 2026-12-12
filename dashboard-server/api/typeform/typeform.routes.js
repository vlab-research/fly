const router = require('express').Router();
const controller = require('./typeform.controller');

router.post('/auth', controller.authorize);
router.get('/form', controller.getForm);

module.exports = router;
