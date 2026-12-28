import React from 'react';
import ReactDOM from 'react-dom';
import { act, Simulate } from 'react-dom/test-utils';
import { Router } from 'react-router-dom';
import { createMemoryHistory } from 'history';
import api from '../../services/api';
import ConnectedServices from './ConnectedServices';

const wait = () => act(() => new Promise(resolve => setTimeout(resolve, 50)));
const button = text => [...document.querySelectorAll('button')]
  .find(b => (b.getAttribute('aria-label') || b.textContent) === text);
const click = async (text) => {
  act(() => { button(text).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await wait();
};
const field = id => document.getElementById(id);
const type = (id, value) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field(id), value);
  Simulate.change(field(id));
});
const submit = async () => {
  act(() => { Simulate.submit(document.querySelector('form')); });
  await wait();
};

describe('ConnectedServices', () => {
  let store;
  let sent;
  let failWith;
  let root;
  let history;

  const render = async (path) => {
    history = createMemoryHistory({ initialEntries: [path] });
    root = document.body.appendChild(document.createElement('div'));
    act(() => { ReactDOM.render(<Router history={history}><ConnectedServices /></Router>, root); });
    await wait();
  };

  beforeEach(() => {
    sent = [];
    failWith = null;
    store = ['default', 'extra'].map(key => ({
      entity: 'reloadly', key, details: { id: `${key}-id` }, created: '2026-12-05T01:58:56Z',
    }));
    jest.spyOn(api, 'fetcher').mockImplementation(async ({ method = 'GET', body }) => {
      if (failWith) throw new Error(failWith);
      if (method === 'GET') return { json: async () => [...store] };
      sent.push({ method, ...body });
      if (method === 'DELETE') store = store.filter(c => c.key !== body.key);
      return {};
    });
  });

  afterEach(() => {
    act(() => { ReactDOM.unmountComponentAtNode(root); });
    document.body.innerHTML = '';
    jest.restoreAllMocks();
  });

  it('updates the connection a link names, and needs its secret', async () => {
    await render('/connect/reloadly?key=default');
    expect(field('name').value).toBe('default');
    expect(field('id').value).toBe('default-id');

    await submit();
    expect(sent).toEqual([]);
    expect(document.body.textContent).toContain('Enter the client secret.');

    type('id', 'new-id');
    type('secret', 'new-secret');
    await submit();
    expect(sent).toEqual([{
      method: 'PUT', entity: 'reloadly', key: 'default', details: { id: 'new-id', secret: 'new-secret' },
    }]);
    expect(history.location.pathname).toBe('/');
    expect(document.querySelector('form')).toBe(null);
  });

  it('turns an add into an update, keeping the key already typed', async () => {
    await render('/');
    await click('Add connection');
    expect(field('name').value).toBe('');

    type('name', 'default');
    type('id', 'new-id');
    type('secret', 'new-secret');
    await submit();
    expect(sent).toEqual([]);

    await click('Update it instead');
    expect(field('secret').value).toBe('new-secret');
    await submit();
    expect(sent).toEqual([{
      method: 'PUT', entity: 'reloadly', key: 'default', details: { id: 'new-id', secret: 'new-secret' },
    }]);
  });

  it('deletes only after confirmation, and only the chosen row', async () => {
    await render('/');
    await click('Delete Reloadly connection extra');
    expect(sent).toEqual([]);
    await click('Delete connection');
    expect(sent).toEqual([{ method: 'DELETE', entity: 'reloadly', key: 'extra' }]);
    expect(button('Delete Reloadly connection extra')).toBe(undefined);
    expect(button('Delete Reloadly connection default')).toBeDefined();
  });

  it('keeps the dialog open with the reason when a delete fails', async () => {
    await render('/');
    await click('Delete Reloadly connection extra');
    failWith = '{"error":{"message":"Server trouble","code":"internal"}}';
    await click('Delete connection');
    expect(document.body.textContent).toContain('Could not delete. Server trouble');
  });

  it('warns about a link to a name that does not exist, without a form', async () => {
    await render('/connect/reloadly?key=gone');
    expect(document.body.textContent).toContain('named "gone"');
    expect(document.querySelector('form')).toBe(null);
  });

  it('never shows empty sections when loading failed', async () => {
    failWith = 'Bad gateway';
    await render('/');
    expect(document.body.textContent).not.toContain('No Reloadly connections yet');
    failWith = null;
    await click('Retry');
    expect(button('Update Reloadly connection default')).toBeDefined();
  });
});
