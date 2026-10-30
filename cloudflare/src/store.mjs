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
    await this.pruneHistory();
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
    await this.pruneHistory();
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
    await this.pruneHistory();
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
  jobRow(row) { return row ? {...row,payload:JSON.parse(row.payload)} : null; }
  async activeJob() {
    return this.jobRow(await this.db.prepare('SELECT j.* FROM profile_job_head h JOIN profile_jobs j ON h.job=j.id WHERE h.singleton=1').first());
  }
  async jobAt(id) { return this.jobRow(await this.db.prepare('SELECT * FROM profile_jobs WHERE id=?').bind(id).first()); }
  async assertNoActiveJob() {
    if(await this.activeJob())throw new ControlError('profile_job_active','Finish or roll back the active profile job first',409);
  }
  jobPayload(payload,max=1500000) {
    const text=JSON.stringify(payload);
    if(new TextEncoder().encode(text).length>max)throw new ControlError('job_size','Profile checkpoint exceeds storage safety limit',413);
    return text;
  }
  async createJob(revision,payload) {
    await this.checkLease();await this.assertNoActiveJob();
    await this.pruneHistory();
    const id=crypto.randomUUID(),now=this.clock(),text=this.jobPayload(payload,500000);
    const results=await this.db.batch([
      this.db.prepare("INSERT INTO profile_jobs(id,revision,state,version,payload,created_at,updated_at) SELECT ?,?,'applying',1,?,?,? WHERE EXISTS (SELECT 1 FROM profile_job_head WHERE singleton=1 AND job IS NULL) AND EXISTS (SELECT 1 FROM control_lease WHERE singleton=1 AND owner=? AND expires_at>?)").bind(id,revision,text,now,now,this.leaseOwner,now),
      this.db.prepare('UPDATE profile_job_head SET job=? WHERE singleton=1 AND job IS NULL AND EXISTS (SELECT 1 FROM profile_jobs WHERE id=?)').bind(id,id),
    ]);
    if(results[0].meta.changes!==1||results[1].meta.changes!==1)throw new ControlError('lease_lost','Profile job creation lost ownership',409);
    return await this.jobAt(id);
  }
  async saveJob(job,state,payload) {
    await this.checkLease();
    const row=await this.db.prepare('UPDATE profile_jobs SET state=?,payload=?,version=version+1,updated_at=? WHERE id=? AND version=? AND EXISTS (SELECT 1 FROM profile_job_head WHERE singleton=1 AND job=?) AND EXISTS (SELECT 1 FROM control_lease WHERE singleton=1 AND owner=? AND expires_at>?) RETURNING *').bind(state,this.jobPayload(payload),this.clock(),job.id,job.version,job.id,this.leaseOwner,this.clock()).first();
    if(!row)throw new ControlError('job_conflict','Profile job checkpoint changed',409);
    return this.jobRow(row);
  }
  async finishJob(job,state) {
    await this.checkLease();const now=this.clock(),run=crypto.randomUUID();
    await this.pruneHistory();
    const evidence={state,jobId:job.id,changes:job.payload.actions.map(a=>({name:a.name,type:a.type})),cachesCleared:job.payload.actions.length>0};
    const statements=[
      this.db.prepare('UPDATE profile_jobs SET state=?,finish_token=?,version=version+1,updated_at=? WHERE id=? AND version=? AND EXISTS (SELECT 1 FROM profile_job_head WHERE singleton=1 AND job=?) AND EXISTS (SELECT 1 FROM control_lease WHERE singleton=1 AND owner=? AND expires_at>?)').bind(state,run,now,job.id,job.version,job.id,this.leaseOwner,now),
      this.db.prepare('INSERT INTO profile_runs(id,revision,state,evidence,created_at) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM profile_jobs WHERE id=? AND version=? AND state=? AND finish_token=?)').bind(run,job.revision,state,JSON.stringify(evidence),now,job.id,job.version+1,state,run),
    ];
    if(state==='applied')statements.push(this.db.prepare('UPDATE applied_state SET profiles_revision=? WHERE singleton=1 AND EXISTS (SELECT 1 FROM profile_runs WHERE id=?)').bind(job.revision,run));
    statements.push(this.db.prepare('UPDATE profile_job_head SET job=NULL WHERE singleton=1 AND job=? AND EXISTS (SELECT 1 FROM profile_runs WHERE id=?)').bind(job.id,run));
    const results=await this.db.batch(statements);
    if(results[0].meta.changes!==1)throw new ControlError('job_conflict','Profile job completion changed',409);
    return {...job,state,version:job.version+1};
  }
  async pruneHistory() {
    // One D1 batch, bounded deletes and indexed history order. Preserve every
    // draft/applied pointer and all revisions referenced by retained evidence.
    const owner=this.leaseOwner,now=this.clock();
    if(!owner)throw new ControlError('lease_lost','Configuration lease is not held',409);
    const held='EXISTS (SELECT 1 FROM control_lease WHERE singleton=1 AND owner=? AND expires_at>?)';
    await this.db.batch([
      this.db.prepare(`DELETE FROM sync_runs WHERE ${held} AND id IN (SELECT id FROM sync_runs ORDER BY created_at DESC,id DESC LIMIT 20 OFFSET 100)`).bind(owner,now),
      this.db.prepare(`DELETE FROM profile_runs WHERE ${held} AND id IN (SELECT id FROM profile_runs ORDER BY created_at DESC,id DESC LIMIT 20 OFFSET 100)`).bind(owner,now),
      this.db.prepare(`DELETE FROM profile_jobs WHERE ${held} AND id IN (SELECT id FROM profile_jobs WHERE id!=COALESCE((SELECT job FROM profile_job_head WHERE singleton=1),'') ORDER BY created_at DESC,id DESC LIMIT 20 OFFSET 10)`).bind(owner,now),
      this.db.prepare(`DELETE FROM config_revisions WHERE ${held} AND id IN (SELECT r.id FROM config_revisions r WHERE r.id!=COALESCE((SELECT revision FROM config_head WHERE singleton=1),-1) AND r.id!=COALESCE((SELECT rules_revision FROM applied_state WHERE singleton=1),-1) AND NOT EXISTS (SELECT 1 FROM sync_runs s WHERE s.revision=r.id) ORDER BY r.id DESC LIMIT 10 OFFSET 20)`).bind(owner,now),
      this.db.prepare(`DELETE FROM profile_revisions WHERE ${held} AND id IN (SELECT r.id FROM profile_revisions r WHERE r.id!=COALESCE((SELECT revision FROM profile_head WHERE singleton=1),-1) AND r.id!=COALESCE((SELECT profiles_revision FROM applied_state WHERE singleton=1),-1) AND NOT EXISTS (SELECT 1 FROM profile_runs s WHERE s.revision=r.id) AND NOT EXISTS (SELECT 1 FROM profile_jobs j WHERE j.revision=r.id) ORDER BY r.id DESC LIMIT 10 OFFSET 20)`).bind(owner,now),
    ]);
  }
}
