import assert from 'node:assert/strict';
import test from 'node:test';
import worker from '../worker.js';

for (const path of ['/v2/search?name=test&limit=100', '/v2/profile?identifier=123']) {
  test(`GET /api${path} forwards the query, response and CORS headers`, async t => {
    const upstream = t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ result: 'ok' })
    );
    const request = new Request(`https://example.org/api${path}`);
    const response = await worker.fetch(request, {}, {});

    assert.equal(upstream.mock.calls[0].arguments[0], `https://api.battlefield6tracker.com${path}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    assert.deepEqual(await response.json(), { result: 'ok' });
  });

  test(`local relay only forwards public parameters for ${path}`, async t => {
    const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
    const request = new Request(`http://127.0.0.1:8787/api${path}&private=ignored`, {
      headers: { 'X-Admin-Password': 'private', Cookie: 'private' },
    });
    const env = { LOCAL_TRACKER_RELAY: 'https://relay.example.org/' };
    assert.equal((await worker.fetch(request, env, {})).status, 200);
    const [url, options] = upstream.mock.calls[0].arguments;
    assert.equal(url, `https://relay.example.org/api${path}`);
    const headers = new Headers(options.headers);
    assert.equal(headers.has('X-Admin-Password'), false);
    assert.equal(headers.has('Cookie'), false);
  });
}
