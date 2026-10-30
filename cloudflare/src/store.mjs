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
    const owner = crypto.randomUUID();
    if (!await this.acquire(owner)) throw new ControlError('busy', 'Another configuration operation is running', 409);
    try { return await action(); } finally { await this.release(owner); }
  }
  async current() {
    const row = await this.db.prepare('SELECT r.id, r.payload, r.digest, r.created_at FROM config_head h JOIN config_revisions r ON h.revision = r.id WHERE h.singleton = 1').first();
    return row ? { id: row.id, config: JSON.parse(row.payload), digest: row.digest, createdAt: row.created_at } : null;
  }
  // Caller holds lease. expectedId=null explicitly initializes an empty store.
  async save(value, expectedId) {
    const config = desiredConfig(value), before = await this.current();
    if ((before?.id ?? null) !== expectedId) throw new ControlError('revision', 'Config revision changed', 409);
    const hash = await digest(config);
    if (before?.digest === hash) return before;
    const row = await this.db.prepare('INSERT INTO config_revisions(payload, digest, created_at) VALUES (?, ?, ?) RETURNING id').bind(JSON.stringify(config), hash, this.clock()).first();
    // Atomic CAS also protects against a stalled lease holder waking after expiry.
    const update = await this.db.prepare('UPDATE config_head SET revision = ? WHERE singleton = 1 AND revision IS ?').bind(row.id, expectedId).run();
    if (update.meta.changes !== 1) throw new ControlError('revision', 'Config revision changed', 409);
    return await this.current();
  }
  async audit(revision, result) {
    const statements=[this.db.prepare('INSERT INTO sync_runs(id, revision, state, evidence, created_at) VALUES (?, ?, ?, ?, ?)').bind(crypto.randomUUID(), revision, result.state, JSON.stringify(result), this.clock())];
    if(result.state==='applied')statements.push(this.db.prepare('UPDATE applied_state SET rules_revision=? WHERE singleton=1').bind(revision));
    await this.db.batch(statements);
  }
  async currentProfiles() {
    const row=await this.db.prepare('SELECT r.id, r.payload, r.digest FROM profile_head h JOIN profile_revisions r ON h.revision=r.id WHERE h.singleton=1').first();
    return row?{id:row.id,profiles:JSON.parse(row.payload),digest:row.digest}:null;
  }
  async saveProfiles(value,expectedId) {
    const profiles=validateProfiles(value),before=await this.currentProfiles();
    if((before?.id??null)!==expectedId)throw new ControlError('revision','Profiles revision changed',409);
    const hash=await digest(profiles);if(before?.digest===hash)return before;
    const row=await this.db.prepare('INSERT INTO profile_revisions(payload,digest,created_at) VALUES(?,?,?) RETURNING id').bind(JSON.stringify(profiles),hash,this.clock()).first();
    const update=await this.db.prepare('UPDATE profile_head SET revision=? WHERE singleton=1 AND revision IS ?').bind(row.id,expectedId).run();
    if(update.meta.changes!==1)throw new ControlError('revision','Profiles revision changed',409);
    return await this.currentProfiles();
  }
  async auditProfiles(revision,result) {
    const statements=[this.db.prepare('INSERT INTO profile_runs(id,revision,state,evidence,created_at) VALUES(?,?,?,?,?)').bind(crypto.randomUUID(),revision,result.state,JSON.stringify(result),this.clock())];
    if(result.state==='applied')statements.push(this.db.prepare('UPDATE applied_state SET profiles_revision=? WHERE singleton=1').bind(revision));
    await this.db.batch(statements);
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
