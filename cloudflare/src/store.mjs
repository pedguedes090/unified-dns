import { ControlError, desiredConfig, digest } from './control.mjs';
import { validateProfiles } from './profiles.mjs';

// D1 prepared statements; a global lease serializes writes and sync runs.
export class ConfigStore {
  constructor(db, clock = Date.now) { this.db = db; this.clock = clock; }
  async acquire(owner) {
    const now = this.clock();
    const r = await this.db.prepare('UPDATE control_lease SET owner = ?, expires_at = ? WHERE singleton = 1 AND expires_at <= ?').bind(owner, now + 120000, now).run();
    return r.meta.changes === 1;
  }
  async release(owner) { await this.db.prepare("UPDATE control_lease SET owner = '', expires_at = 0 WHERE singleton = 1 AND owner = ?").bind(owner).run(); }
  async withLease(action) {
    if (this.leaseOwner) throw new ControlError('busy', 'Nested configuration operation refused', 409);
    const owner = crypto.randomUUID();
    if (!await this.acquire(owner)) throw new ControlError('busy', 'Another configuration operation is running', 409);
    this.leaseOwner = owner;
    try { return await action(); } finally { this.leaseOwner = null; await this.release(owner); }
  }
  async checkLease(owner = this.leaseOwner) {
    if (!owner) throw new ControlError('lease_lost', 'Configuration lease is not held', 409);
    const now = this.clock();
    const held = await this.db.prepare('SELECT expires_at FROM control_lease WHERE singleton=1 AND owner=? AND expires_at>?').bind(owner, now).first();
    if (!held) throw new ControlError('lease_lost', 'Configuration lease expired or changed', 409);
    // Read to check ownership. Renew only in the final half of the lease,
    // avoiding two D1 row writes per backend call in short operations.
    if (held.expires_at - now > 60000) return;
    const r = await this.db.prepare('UPDATE control_lease SET expires_at = ? WHERE singleton = 1 AND owner = ? AND expires_at > ?').bind(now + 120000, owner, now).run();
    if (r.meta.changes !== 1) throw new ControlError('lease_lost', 'Configuration lease expired or changed', 409);
  }
  guardEngine(engine, { nativeFenced = false } = {}) {
    // Check before every call (also after on the legacy/unfenced path).
    // Production mutations additionally
    // require fenceEngines(), which binds requests to native generation+boot.
    const owner = this.leaseOwner;
    if (!owner) throw new ControlError('lease_lost', 'Configuration lease is not held', 409);
    return Object.fromEntries(Object.entries(engine).map(([name, method]) => [name, typeof method !== 'function' ? method : async (...args) => {
      await this.checkLease(owner);
      const result = await method.apply(engine, args);
      if (!nativeFenced) await this.checkLease(owner);
      return result;
    }]));
  }
  async fenceEngines(engines) {
    const owner = this.leaseOwner;
    await this.checkLease(owner);
    if (!engines?.sift || !engines?.adguard) throw new ControlError('engine_capability', 'Both engines are required for the global mutation barrier', 503);
    const states = {};
    for (const name of ['sift', 'adguard']) {
      const engine = engines[name];
      if (typeof engine.fenceState !== 'function' || typeof engine.claimFence !== 'function') throw new ControlError('engine_capability', 'Native fencing support required', 503);
      states[name] = await this.guardEngine(engine).fenceState();
    }
    const high = Math.max(states.sift.epoch, states.adguard.epoch);
    if (!Number.isSafeInteger(high) || high < 0 || high >= Number.MAX_SAFE_INTEGER) throw new ControlError('fence_exhausted', 'Native fencing generation exhausted', 503);
    // Atomically reserve above durable counter AND both engines' high-water
    // marks, including after restoring an older D1 snapshot.
    const row = await this.db.prepare('UPDATE control_generation SET epoch=MAX(epoch+1,?) WHERE singleton=1 AND epoch<? AND EXISTS (SELECT 1 FROM control_lease WHERE singleton=1 AND owner=? AND expires_at>?) RETURNING epoch').bind(high + 1, Number.MAX_SAFE_INTEGER, owner, this.clock()).first();
    if (!row) { await this.checkLease(owner); throw new ControlError('fence_exhausted', 'Durable fencing generation unavailable', 503); }
    const bound = {};
    for (const name of ['sift', 'adguard']) {
      // Do not expose either adapter until BOTH barriers have acknowledged.
      const adapter = await this.guardEngine(engines[name]).claimFence(row.epoch, states[name].bootId);
      // Native generation+boot fencing rejects delayed dispatches. The next
      // call checks ownership again, and audit checks it atomically before
      // approval. Avoid a redundant post-call D1 query on this proven path.
      bound[name] = this.guardEngine(adapter, { nativeFenced: true });
    }
    await this.checkLease(owner);
    return bound;
  }
  async current() {
    const row = await this.db.prepare('SELECT r.id, r.payload, r.digest, r.created_at FROM config_head h JOIN config_revisions r ON h.revision = r.id WHERE h.singleton = 1').first();
    return row ? { id: row.id, config: JSON.parse(row.payload), digest: row.digest, createdAt: row.created_at } : null;
  }
  // Caller holds lease. expectedId=null explicitly initializes an empty store.
  async save(value, expectedId) {
    await this.checkLease();
    const config = desiredConfig(value), before = await this.current();
    if ((before?.id ?? null) !== expectedId) throw new ControlError('revision', 'Config revision changed', 409);
    const hash = await digest(config);
    if (before?.digest === hash) return before;
    const row = await this.db.prepare('INSERT INTO config_revisions(payload, digest, created_at) VALUES (?, ?, ?) RETURNING id').bind(JSON.stringify(config), hash, this.clock()).first();
    // Atomic CAS also protects against a stalled lease holder waking after expiry.
    const update = await this.db.prepare('UPDATE config_head SET revision = ? WHERE singleton = 1 AND revision IS ? AND EXISTS (SELECT 1 FROM control_lease WHERE singleton=1 AND owner=? AND expires_at>?)').bind(row.id, expectedId, this.leaseOwner, this.clock()).run();
    if (update.meta.changes !== 1) throw new ControlError('revision', 'Config revision changed', 409);
    return await this.current();
  }
  async audit(revision, result) {
    return this.recordRun('sync_runs', 'rules_revision', revision, result);
  }
  async recordRun(table, pointer, revision, result) {
    // table/pointer are internal literals only, never request parameters.
    await this.checkLease();
    const id=crypto.randomUUID(), now=this.clock();
    const statements=[this.db.prepare(`INSERT INTO ${table}(id,revision,state,evidence,created_at) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM control_lease WHERE singleton=1 AND owner=? AND expires_at>?)`).bind(id,revision,result.state,JSON.stringify(result),now,this.leaseOwner,now)];
    if(result.state==='applied')statements.push(this.db.prepare(`UPDATE applied_state SET ${pointer}=? WHERE singleton=1 AND EXISTS (SELECT 1 FROM ${table} WHERE id=?)`).bind(revision,id));
    const results=await this.db.batch(statements);
    if(results[0].meta.changes!==1)throw new ControlError('lease_lost','Configuration lease changed before audit',409);
  }
  async currentProfiles() {
    const row=await this.db.prepare('SELECT r.id, r.payload, r.digest FROM profile_head h JOIN profile_revisions r ON h.revision=r.id WHERE h.singleton=1').first();
    return row?{id:row.id,profiles:JSON.parse(row.payload),digest:row.digest}:null;
  }
  async saveProfiles(value,expectedId) {
    await this.checkLease();
    const profiles=validateProfiles(value),before=await this.currentProfiles();
    if((before?.id??null)!==expectedId)throw new ControlError('revision','Profiles revision changed',409);
    const hash=await digest(profiles);if(before?.digest===hash)return before;
    const row=await this.db.prepare('INSERT INTO profile_revisions(payload,digest,created_at) VALUES(?,?,?) RETURNING id').bind(JSON.stringify(profiles),hash,this.clock()).first();
    const update=await this.db.prepare('UPDATE profile_head SET revision=? WHERE singleton=1 AND revision IS ? AND EXISTS (SELECT 1 FROM control_lease WHERE singleton=1 AND owner=? AND expires_at>?)').bind(row.id,expectedId,this.leaseOwner,this.clock()).run();
    if(update.meta.changes!==1)throw new ControlError('revision','Profiles revision changed',409);
    return await this.currentProfiles();
  }
  async auditProfiles(revision,result) {
    return this.recordRun('profile_runs', 'profiles_revision', revision, result);
  }
  async appliedRules() {
    const row=await this.db.prepare('SELECT r.id,r.payload FROM applied_state s JOIN config_revisions r ON s.rules_revision=r.id WHERE s.singleton=1').first();
    return row?{id:row.id,config:JSON.parse(row.payload)}:null;
  }
  async appliedProfiles() {
    const row=await this.db.prepare('SELECT r.id,r.payload FROM applied_state s JOIN profile_revisions r ON s.profiles_revision=r.id WHERE s.singleton=1').first();
    return row?{id:row.id,profiles:JSON.parse(row.payload)}:null;
  }
}
