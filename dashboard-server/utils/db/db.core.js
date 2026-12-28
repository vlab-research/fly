'use strict';

/** Postgres / CockroachDB unique_violation. */
function isUniqueViolation(err) {
  return Boolean(err) && (err.code === '23505' || /duplicate key|unique constraint/i.test(err.message || ''));
}

function isForeignKeyViolation(err) {
  return Boolean(err) && err.code === '23503';
}

module.exports = { isUniqueViolation, isForeignKeyViolation };
