/*
 * The rows of the connected-services table: which credentials are listed and
 * what each row's button does. Pure, so it is tested without rendering.
 *
 * `editable` marks a service whose connect form also updates in place when it
 * is given `?key=`. Surveys look these credentials up by name, so replacing a
 * key has to change the existing entry: one saved under a new name is never
 * read by the surveys already using the old one.
 */
const connectedRow = (conf, credential) => ({
  key: `${conf.type}:${credential.key}`,
  type: conf.type,
  label: conf.label(credential),
  account: conf.account(credential),
  connected: new Date(credential.created).toLocaleDateString(),
  to: conf.editable ? `${conf.to}?key=${encodeURIComponent(credential.key)}` : conf.to,
  connect: conf.connect,
  action: (conf.editable && 'Update') || (conf.connect && 'Reconnect') || 'Connect',
});

const emptyRow = (conf, action) => ({
  // Two colons, so it cannot collide with a credential that is named "new".
  key: `${conf.type}::new`,
  type: conf.type,
  label: '—',
  account: '—',
  connected: '—',
  to: conf.to,
  connect: conf.connect,
  action,
});

export const serviceRows = (confs, credentials) => confs.flatMap((conf) => {
  const connected = (credentials || [])
    .filter(c => c.entity === conf.entity)
    .filter(conf.includes || (() => true));

  if (!connected.length) return [emptyRow(conf, 'Connect')];

  const rows = connected.map(c => connectedRow(conf, c));
  return conf.editable ? [...rows, emptyRow(conf, 'Add another')] : rows;
});

export default serviceRows;
