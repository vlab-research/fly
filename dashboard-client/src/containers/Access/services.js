import { accountProvider, D360_PROVIDER } from '../WhatsApp360dialog/d360Connect';
import { fullTimestamp } from '../ApiKeys/format';

/*
 * What the connected-services sections show and do, free of React and the
 * network. Surveys look Reloadly connections and secrets up by name, so
 * replacing a key has to update the entry that has that name: one added under
 * another name is never read by those surveys.
 */

const detail = (credential, field) => (credential.details && credential.details[field]) || null;

const PROVIDER_LABELS = { meta: 'Meta', [D360_PROVIDER]: '360dialog', turn: 'Turn' };

const REMOVE = { id: 'delete', label: 'Delete' };
const UPDATE = { id: 'update', label: 'Update' };
const RECONNECT = { id: 'reconnect', label: 'Reconnect' };

const withKey = (path, key) => `${path}?key=${encodeURIComponent(key)}`;

const linkTo = (action, to) => ({ ...action, to });

// Meta numbers have no Reconnect: the signup flow can only create a number.
const whatsAppActions = (credential) => {
  const provider = accountProvider(credential);
  if (provider === 'meta') return [REMOVE];
  if (provider === D360_PROVIDER) {
    return [linkTo({ id: 'update', label: 'Update key' }, '/connect/whatsapp-360dialog'), REMOVE];
  }
  return [];
};

export const SECTIONS = [
  {
    id: 'messenger',
    entity: 'facebook_page',
    noun: 'Messenger page',
    title: 'Messenger pages',
    description: 'Facebook pages your surveys run on.',
    empty: 'No pages connected yet.',
    add: { label: 'Add page', to: '/connect/facebook-messenger' },
    name: c => detail(c, 'name') || '—',
    columns: [
      { title: 'Page', value: c => detail(c, 'name') },
      { title: 'Page ID', value: c => c.key, code: true },
    ],
    actions: c => [linkTo(RECONNECT, withKey('/connect/facebook-messenger', c.key)), REMOVE],
  },
  {
    id: 'whatsapp',
    entity: 'whatsapp_business',
    noun: 'WhatsApp number',
    title: 'WhatsApp numbers',
    description: 'Numbers your surveys run on.',
    empty: 'No numbers connected yet.',
    add: {
      label: 'Add number',
      options: [
        { label: 'Through Meta', to: '/connect/whatsapp' },
        { label: 'Through 360dialog', to: '/connect/whatsapp-360dialog' },
      ],
    },
    name: c => detail(c, 'display_phone_number') || c.key,
    columns: [
      { title: 'Number', value: c => detail(c, 'display_phone_number') },
      { title: 'Phone number ID', value: c => c.key, code: true },
      { title: 'Provider', value: c => PROVIDER_LABELS[accountProvider(c)] || accountProvider(c) },
    ],
    actions: whatsAppActions,
  },
  {
    id: 'typeform',
    entity: 'typeform_token',
    noun: 'Typeform account',
    title: 'Typeform',
    description: 'The account Fly imports your survey forms from.',
    empty: 'Not connected yet.',
    // One account per user: connecting again replaces it.
    single: true,
    add: { label: 'Connect Typeform', oauth: 'typeform' },
    name: () => 'Typeform account',
    columns: [{ title: 'Account', value: () => 'Typeform account' }],
    actions: () => [{ ...RECONNECT, oauth: 'typeform' }, REMOVE],
  },
  {
    id: 'reloadly',
    entity: 'reloadly',
    noun: 'Reloadly connection',
    title: 'Reloadly',
    description: 'Sends airtime and gift card payments. Surveys find a connection by its name.',
    empty: 'No Reloadly connections yet.',
    form: '/connect/reloadly',
    add: { label: 'Add connection', to: '/connect/reloadly' },
    name: c => c.key,
    columns: [
      { title: 'Name', value: c => c.key },
      { title: 'Client ID', value: c => detail(c, 'id'), code: true },
    ],
    actions: c => [linkTo(UPDATE, withKey('/connect/reloadly', c.key)), REMOVE],
  },
  {
    id: 'secrets',
    entity: 'secrets',
    noun: 'secret',
    title: 'Secrets',
    description: 'Values your surveys use by name, such as payment provider API keys. Fly never shows a saved value.',
    empty: 'No secrets yet.',
    form: '/connect/secrets',
    add: { label: 'Add secret', to: '/connect/secrets' },
    name: c => c.key,
    columns: [{ title: 'Name', value: c => c.key }],
    actions: c => [linkTo(UPDATE, withKey('/connect/secrets', c.key)), REMOVE],
  },
];

export const FORM_PATHS = SECTIONS.filter(s => s.form).map(s => s.form);

export const updatePath = (section, key) => withKey(section.form, key);

export const inSection = (section, credentials) => (credentials || [])
  .filter(c => c.entity === section.entity);

const defaultFirst = (a, b) => (b.credential.key === 'default') - (a.credential.key === 'default')
  || a.name.localeCompare(b.name);

export const sectionRows = (section, credentials) => inSection(section, credentials)
  .map(credential => ({
    key: credential.key,
    name: section.name(credential),
    cells: section.columns.map(column => column.value(credential) || '—'),
    saved: fullTimestamp(credential.created) || '—',
    actions: section.actions(credential),
    credential,
  }))
  .sort(defaultFirst);

export const canAdd = (section, rows) => !(section.single && rows.length > 0);

/*
 * The form a URL asks for. A `?key=` naming nothing is reported as missing and
 * never becomes an add form, which would save the key under a name that the
 * reader believes already exists.
 */
export const formTarget = ({ pathname, search }, credentials) => {
  const section = SECTIONS.find(s => s.form && s.form === pathname);
  if (!section) return null;

  const key = new URLSearchParams(search).get('key');
  if (!key) return { section, mode: 'add' };

  const credential = inSection(section, credentials).find(c => c.key === key);
  return credential ? { section, mode: 'update', credential } : { section, mode: 'missing', key };
};

export const missingText = ({ section, key }, hasOthers) => (
  `You don't have a ${section.noun} named "${key}". ${hasOthers
    ? 'Update one of those below, or add a new one.'
    : 'Add it with the button above.'}`
);

export const initialValues = ({ section, mode, credential }, existing) => {
  if (mode === 'update') return { name: credential.key, id: detail(credential, 'id') || '', secret: '' };
  const name = section.id === 'reloadly' && existing.length === 0 ? 'default' : '';
  return { name, id: '', secret: '' };
};

export const findDuplicate = (name, existing) => existing.find(c => c.key === (name || '').trim());

export const saveRequest = ({ section, mode, credential }, { name, id, secret }) => ({
  path: '/credentials',
  method: mode === 'update' ? 'PUT' : 'POST',
  body: {
    entity: section.entity,
    // An existing name is sent exactly as stored, or the update would miss it.
    key: mode === 'update' ? credential.key : name.trim(),
    details: section.id === 'reloadly'
      ? { id: id.trim(), secret: secret.trim() }
      : { value: secret },
  },
});

export const savedText = ({ section, mode, credential }, { name }) => {
  if (section.id === 'reloadly') {
    return mode === 'update'
      ? `"${credential.key}" updated. Payments may take up to an hour to switch to the new key.`
      : `Reloadly connection "${name.trim()}" added. Only surveys that use this name will use it.`;
  }
  return mode === 'update'
    ? `"${credential.key}" updated. Surveys may take up to an hour to use the new value.`
    : `Secret "${name.trim()}" added.`;
};

const stopsReplying = (where, unchanged, again) => (
  `Within a few minutes, Fly will stop replying to participants on this ${where}, including anyone `
  + `partway through a survey. Nothing changes ${unchanged}, and you can add the ${where} again later.${again}`
);

const DELETE_COPY = {
  messenger: ({ name, key }) => ({
    title: `Delete page "${name === '—' ? key : name}"?`,
    detail: `Page ID ${key}`,
    body: stopsReplying('page', 'on Facebook', ''),
    button: 'Delete page',
  }),
  whatsapp: ({ name, key, credential }) => ({
    title: `Delete number "${name}"?`,
    detail: `Phone number ID ${key}`,
    body: stopsReplying(
      'number', 'in your WhatsApp account',
      accountProvider(credential) === D360_PROVIDER ? ' You\'ll need its API key.' : '',
    ),
    button: 'Delete number',
  }),
  typeform: () => ({
    title: 'Delete your Typeform connection?',
    body: 'You won\'t be able to import forms or publish new survey versions until you connect again. Surveys already in Fly keep running.',
    button: 'Delete connection',
  }),
  reloadly: ({ name, credential }, hasOthers) => ({
    title: `Delete Reloadly connection "${name}"?`,
    detail: `Client ID ${detail(credential, 'id') || '—'}`,
    body: `Surveys that use the name "${name}" will stop sending Reloadly payments within an hour. Participants won't be paid until a connection with this name exists again. Fly can't check which surveys use it, so look at the "key" in your payment questions first.`,
    hint: `Only replacing the key? Cancel and use Update.${hasOthers ? ' Your other Reloadly connections won\'t change.' : ''}`,
    button: 'Delete connection',
  }),
  secrets: ({ name }) => ({
    title: `Delete secret "${name}"?`,
    body: `Surveys that use "${name}" will fail at that step within an hour, including payments that depend on it. Fly can't check which surveys use it. You'll need the value to add it again.`,
    hint: 'Only replacing the value? Cancel and use Update.',
    button: 'Delete secret',
  }),
};

export const deleteCopy = (section, row, hasOthers) => {
  const copy = DELETE_COPY[section.id](row, hasOthers);
  return { ...copy, detail: [copy.detail, `Last saved ${row.saved}`].filter(Boolean).join(' · ') };
};

// The fetcher throws an Error whose message is the response body.
export const errorCode = (err) => {
  try {
    const { error } = JSON.parse(err.message);
    return (error && error.code) || null;
  } catch (e) {
    return null;
  }
};
