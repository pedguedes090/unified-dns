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
      async run() { return api._run(); },
      async first() { return statement.get(...params) || null; },
    };
    return api;
  } };
}
export function fakeEngines(initial = { sift: ['old-sift'], adguard: ['old-adguard'] }) {
  const state = structuredClone(initial), writes = [], cacheClears = [];
  const engines = Object.fromEntries(Object.keys(state).map(name => [name, {
    async readRules() { return [...state[name]]; },
    async writeRules(rules) { writes.push({ name, rules: [...rules] }); state[name] = [...rules]; },
    async clearCache() { cacheClears.push(name); },
  }]));
  return { state, writes, cacheClears, engines };
}
export const config = { schemaVersion: 1, commonRules: ['||common.invalid^'], siftRules: ['||sift.invalid^'], adguardRules: ['||agh.invalid^'] };
