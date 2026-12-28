import fetcher from './fetcher';

describe('fetcher', () => {
  const realFetch = global.fetch;
  const options = () => global.fetch.mock.calls[0][1];

  beforeEach(() => { global.fetch = jest.fn(async () => ({ ok: true })); });
  afterEach(() => { global.fetch = realFetch; });

  it('sends the body of a DELETE as JSON', async () => {
    await fetcher({ path: '/x', method: 'DELETE', body: { key: 'k' } });
    expect(options().body).toBe('{"key":"k"}');
    expect(options().headers['Content-Type']).toBe('application/json');
  });

  it('leaves a DELETE without a body alone', async () => {
    await fetcher({ path: '/x', method: 'DELETE' });
    expect(options().body).toBe(undefined);
    expect(options().headers['Content-Type']).toBe(undefined);
  });
});
