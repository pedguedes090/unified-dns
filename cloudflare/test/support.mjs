import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
export function database(filename=':memory:') {
  const sql = new DatabaseSync(filename);
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  return { sql, async batch(statements) {
    sql.exec('BEGIN');
    try {const results=statements.map(s=>s._run());sql.exec('COMMIT');return results;}
    catch(error){sql.exec('ROLLBACK');throw error;}
  }, prepare(query) {
    let params = [];
    const statement = sql.prepare(query);
    const api = {
      bind(...args) { params = args; return api; },
      _run() { const result = statement.run(...params); return { meta: { changes: result.changes } }; },
      async all() { const before=sql.prepare('SELECT total_changes() AS n').get().n;const results=statement.all(...params);const after=sql.prepare('SELECT total_changes() AS n').get().n;return {results,meta:{changes:after-before}}; },
      async run() { return api._run(); },
      async first() { return statement.get(...params) || null; },
    };
    return api;
  } };
}
export function fakeEngines(initial = { sift: ['old-sift'], adguard: ['old-adguard'] }) {
  const state = structuredClone(initial), writes = [], cacheClears = [];
  const engines = Object.fromEntries(Object.keys(state).map(name => [name, fencingEngine({
    async readRules() { return [...state[name]]; },
    async writeRules(rules) { writes.push({ name, rules: [...rules] }); state[name] = [...rules]; },
    async clearCache() { cacheClears.push(name); },
  })]));
  return { state, writes, cacheClears, engines };
}
export function fencingEngine(engine) {
  let epoch=0;const bootId=crypto.randomUUID();
  return {...engine,
    async fenceState(){return {epoch,bootId};},
    async claimFence(next,boot){
      if(boot!==bootId||next<epoch)throw new Error('stale fixture fence');epoch=next;
      return Object.fromEntries(Object.entries(engine).map(([name,method])=>[name,async(...args)=>{
        if(next!==epoch)throw new Error('stale fixture fence');return method(...args);
      }]));
    },
  };
}
export function fencingFetcher(fetcher) {
  const states=new Map();
  return async(url,init)=>{
    const u=new URL(url);if(!states.has(u.origin))states.set(u.origin,{fencing_version:1,epoch:0,bootId:crypto.randomUUID()});
    const state=states.get(u.origin),headers=new Headers(init.headers);
    if(u.pathname==='/control/unified/fence')return Response.json(state);
    const epoch=Number(headers.get('X-Unified-Epoch')),boot=headers.get('X-Unified-Boot-Id');
    if(u.pathname==='/control/unified/fence/claim'){
      if(boot!==state.bootId||!Number.isSafeInteger(epoch)||epoch<1||epoch<state.epoch)return new Response(null,{status:409});
      state.epoch=epoch;return new Response(null,{status:200});
    }
    if((boot!==null||headers.has('X-Unified-Epoch'))&&(boot!==state.bootId||epoch!==state.epoch))return new Response(null,{status:409});
    return fetcher(url,init);
  };
}
export const config = { schemaVersion: 1, commonRules: ['||common.invalid^'], siftRules: ['||sift.invalid^'], adguardRules: ['||agh.invalid^'] };
