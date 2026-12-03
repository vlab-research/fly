const { D360 } = require('../../config');
const core = require('./d360.core');
const { makeD360Client } = require('./d360.util');

module.exports = Object.assign({}, core, {
  makeD360Client,
  d360Client: makeD360Client({ baseUrl: D360.url }),
});
