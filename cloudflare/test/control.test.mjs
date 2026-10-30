import test from 'node:test';
import assert from 'node:assert/strict';
import { applyRules, desiredConfig, digest, effectiveRules, makeEngine, normalizeRules, preview } from '../src/control.mjs';
import { config, fakeEngines } from './support.mjs';

const hashes = async state => ({ sift: await digest(state.sift), adguard: await digest(state.adguard) });
test('stable normalization; preserve engine-specific complementary rules', () => {
  assert.deepEqual(normalizeRules([' a ', 'a', '', '!comment']), ['a', '!comment']);
  assert.deepEqual(effectiveRules(config, 'sift'), ['||common.invalid^', '||sift.invalid^']);
  assert.deepEqual(effectiveRules(config, 'adguard'), ['||common.invalid^', '||agh.invalid^']);
});
test('reject missing arrays, unsupported settings and malformed rules', () => {
  for (const value of [{ schemaVersion: 1 }, { ...config, upstream: 'loop' }, { ...config, schemaVersion: 2 }, { ...config, siftRules: [3] }, { ...config, commonRules: ['x\ny'] }, { ...config, commonRules: ['x\0y'] }]) assert.throws(() => desiredConfig(value));
  assert.throws(() => normalizeRules(['x'.repeat(4097)]));
  assert.throws(() => normalizeRules(Array(5001).fill('a')));
  assert.throws(() => desiredConfig({ ...config, commonRules: Array.from({ length: 3000 }, (_, n) => `a${n}`), siftRules: Array.from({ length: 3000 }, (_, n) => `b${n}`) }));
});
test('preview is read-only and computes exact drift hashes', async () => {
  const f = fakeEngines(), r = await preview(config, f.engines);
  assert.equal(f.writes.length, 0); assert.equal(r.targets.sift.beforeHash, await digest(f.state.sift));
  assert.deepEqual(r.targets.adguard.removals, ['old-adguard']);
});
test('both targets read back; repeated apply produces zero extra writes', async () => {
  const f = fakeEngines();
  assert.equal((await applyRules(config, await hashes(f.state), f.engines)).state, 'applied');
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.cacheClears, ['adguard', 'sift']);
  assert.equal((await applyRules(config, await hashes(f.state), f.engines)).state, 'applied');
  assert.equal(f.writes.length, 2);
  assert.deepEqual(f.cacheClears, ['adguard', 'sift']);
});
test('refuse stale preview before making any changes', async () => {
  const f = fakeEngines(), expected = await hashes(f.state); f.state.adguard.push('external');
  await assert.rejects(applyRules(config, expected, f.engines), { code: 'drift' });
  assert.equal(f.writes.length, 0);
});
test('second engine failure compensates first engine', async () => {
  const f = fakeEngines(), before = structuredClone(f.state);
  f.engines.adguard.writeRules = async () => { throw new Error('offline'); };
  const result = await applyRules(config, await hashes(f.state), f.engines);
  assert.equal(result.state, 'rolled_back'); assert.deepEqual(f.state, before);
});
test('ambiguous POST timeout after remote commit restores both engines', async () => {
  const f = fakeEngines(), before = structuredClone(f.state); let once = true;
  const write = f.engines.adguard.writeRules;
  f.engines.adguard.writeRules = async rules => { await write(rules); if (once) { once = false; throw new Error('timeout'); } };
  const result = await applyRules(config, await hashes(f.state), f.engines);
  assert.equal(result.state, 'rolled_back'); assert.deepEqual(f.state, before);
});
test('never overwrite an unrelated concurrent edit during compensation', async () => {
  const f = fakeEngines();
  f.engines.adguard.writeRules = async () => { f.state.sift = ['external-edit']; throw new Error('failed'); };
  const result = await applyRules(config, await hashes(f.state), f.engines);
  assert.equal(result.state, 'partial_failure'); assert.deepEqual(f.state.sift, ['external-edit']);
});
test('failed rollback is explicitly partial failure', async () => {
  const f = fakeEngines(), write = f.engines.sift.writeRules; let written = false;
  f.engines.sift.writeRules = async rules => { if (written) throw new Error('rollback offline'); written = true; await write(rules); };
  f.engines.adguard.writeRules = async () => { throw new Error('offline'); };
  assert.equal((await applyRules(config, await hashes(f.state), f.engines)).state, 'partial_failure');
});
test('cache invalidation failure cannot be announced as a successful sync', async () => {
  const f = fakeEngines(), original = structuredClone(f.state);
  f.engines.adguard.clearCache = async () => { throw new Error('cache unavailable'); };
  const result = await applyRules(config, await hashes(f.state), f.engines);
  assert.equal(result.state, 'partial_failure'); assert.deepEqual(f.state, original);
  assert.ok(result.cacheRollback.some(x => x.state === 'manual_review_required'));
});
test('configured origins cannot inject credentials, redirects, query or HTTP', () => {
  for (const base of ['http://engine.test', 'https://user:pw@engine.test', 'https://engine.test/a', 'https://engine.test?x=1']) assert.throws(() => makeEngine(base, 'admin', 'secret'));
});
test('adapter uses authenticated bounded POST and literal complete rules', async () => {
  const calls = [];
  const engine = makeEngine('https://engine.test', 'admin', 'secret', async (url, init) => {
    calls.push({ url: String(url), init });
    return init.method === 'GET' ? Response.json({ user_rules: [' a '] }) : new Response(null, { status: 200 });
  });
  assert.deepEqual(await engine.readRules(), [' a ']); await engine.writeRules([]);
  assert.equal(calls[1].init.body, '{"rules":[]}'); assert.equal(calls[1].init.redirect, 'manual');
  assert.equal(calls[1].url, 'https://engine.test/control/filtering/set_rules');
  assert.ok(calls[1].init.headers.Authorization.startsWith('Basic '));
});
test('adapter aborts requests at its deadline', async () => {
  const engine = makeEngine('https://engine.test', 'admin', 'secret', (_, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))), 10);
  await assert.rejects(engine.readRules(), /aborted/);
});
test('redirects are refused without forwarding credentials to a second origin',async()=>{
  let calls=0;const engine=makeEngine('https://engine.test','admin','secret',async(_url,init)=>{
    calls++;assert.equal(init.redirect,'manual');return new Response(null,{status:302,headers:{Location:'https://other-origin.test'}});
  });
  await assert.rejects(engine.readRules(),{code:'engine_http'});assert.equal(calls,1);
});
