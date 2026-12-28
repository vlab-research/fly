import {
  SECTIONS, canAdd, deleteCopy, errorCode, findDuplicate, formTarget, initialValues,
  missingText, saveRequest, sectionRows,
} from './services';

const section = id => SECTIONS.find(s => s.id === id);
const cred = (entity, key, details) => ({
  entity, key, details, created: '2026-12-05T01:58:56Z',
});
const reloadly = (key, id = 'abc') => cred('reloadly', key, { id });
const at = (url) => {
  const { pathname, search } = new URL(url, 'https://fly.test');
  return { pathname, search };
};

describe('sectionRows', () => {
  it('puts each credential in exactly one section and ignores unknown types', () => {
    const all = [
      cred('facebook_page', '1', { name: 'Page' }), cred('whatsapp_business', '2', {}),
      cred('typeform_token', 'a@b.c:typeform', {}), reloadly('default'), cred('secrets', 'S'),
      cred('facebook_ad_user', 'x', {}),
    ];
    expect(SECTIONS.map(s => sectionRows(s, all).length)).toEqual([1, 1, 1, 1, 1]);
    expect(sectionRows(section('reloadly'), null)).toEqual([]);
  });

  it('lists default first and shows a dash for missing details', () => {
    const rows = sectionRows(section('reloadly'), [reloadly('backup'), cred('reloadly', 'default', {})]);
    expect(rows.map(r => r.key)).toEqual(['default', 'backup']);
    expect(rows[0].cells).toEqual(['default', '—']);
  });

  it('offers only actions that work for the WhatsApp provider', () => {
    const labels = provider => sectionRows(section('whatsapp'), [cred('whatsapp_business', '2', { provider })])[0]
      .actions.map(a => a.label);
    expect(labels(undefined)).toEqual(['Delete']);
    expect(labels('360dialog')).toEqual(['Update key', 'Delete']);
    expect(labels('turn')).toEqual([]);
  });

  it('allows one Typeform account and any number of the rest', () => {
    const typeform = section('typeform');
    expect(canAdd(typeform, [])).toBe(true);
    expect(canAdd(typeform, sectionRows(typeform, [cred('typeform_token', 'k', {})]))).toBe(false);
    expect(canAdd(section('reloadly'), sectionRows(section('reloadly'), [reloadly('default')]))).toBe(true);
  });
});

describe('formTarget', () => {
  const credentials = [reloadly('default'), reloadly('a & b+c '), cred('secrets', 'only-a-secret')];

  it('opens nothing on the page itself, and an add form without a key', () => {
    expect(formTarget(at('/'), credentials)).toBe(null);
    expect(formTarget(at('/connect/reloadly'), credentials).mode).toBe('add');
    expect(formTarget(at('/connect/reloadly?key='), credentials).mode).toBe('add');
  });

  it('finds the credential each Update button links to, whatever its name', () => {
    sectionRows(section('reloadly'), credentials).forEach((row) => {
      const target = formTarget(at(row.actions[0].to), credentials);
      expect([target.mode, target.credential.key]).toEqual(['update', row.key]);
    });
  });

  it('reports a name that does not exist instead of offering to add it', () => {
    const target = formTarget(at('/connect/reloadly?key=only-a-secret'), credentials);
    expect(target.mode).toBe('missing');
    expect(missingText(target, true)).toContain('Update one of those below');
    expect(missingText(target, false)).toContain('Add it with the button above');
  });
});

describe('the forms', () => {
  const add = { section: section('reloadly'), mode: 'add' };
  const update = { section: section('reloadly'), mode: 'update', credential: reloadly('x ', 'old-id') };

  it('suggests default for the first Reloadly connection only', () => {
    expect(initialValues(add, []).name).toBe('default');
    expect(initialValues(add, [reloadly('default')]).name).toBe('');
    expect(initialValues({ section: section('secrets'), mode: 'add' }, []).name).toBe('');
  });

  it('prefills an update with everything but the secret', () => {
    expect(initialValues(update, [])).toEqual({ name: 'x ', id: 'old-id', secret: '' });
  });

  it('matches duplicates the way surveys look names up', () => {
    const existing = [reloadly('default')];
    expect(findDuplicate(' default ', existing)).toBe(existing[0]);
    expect(findDuplicate('Default', existing)).toBe(undefined);
  });

  it('creates under a trimmed name', () => {
    expect(saveRequest(add, { name: ' default ', id: ' i ', secret: ' s ' })).toEqual({
      path: '/credentials',
      method: 'POST',
      body: { entity: 'reloadly', key: 'default', details: { id: 'i', secret: 's' } },
    });
  });

  it('updates the stored name exactly, and leaves a secret value untouched', () => {
    const request = saveRequest(update, { name: 'changed', id: 'i', secret: 's' });
    expect([request.method, request.body.key]).toEqual(['PUT', 'x ']);

    const target = { section: section('secrets'), mode: 'update', credential: cred('secrets', 'S') };
    expect(saveRequest(target, { secret: ' v ' }).body)
      .toEqual({ entity: 'secrets', key: 'S', details: { value: ' v ' } });
  });
});

describe('deleteCopy', () => {
  it('names what is being deleted, for every type', () => {
    const names = {
      messenger: cred('facebook_page', '1', { name: 'My page' }),
      whatsapp: cred('whatsapp_business', '2', { display_phone_number: '+1 555' }),
      reloadly: reloadly('backup'),
      secrets: cred('secrets', 'TOKEN'),
    };
    const titles = Object.keys(names).map((id) => {
      const [row] = sectionRows(section(id), [names[id]]);
      return deleteCopy(section(id), row, false).title;
    });
    expect(titles).toEqual([
      'Delete page "My page"?', 'Delete number "+1 555"?',
      'Delete Reloadly connection "backup"?', 'Delete secret "TOKEN"?',
    ]);
  });

  it('identifies the connection, and mentions the others only when there are some', () => {
    const [row] = sectionRows(section('reloadly'), [reloadly('backup', 'client-9')]);
    expect(deleteCopy(section('reloadly'), row, false).detail).toContain('Client ID client-9 · Last saved');
    expect(deleteCopy(section('reloadly'), row, false).hint).not.toContain('other');
    expect(deleteCopy(section('reloadly'), row, true).hint).toContain('other');
  });
});

describe('errorCode', () => {
  it('reads the nested code, and survives anything else', () => {
    expect(errorCode(new Error('{"error":{"code":"duplicate"}}'))).toBe('duplicate');
    expect(errorCode(new Error('Bad gateway'))).toBe(null);
    expect(errorCode(undefined)).toBe(null);
  });
});
