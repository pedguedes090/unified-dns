import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { handle } from '../src/index.mjs';
import { config, database, fencingFetcher } from './support.mjs';

const token = 'test-token-long-enough-for-private-admin';
const request = (path, method = 'GET', body, headers = {}) => new Request('https://admin.test' + path, { method,
  headers: { Authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
  body: body === undefined ? undefined : JSON.stringify(body) });
test('Cloudflare refuses DNS data plane regardless of admin auth', async () => {
  for (const path of ['/dns-query', '/dns-query/client']) assert.equal((await handle(request(path), {})).status, 404);
});
test('missing/short/wrong admin secrets deny access before database or engines', async () => {
  for (const secret of [undefined, 'short', 'another-token-that-is-at-least-32-long']) assert.equal((await handle(request('/api/config'), { ADMIN_TOKEN: secret })).status, 401);
  assert.equal((await handle(new Request('https://admin.test/api/config'), { ADMIN_TOKEN: token })).status, 401);
});
test('database required; cross-origin writes rejected; no CORS wildcard', async () => {
  assert.equal((await handle(request('/api/config'), { ADMIN_TOKEN: token })).status, 503);
  const response = await handle(request('/api/config', 'PUT', {}, { Origin: 'https://evil.test' }), { ADMIN_TOKEN: token });
  assert.equal(response.status, 403); assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
});
test('save uses expected revision, strict content type and no-store', async () => {
  const db = database(), env = { ADMIN_TOKEN: token, CONFIG_DB: db };
  let response = await handle(request('/api/config', 'PUT', { config, expectedRevision: null }), env);
  assert.equal(response.status, 200); assert.equal(response.headers.get('Cache-Control'), 'no-store');
  response = await handle(request('/api/config', 'PUT', { config, expectedRevision: null }), env); assert.equal(response.status, 409);
  response = await handle(request('/api/config', 'PUT', {}, { 'Content-Type': 'text/plain' }), env); assert.equal(response.status, 415);
  response = await handle(request('/api/config', 'PUT', { config }), env); assert.equal(response.status, 400);
  assert.equal((await worker.fetch(request('/api/config'), env, { waitUntil() {} })).status, 200);
  db.sql.close();
});
test('uninitialized store cannot preview or overwrite engines', async () => {
  const db = database(), env = { ADMIN_TOKEN: token, CONFIG_DB: db };
  const response = await handle(request('/api/sync/preview'), env);
  assert.equal(response.status, 409); db.sql.close();
});

test('scalar, null and array JSON requests fail closed with 400, not server errors', async () => {
  const db = database(), env = { ADMIN_TOKEN: token, CONFIG_DB: db };
  for (const body of [null, [], 3, 'config', false]) {
    assert.equal((await handle(request('/api/config', 'PUT', body), env)).status, 400);
  }
  db.sql.close();
});

test('HTTP save -> preview -> apply -> audit -> idempotent repeat', async () => {
  const db = database(), states = { 'sift.test': ['first-sift'], 'agh.test': ['first-agh'] }, writes = [];
  const rawFetcher = async (url, init) => {
    url = new URL(url);
    if (init.method === 'GET') return Response.json({ user_rules: states[url.hostname] });
    if (url.pathname === '/control/cache_clear') return new Response(null, { status: 200 });
    const rules = JSON.parse(init.body).rules; states[url.hostname] = rules; writes.push(url.hostname);
    return new Response(null, { status: 200 });
  };
  const fetcher = fencingFetcher(rawFetcher);
  const env = { ENABLE_ENGINE_WRITES:'true', ADMIN_TOKEN: token, CONFIG_DB: db, SIFT_BASE_URL: 'https://sift.test', ADGUARD_BASE_URL: 'https://agh.test',
    SIFT_ADMIN_USER: 'admin', SIFT_ADMIN_PASSWORD: 'sift-secret', ADGUARD_ADMIN_USER: 'admin', ADGUARD_ADMIN_PASSWORD: 'agh-secret' };
  const imported = await (await handle(request('/api/import/preview'), env, fetcher)).json();
  assert.deepEqual(imported.config.siftRules, ['first-sift']); assert.deepEqual(imported.config.adguardRules, ['first-agh']);
  await handle(request('/api/config', 'PUT', { expectedRevision: null, config }), env, fetcher);
  let plan = await (await handle(request('/api/sync/preview'), env, fetcher)).json();
  const apply = async () => handle(request('/api/sync/apply', 'POST', { revision: plan.revision,
    expectedHashes: Object.fromEntries(Object.entries(plan.targets).map(([k, v]) => [k, v.beforeHash])) }), env, fetcher);
  let response = await apply(); assert.equal(response.status, 200); assert.equal((await response.json()).state, 'applied');
  assert.equal(writes.length, 2); assert.deepEqual(states['sift.test'], config.commonRules.concat(config.siftRules));
  plan = await (await handle(request('/api/sync/preview'), env, fetcher)).json();
  response = await apply(); assert.equal(response.status, 200); assert.equal(writes.length, 2);
  assert.equal(db.sql.prepare('SELECT count(*) AS n FROM sync_runs').get().n, 2);
  db.sql.close();
});
test('HTTP apply compensation failure is not reported as successful', async () => {
  const db = database(), states = { 'sift.test': ['old-sift'], 'agh.test': ['old-agh'] };
  const rawFetcher = async (url, init) => {
    url = new URL(url);
    if (init.method === 'GET') return Response.json({ user_rules: states[url.hostname] });
    if (url.hostname === 'agh.test') return new Response('failure', { status: 503 });
    if (url.pathname === '/control/cache_clear') return new Response(null, { status: 200 });
    states[url.hostname] = JSON.parse(init.body).rules; return new Response(null, { status: 200 });
  };
  const fetcher = fencingFetcher(rawFetcher);
  const env = { ENABLE_ENGINE_WRITES:'true', ADMIN_TOKEN: token, CONFIG_DB: db, SIFT_BASE_URL: 'https://sift.test', ADGUARD_BASE_URL: 'https://agh.test',
    SIFT_ADMIN_USER: 'admin', SIFT_ADMIN_PASSWORD: 'secret', ADGUARD_ADMIN_USER: 'admin', ADGUARD_ADMIN_PASSWORD: 'secret' };
  await handle(request('/api/config', 'PUT', { expectedRevision: null, config }), env, fetcher);
  const plan = await (await handle(request('/api/sync/preview'), env, fetcher)).json();
  const response = await handle(request('/api/sync/apply', 'POST', { revision: plan.revision,
    expectedHashes: Object.fromEntries(Object.entries(plan.targets).map(([k, v]) => [k, v.beforeHash])) }), env, fetcher);
  assert.equal(response.status, 502); assert.equal((await response.json()).state, 'partial_failure');
  assert.deepEqual(states['sift.test'], ['old-sift']); assert.deepEqual(states['agh.test'], ['old-agh']);
  db.sql.close();
});
