// Control plane only. No DNS query forwarding, DNS logs, or data-path traffic.
export class ControlError extends Error {
  constructor(code, message, status = 400, details) {
    super(message); this.code = code; this.status = status; this.details = details;
  }
}
const encoder = new TextEncoder();
const names = ['sift', 'adguard'];
export function normalizeRules(value) {
  if (!Array.isArray(value) || value.length > 5000) throw new ControlError('rules', 'Expected at most 5000 rules');
  const out = [], seen = new Set();
  for (const raw of value) {
    if (typeof raw !== 'string' || raw.length > 4096 || /[\r\n\0]/u.test(raw)) throw new ControlError('rule', 'Invalid rule');
    const rule = raw.trim();
    if (rule && !seen.has(rule)) { seen.add(rule); out.push(rule); }
  }
  if (encoder.encode(JSON.stringify(out)).byteLength > 262144) throw new ControlError('size', 'Rules exceed 256 KiB');
  return out;
}
export function desiredConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.schemaVersion !== 1) throw new ControlError('schema', 'schemaVersion must be 1');
  const keys = ['schemaVersion', 'commonRules', 'siftRules', 'adguardRules'];
  if (Object.keys(value).some(k => !keys.includes(k)) || keys.some(k => !Object.hasOwn(value, k))) throw new ControlError('fields', 'Supply exactly the version and three rule arrays');
  const result = { schemaVersion: 1, commonRules: normalizeRules(value.commonRules), siftRules: normalizeRules(value.siftRules), adguardRules: normalizeRules(value.adguardRules) };
  if (encoder.encode(JSON.stringify(result)).byteLength > 262144) throw new ControlError('size', 'Config exceeds 256 KiB');
  effectiveRules(result, 'sift'); effectiveRules(result, 'adguard');
  return result;
}
export const effectiveRules = (config, name) => normalizeRules([...config.commonRules, ...config[name === 'sift' ? 'siftRules' : 'adguardRules']]);
export async function digest(value) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(value))))].map(x => x.toString(16).padStart(2, '0')).join('');
}
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export async function preview(config, engines) {
  const validated = desiredConfig(config), targets = {};
  for (const name of names) {
    const before = await engines[name].readRules(), after = effectiveRules(validated, name);
    const oldSet = new Set(before), newSet = new Set(after);
    targets[name] = { beforeHash: await digest(before), afterHash: await digest(after),
      additions: after.filter(x => !oldSet.has(x)), removals: before.filter(x => !newSet.has(x)), unchanged: equal(before, after) };
  }
  return { configHash: await digest(validated), targets };
}
// Caller must hold the global configuration lease while applying.
// Compensating rollback is not a distributed atomic transaction.
export async function applyRules(config, expectedHashes, engines) {
  const validated = desiredConfig(config), before = {}, after = {}, attempted = [], changes = [];
  for (const name of names) {
    before[name] = await engines[name].readRules(); after[name] = effectiveRules(validated, name);
    if (typeof engines[name].clearCache !== 'function') throw new ControlError('engine_capability', 'Engine cache invalidation is required', 503);
    if (!expectedHashes?.[name] || await digest(before[name]) !== expectedHashes[name]) throw new ControlError('drift', 'Rules changed since preview', 409);
  }
  try {
    for (const name of names) {
      if (equal(before[name], after[name])) { changes.push({ engine: name, state: 'unchanged' }); continue; }
      // Narrow the race with edits made through the resolver's original UI.
      if (!equal(await engines[name].readRules(), before[name])) throw new ControlError('drift', 'Concurrent engine edit', 409);
      attempted.push(name); // A timed-out POST may still have committed remotely.
      await engines[name].writeRules(after[name]);
      if (!equal(await engines[name].readRules(), after[name])) throw new ControlError('readback', 'Rule verification failed', 502);
      changes.push({ engine: name, state: 'updated' });
    }
    // Clear the downstream engine first, then the front cache. Otherwise Sift
    // can keep an answer allowed before an AGH-only rule update until its TTL.
    if (attempted.length) for (const name of ['adguard', 'sift']) await engines[name].clearCache();
    return { state: 'applied', changes, cachesCleared: attempted.length > 0 };
  } catch (error) {
    const rollback = [];
    for (const name of attempted.reverse()) {
      try {
        const now = await engines[name].readRules();
        if (equal(now, before[name])) { rollback.push({ engine: name, state: 'already_original' }); continue; }
        if (!equal(now, after[name])) { rollback.push({ engine: name, state: 'manual_review_required' }); continue; }
        await engines[name].writeRules(before[name]);
        rollback.push({ engine: name, state: equal(await engines[name].readRules(), before[name]) ? 'restored' : 'manual_review_required' });
      } catch { rollback.push({ engine: name, state: 'manual_review_required' }); }
    }
    const cacheRollback = [];
    if (attempted.length) for (const name of ['adguard', 'sift']) {
      try { await engines[name].clearCache(); cacheRollback.push({ engine: name, state: 'cleared' }); }
      catch { cacheRollback.push({ engine: name, state: 'manual_review_required' }); }
    }
    return { state: [...rollback, ...cacheRollback].some(x => x.state === 'manual_review_required') ? 'partial_failure' : 'rolled_back',
      errorCode: error instanceof ControlError ? error.code : 'engine_error', changes, rollback, cacheRollback };
  }
}

export function makeEngine(base, username, password, fetcher = fetch, timeoutMs = 5000) {
  const url = new URL(base);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new ControlError('origin', 'Engine origin must be HTTPS without path or credentials');
  if (!username || !password) throw new ControlError('credentials', 'Engine credentials missing', 503);
  const basic = btoa([...encoder.encode(`${username}:${password}`)].map(x => String.fromCharCode(x)).join(''));
  async function call(path, body, fence) {
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const response = await fetcher(new URL(`/control/${path}`, url), { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Basic ${basic}`, Accept: 'application/json', 'User-Agent': 'UnifiedDNS-Control/1.0', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(fence ? { 'X-Unified-Epoch': String(fence.epoch), 'X-Unified-Boot-Id': fence.bootId } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body), signal: abort.signal, redirect: 'manual' });
      if (!response.ok) throw new ControlError('engine_http', `Engine request failed (${response.status})`, 502, { upstreamStatus: response.status });
      if (body !== undefined) { await response.body?.cancel(); return; }
      const reader = response.body.getReader(), chunks = []; let bytes = 0;
      try {
        for (;;) { const { done, value } = await reader.read(); if (done) break; bytes += value.length;
          if (bytes > 2097152) throw new ControlError('engine_size', 'Engine response exceeds 2 MiB', 502); chunks.push(value); }
      } finally { await reader.cancel(); }
      const data = new Uint8Array(bytes); let offset = 0; for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
      return JSON.parse(new TextDecoder().decode(data));
    } finally { clearTimeout(timer); }
  }
  function adapter(fence) {
    const query = (path, body) => call(path, body, fence);
    return {
    async status() { const result = await query('status'); return {
      version: typeof result.version === 'string' ? result.version : null,
      running: result.running === true, protectionEnabled: result.protection_enabled === true,
    }; },
    async readRules() { const result = await query('filtering/status');
      if (!Array.isArray(result.user_rules)) throw new ControlError('engine_schema', 'Engine did not return user_rules', 502);
      // Do not normalize away external edits: snapshots must preserve literal rules.
      if (result.user_rules.some(x => typeof x !== 'string')) throw new ControlError('engine_schema', 'Invalid engine rules', 502);
      return result.user_rules; },
    writeRules: rules => query('filtering/set_rules', { rules }),
    clearCache: () => query('cache_clear', {}),
    async readClients() { const result = await query('clients');
      if (result.clients === null) return [];
      if (!Array.isArray(result.clients)) throw new ControlError('engine_schema', 'Engine did not return clients', 502);
      return result.clients; },
    addClient: client => query('clients/add', client),
    updateClient: (name, data) => query('clients/update', { name, data }),
    deleteClient: name => query('clients/delete', { name }),
    async listServices() { const result=await query('blocked_services/services');
      if(!Array.isArray(result)||result.some(s=>typeof s!=='string'))throw new ControlError('engine_schema','Invalid blocked-service catalogue',502);
      return result; },
    };
  }
  return { ...adapter(),
    async fenceState() {
      const state = await call('unified/fence');
      if (!state || state.fencing_version !== 1 || !Number.isSafeInteger(state.epoch) || state.epoch < 0 || typeof state.bootId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(state.bootId)) throw new ControlError('engine_capability', 'Invalid native fencing state', 503);
      return { epoch: state.epoch, bootId: state.bootId };
    },
    async claimFence(epoch, bootId) {
      if (!Number.isSafeInteger(epoch) || epoch < 1 || typeof bootId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(bootId)) throw new ControlError('fence', 'Invalid fencing claim');
      const fence = Object.freeze({ epoch, bootId });
      await call('unified/fence/claim', {}, fence);
      return adapter(fence);
    },
  };
}
