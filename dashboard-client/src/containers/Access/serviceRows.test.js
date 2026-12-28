import { serviceRows } from './serviceRows';

const messenger = {
  type: 'Messenger', to: '/connect/facebook-messenger', entity: 'facebook_page', label: c => c.key, account: c => c.key,
};
const reloadly = {
  type: 'Reloadly', to: '/connect/reloadly', entity: 'reloadly', editable: true, label: c => c.key, account: () => '—',
};
const typeform = {
  type: 'Typeform', entity: 'typeform_token', label: () => 'Typeform account', account: () => '—', connect: () => {},
};
const cred = (entity, key) => ({ entity, key, created: '2026-12-05T01:58:56Z' });
const summary = rows => rows.map(r => [r.label, r.action, r.to]);

describe('serviceRows', () => {
  it('offers Connect for a service with nothing connected', () => {
    expect(summary(serviceRows([messenger, reloadly], [])))
      .toEqual([['—', 'Connect', '/connect/facebook-messenger'], ['—', 'Connect', '/connect/reloadly']]);
    expect(summary(serviceRows([reloadly], null))).toEqual([['—', 'Connect', '/connect/reloadly']]);
  });

  it('links each editable credential to its own update form, and still allows adding one', () => {
    const rows = serviceRows([reloadly], [cred('reloadly', 'default'), cred('reloadly', 'a & b')]);
    expect(summary(rows)).toEqual([
      ['default', 'Update', '/connect/reloadly?key=default'],
      ['a & b', 'Update', '/connect/reloadly?key=a%20%26%20b'],
      ['—', 'Add another', '/connect/reloadly'],
    ]);
  });

  it('survives the round trip through the form\'s query parsing', () => {
    const [row] = serviceRows([reloadly], [cred('reloadly', 'a & b+c')]);
    expect(new URLSearchParams(row.to.split('?')[1]).get('key')).toBe('a & b+c');
  });

  it('leaves the other services as they were', () => {
    expect(summary(serviceRows([messenger], [cred('facebook_page', '9')])))
      .toEqual([['9', 'Connect', '/connect/facebook-messenger']]);
    const [row] = serviceRows([typeform], [cred('typeform_token', 'x')]);
    expect(row.action).toBe('Reconnect');
    expect(row.connect).toBe(typeform.connect);
  });

  it('gives every row its own key, even for a credential named "new"', () => {
    const keys = serviceRows([reloadly], [cred('reloadly', 'new')]).map(r => r.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
