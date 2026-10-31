import {servePhoneSetup} from './phone-setup.mjs';
import { ControlError, applyRules, makeEngine, preview } from './control.mjs';
import { ConfigStore } from './store.mjs';
import { previewProfiles } from './profiles.mjs';
import { reconcile } from './reconcile.mjs';
import {startProfileJob,stepProfileJob,cancelProfileJob,jobSummary} from './profile-jobs.mjs';
import {meterD1} from './d1-meter.mjs';
import {serveUI} from './ui.mjs';

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
async function authorized(request, token) {
  if (typeof token !== 'string' || token.length < 32) return false;
  const a = new TextEncoder().encode(request.headers.get('Authorization') || ''), b = new TextEncoder().encode(`Bearer ${token}`);
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', a), crypto.subtle.digest('SHA-256', b)]);
  return new Uint8Array(ha).reduce((diff, byte, i) => diff | byte ^ new Uint8Array(hb)[i], 0) === 0;
}
export async function bodyJSON(request, timeoutMs = 5000) {
  if (request.headers.get('Content-Type')?.split(';')[0].trim() !== 'application/json') throw new ControlError('content_type', 'Use application/json', 415);
  const reader = request.body?.getReader(); if (!reader) throw new ControlError('body', 'JSON body required');
  // Bound wall-clock time as well as bytes. A stalled upload must not retain
  // an isolate indefinitely; cancellation itself can also remain unresolved.
  const chunks = []; let length = 0, rejectRead;
  const stopped = new Promise((_, reject) => { rejectRead = reject; });
  const abort = () => rejectRead(new ControlError('body_aborted', 'Request body aborted', 408));
  const timer = setTimeout(() => rejectRead(new ControlError('body_timeout', 'Request body deadline exceeded', 408)), timeoutMs);
  request.signal.addEventListener('abort', abort, { once: true });
  if (request.signal.aborted) abort();
  try { for (;;) { const { done, value } = await Promise.race([reader.read(), stopped]); if (done) break; length += value.length;
    if (length > 300000) throw new ControlError('size', 'Request too large', 413); chunks.push(value); } }
  finally {
    clearTimeout(timer); request.signal.removeEventListener('abort', abort);
    void reader.cancel().catch(() => {});
  }
  const bytes = new Uint8Array(length); let offset = 0; for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  let value;
  try { value = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new ControlError('json', 'Invalid JSON'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ControlError('json_object', 'JSON object required');
  return value;
}
export async function handle(request, env, fetcher = fetch) {
  const phone=servePhoneSetup(request);if(phone)return phone;
  const page=serveUI(request);if(page)return page;
  const context={};
  const response=await handleCore(request,env,fetcher,context);
  if(!context.meter)return response;
  // Decorate only after withLease finally/release has completed; constructing
  // usage headers inside its callback would omit the final release query.
  const headers=new Headers(response.headers);
  for(const [name,value] of Object.entries(context.meter.headers()))headers.set(name,value);
  return new Response(response.body,{status:response.status,statusText:response.statusText,headers});
}
async function handleCore(request,env,fetcher,context) {
  const url = new URL(request.url);
  // Explicitly refuse the data plane, even when an admin token is supplied.
  if (url.pathname === '/dns-query' || url.pathname.startsWith('/dns-query/')) return json({ error: 'DNS queries go directly to Northflank' }, 404);
  if (!url.pathname.startsWith('/api/')) return json({ error: 'Not found' }, 404);
  if (!await authorized(request, env.ADMIN_TOKEN)) return json({ error: 'Unauthorized' }, 401);
  if (request.method !== 'GET' && request.headers.has('Origin') && request.headers.get('Origin') !== url.origin) return json({ error: 'Cross-origin write refused' }, 403);
  if (!env.CONFIG_DB) return json({ error: 'Persistent config store not configured' }, 503);
  if(request.method==='POST'&&(['/api/sync/apply','/api/profiles/apply','/api/reconcile'].includes(url.pathname)||/^\/api\/profile-jobs\/[^/]+\/(step|cancel)$/.test(url.pathname))&&env.ENABLE_ENGINE_WRITES!=='true')return json({error:'Engine writes are disabled until release verification'},503);
  context.meter=meterD1(env.CONFIG_DB);
  const store = new ConfigStore(context.meter.db);
  const siftEngine = () => makeEngine(env.SIFT_BASE_URL, env.SIFT_ADMIN_USER, env.SIFT_ADMIN_PASSWORD, fetcher);
  const engines = () => ({ sift: siftEngine(),
    adguard: makeEngine(env.ADGUARD_BASE_URL, env.ADGUARD_ADMIN_USER, env.ADGUARD_ADMIN_PASSWORD, fetcher) });
  try {
    if(url.pathname==='/api/system'&&request.method==='GET'){
      let dohUrl=null;
      if(env.SIFT_BASE_URL){const u=new URL(env.SIFT_BASE_URL);if(u.protocol==='https:'&&!u.username&&!u.password)dohUrl=u.origin+'/dns-query';}
      return json({name:'Unified DNS',contractVersion:1,dohUrl,limits:{profiles:50,devices:200},
        engineWritesEnabled:env.ENABLE_ENGINE_WRITES==='true',automaticReconcileEnabled:env.ENABLE_RECONCILE==='true',
        note:'Cloudflare is management only. ClientID identifies a profile; it is not a password.'});
    }
    if(url.pathname==='/api/services'&&request.method==='GET')return json({services:await siftEngine().listServices()});
    const jobResponse=job=>json(job,job.state==='manual_review'?409:['applied','rolled_back'].includes(job.state)?200:202);
    if(url.pathname==='/api/profile-jobs/active'&&request.method==='GET')return json(jobSummary(await store.activeJob()));
    const jobRoute=url.pathname.match(/^\/api\/profile-jobs\/([a-f0-9-]{36})(?:\/(step|cancel))?$/);
    if(jobRoute) {
      const [,id,action]=jobRoute;
      if(!action&&request.method==='GET'){
        const job=await store.jobAt(id);if(!job)throw new ControlError('job_missing','Profile job not found',404);return json(jobSummary(job));
      }
      if(action&&request.method==='POST'){
        const body=await bodyJSON(request);
        if(!Number.isSafeInteger(body.expectedVersion)||body.expectedVersion<1)throw new ControlError('job_version','expectedVersion required');
        if(action==='cancel'){
          if(body.confirm!==true)throw new ControlError('confirmation','confirm:true required for profile rollback');
          return jobResponse(await cancelProfileJob(store,id,body.expectedVersion));
        }
        return jobResponse(await stepProfileJob(store,engines(),id,body.expectedVersion));
      }
    }
    if(url.pathname==='/api/applied' && request.method==='GET')return json({rules:await store.appliedRules(),profiles:await store.appliedProfiles()});
    if(url.pathname==='/api/reconcile' && request.method==='POST') {
      const body=await bodyJSON(request);if(body.confirm!==true)throw new ControlError('confirmation','confirm:true is required to restore approved configuration');
      const result=await reconcile(store,engines());return json(result,result.state==='degraded'?502:200);
    }
    if(url.pathname==='/api/profiles' && request.method==='GET')return json(await store.currentProfiles());
    if(url.pathname==='/api/profiles' && request.method==='PUT') {
      const body=await bodyJSON(request);
      if(!Object.hasOwn(body,'expectedRevision')||!Object.hasOwn(body,'profiles'))throw new ControlError('fields','profiles and expectedRevision required');
      return json(await store.withLease(()=>store.saveProfiles(body.profiles,body.expectedRevision)));
    }
    if(url.pathname==='/api/profiles/preview' && request.method==='GET') {
      const current=await store.currentProfiles();if(!current)throw new ControlError('uninitialized','Save canonical profiles first',409);
      return json({revision:current.id,...await previewProfiles(current.profiles,siftEngine())});
    }
    if(url.pathname==='/api/profiles/apply' && request.method==='POST') {
      const body=await bodyJSON(request);
      return jobResponse(await startProfileJob(store,engines(),body.revision,body.expectedHash));
    }
    if (url.pathname === '/api/engines' && request.method === 'GET') {
      const backends = engines();
      const state = await Promise.all(Object.entries(backends).map(async ([name, backend]) => {
        try { return { name, apiReachable: true, ...await backend.status() }; }
        catch(error) {
          return { name, apiReachable: false, errorCode:error instanceof ControlError?error.code:'transport', errorType:error.name,
            ...(Number.isInteger(error.details?.upstreamStatus)?{upstreamStatus:error.details.upstreamStatus}:{}) };
        }
      }));
      return json({ engines: state, note: 'API availability is not DNS health or a load benchmark' });
    }
    if (url.pathname === '/api/import/preview' && request.method === 'GET') {
      const backends = engines();
      const [siftRules, adguardRules] = await Promise.all([backends.sift.readRules(), backends.adguard.readRules()]);
      return json({ config: { schemaVersion: 1, commonRules: [], siftRules, adguardRules },
        note: 'Read-only import; review and save before applying. Existing engine-specific rules are preserved.' });
    }
    if (url.pathname === '/api/config' && request.method === 'GET') return json(await store.current());
    if (url.pathname === '/api/config' && request.method === 'PUT') {
      const body = await bodyJSON(request);
      if (!Object.hasOwn(body, 'expectedRevision') || !Object.hasOwn(body, 'config')) throw new ControlError('fields', 'config and expectedRevision required');
      return json(await store.withLease(() => store.save(body.config, body.expectedRevision)));
    }
    if (url.pathname === '/api/sync/preview' && request.method === 'GET') {
      const current = await store.current(); if (!current) throw new ControlError('uninitialized', 'Import canonical configuration first', 409);
      return json({ revision: current.id, ...await preview(current.config, engines()) });
    }
    if (url.pathname === '/api/sync/apply' && request.method === 'POST') {
      const body = await bodyJSON(request);
      return await store.withLease(async () => {
        await store.assertNoActiveJob();
        const current = await store.current(); if (!current || current.id !== body.revision) throw new ControlError('revision', 'Preview revision is stale', 409);
        const guarded = await store.fenceEngines(engines());
        const result = await applyRules(current.config, body.expectedHashes, guarded);
        await store.audit(current.id, result);
        return json(result, result.state === 'applied' ? 200 : 502);
      });
    }
    return json({ error: 'Not found' }, 404);
  } catch (error) {
    // Never expose fetch errors, upstream URLs, credentials or config contents.
    return json({ error: error instanceof ControlError ? error.message : 'Control operation failed', code: error.code || 'internal' }, error.status || 500);
  }
}
export default {
  fetch(request, env) { return handle(request, env); },
  async scheduled(_event,env) {
    if(env.ENABLE_RECONCILE!=='true')return;
    if(env.ENABLE_ENGINE_WRITES!=='true')throw new ControlError('release_gate','Engine writes are disabled',503);
    if(!env.CONFIG_DB)throw new ControlError('database','Persistent store not configured',503);
    const engines={sift:makeEngine(env.SIFT_BASE_URL,env.SIFT_ADMIN_USER,env.SIFT_ADMIN_PASSWORD),adguard:makeEngine(env.ADGUARD_BASE_URL,env.ADGUARD_ADMIN_USER,env.ADGUARD_ADMIN_PASSWORD)};
    const result=await reconcile(new ConfigStore(env.CONFIG_DB),engines);
    if(result.state==='degraded')throw new ControlError('reconcile','Restoration incomplete',502);
  },
};
