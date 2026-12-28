const router = require('express').Router();
const controller = require('./credentials.controller');

router.post('/', controller.createCredential);
router.put('/', controller.updateCredential);
router.delete('/', controller.deleteCredential);
router.get('/', controller.getCredentials);

module.exports = router;
