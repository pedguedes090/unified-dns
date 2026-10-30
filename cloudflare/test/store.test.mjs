import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfigStore } from '../src/store.mjs';
import { config, database } from './support.mjs';

test('SQL schema, initial state, save, persistent revisions and idempotence', async () => {
  const db = database(), store = new ConfigStore(db);
  assert.equal(await store.current(), null);
  const saved = await store.withLease(() => store.save(config, null));
  assert.equal(saved.id, 1); assert.deepEqual(saved.config, config);
  assert.equal((await store.withLease(() => store.save(config, 1))).id, 1);
  const next = await store.withLease(() => store.save({ ...config, siftRules: ['next'] }, 1));
  assert.equal(next.id, 2);
  assert.equal(db.sql.prepare('SELECT count(*) AS n FROM config_revisions').get().n, 2);
  assert.deepEqual((await new ConfigStore(db).current()).config.siftRules, ['next']);
  db.sql.close();
});
test('optimistic concurrency rejects stale writers', async () => {
  const db = database(), store = new ConfigStore(db);
  await store.withLease(() => store.save(config, null));
  await assert.rejects(store.withLease(() => store.save(config, null)), { code: 'revision' });
  db.sql.close();
});
test('lease contention, expiry, and old owner cannot release new lease', async () => {
  const db = database(); let now = 1000; const store = new ConfigStore(db, () => now);
  assert.equal(await store.acquire('first'), true); assert.equal(await store.acquire('second'), false);
  await assert.rejects(store.withLease(async () => {}), { code: 'busy' });
  now += 120001; assert.equal(await store.acquire('second'), true);
  await store.release('first'); assert.equal(await store.acquire('third'), false);
  await store.release('second'); assert.equal(await store.acquire('third'), true);
  db.sql.close();
});
test('lease released after error; audit records only explicit result', async () => {
  const db = database(), store = new ConfigStore(db);
  await assert.rejects(store.withLease(async () => { throw new Error('failed'); }));
  const saved = await store.withLease(() => store.save(config, null));
  await store.withLease(()=>store.audit(saved.id, { state: 'applied', changes: [] }));
  assert.equal(db.sql.prepare('SELECT state FROM sync_runs').get().state, 'applied');
  db.sql.close();
});
