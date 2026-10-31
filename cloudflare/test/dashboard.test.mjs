import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {handle} from '../src/index.mjs';
import {assets,html} from '../src/ui-assets.mjs';
import {AdminAPI,domainRule,lines,usageFrom,scopeTabIndex,deviceDohUrl} from '../ui/app.js';

test('scope tabs wrap with arrows, Home and End',()=>{
  assert.equal(scopeTabIndex('ArrowRight',2,3),0);assert.equal(scopeTabIndex('ArrowLeft',0,3),2);
  assert.equal(scopeTabIndex('Home',2,3),0);assert.equal(scopeTabIndex('End',0,3),2);assert.equal(scopeTabIndex('Tab',0,3),null);
});
test('device DoH links cannot target control plane or carry credentials',()=>{
  assert.equal(deviceDohUrl('https://dns.test/dns-query','iphone-1','https://admin.test'),'https://dns.test/dns-query/iphone-1');
  for(const base of ['http://dns.test/dns-query','https://user:pass@dns.test/dns-query','https://dns.test/dns-query?x=1','https://admin.test/dns-query'])assert.equal(deviceDohUrl(base,'iphone-1','https://admin.test'),'');
  for(const id of ['bad/id','UPPER','-start','end-','a'.repeat(64)])assert.equal(deviceDohUrl('https://dns.test/dns-query',id),'');
});

test('Apple setup download is DNS-only, removable, and never accesses D1',async()=>{
  const env={};Object.defineProperty(env,'CONFIG_DB',{get(){throw new Error('Profile must not access D1');}});
  const url='https://admin.test/setup/unified-dns.mobileconfig';
  const r=await handle(new Request(url),env);assert.equal(r.status,200);
  assert.equal(r.headers.get('Content-Type'),'application/x-apple-aspen-config');
  assert.match(r.headers.get('Content-Disposition'),/attachment/);
  const xml=await r.text();assert.match(xml,/com\.apple\.dnsSettings\.managed/);
  assert.match(xml,/https:\/\/doh--sift--565psgvwmpxj\.code\.run\/dns-query/);
  assert.doesNotMatch(xml,/com\.apple\.(?:mdm|security)|PayloadCertificateUUID|ServerAddresses/);
  assert.match(xml,/<key>PayloadRemovalDisallowed<\/key>\s*<false\/>/);
  assert.equal((await handle(new Request(url,{method:'POST'}),env)).status,405);
  assert.equal((await handle(new Request(url,{method:'HEAD'}),env)).status,200);
});

test('public UI never accesses D1 or exposes runtime secrets; API auth stays intact',async()=>{
  const env={};Object.defineProperty(env,'CONFIG_DB',{get(){throw new Error('UI must not access D1');}});
  const r=await handle(new Request('https://admin.test/'),env);assert.equal(r.status,200);const body=await r.text();
  assert.match(body,/<html lang="vi">/);assert.match(body,/type="password"/);assert.match(body,/id="workspace" hidden/);assert.ok(!body.includes('Bearer '));
  assert.equal(r.headers.get('Cache-Control'),'no-store');assert.match(r.headers.get('Content-Security-Policy'),/connect-src 'self'/);assert.match(r.headers.get('Content-Security-Policy'),/form-action 'none'/);
  assert.equal((await handle(new Request('https://admin.test/api/config'),env)).status,401);assert.equal((await handle(new Request('https://admin.test/dns-query'),env)).status,404);
});

test('hashed assets reconstruct their bytes; CSP is self-only and no runtime font CDN',async()=>{
  for(const [url,asset] of Object.entries(assets)){
    const r=await handle(new Request('https://admin.test'+url),{});assert.equal(r.status,200);const bytes=new Uint8Array(await r.arrayBuffer());
    assert.equal(createHash('sha256').update(bytes).digest('hex'),asset.hash);
    assert.match(r.headers.get('Cache-Control'),/immutable/);assert.equal((await handle(new Request('https://admin.test'+url,{method:'HEAD'}),{})).status,200);
    assert.equal((await handle(new Request('https://admin.test'+url,{headers:{'If-None-Match':'"'+asset.hash+'"'}}),{})).status,304);
    if(asset.type.startsWith('text/css'))assert.ok(!asset.body.includes('fonts.gstatic.com'));
  }
  assert.equal((await handle(new Request('https://admin.test/',{method:'POST',body:'token=fixture'}),{})).status,405);
  assert.equal((await handle(new Request('https://admin.test/assets/../../.secrets/admin.json'),{})).status,404);
  assert.ok(!html.includes('{{'));
});

test('domain helper produces supported block syntax without accepting URLs or IPs',()=>{
  assert.equal(domainRule(' Example.COM. '),'||example.com^');assert.equal(domainRule('bücher.example'),'||xn--bcher-kva.example^');
  for(const s of ['https://example.com','user@example.com','example.com/path','example.com?x=1','127.0.0.1','*.example.com','bad_.example','example','a..example'])assert.throws(()=>domainRule(s));
  assert.deepEqual(lines(' a\r\n\n a\n b '),['a','b']);
});

test('usage displays unknown unless complete valid D1 metadata is present',()=>{
  assert.deepEqual(usageFrom(new Headers()),{calls:null,read:null,written:null,complete:false});
  assert.equal(usageFrom(new Headers({'X-Unified-D1-Meta-Complete':'true'})).complete,false);
  const u=usageFrom(new Headers({'X-Unified-D1-Meta-Complete':'true','X-Unified-D1-Rows-Read':'2','X-Unified-D1-Rows-Written':'0','X-Unified-D1-Calls':'1'}));assert.deepEqual(u,{calls:1,read:2,written:0,complete:true});
});

test('admin client keeps token in memory and refuses non-API or cross-origin paths',async()=>{
  const calls=[];const api=new AdminAPI({fetcher:async(url,init)=>{calls.push({url,init});return Response.json({engineWritesEnabled:false});}});
  await api.login('test-token-long-enough-for-private-admin');
  assert.equal(calls[0].url,'/api/system');assert.equal(calls[0].init.credentials,'omit');assert.equal(calls[0].init.cache,'no-store');assert.equal(calls[0].init.redirect,'manual');
  for(const p of ['https://other.test/api/config','//other.test/api/config','/api/../x','/dns-query','/api/config?token=x'])await assert.rejects(api.request(p));
  api.lock();await assert.rejects(api.request('/api/config'),{status:401});assert.equal(calls.length,1);
  const code=readFileSync(new URL('../ui/app.js',import.meta.url),'utf8');assert.doesNotMatch(code,/\b(?:localStorage|sessionStorage|indexedDB)\s*\./);assert.doesNotMatch(code,/document\.cookie|\.innerHTML\s*=/);
});

test('locking aborts pending requests and stale data cannot be delivered',async()=>{
  let resolve,signal;const api=new AdminAPI({fetcher:async(url,init)=>{
    if(url==='/api/system')return Response.json({});signal=init.signal;return new Promise(r=>{resolve=r;});
  }});await api.login('test-token-long-enough-for-private-admin');const pending=api.request('/api/config');api.lock();assert.equal(signal.aborted,true);resolve(Response.json({private:'not-delivered'}));await assert.rejects(pending,{name:'AbortError'});
});

test('redirected or rejected authentication does not leave a usable token',async()=>{
  let calls=0;const redirected=new AdminAPI({fetcher:async()=>{calls++;return new Response(null,{status:302,headers:{Location:'https://other.test'}});}});
  await assert.rejects(redirected.login('test-token-long-enough-for-private-admin'),{status:502});await assert.rejects(redirected.request('/api/config'),{status:401});assert.equal(calls,1);
  let locked=0;const denied=new AdminAPI({fetcher:async()=>Response.json({error:'Unauthorized'},{status:401}),onUnauthorized:()=>locked++});await assert.rejects(denied.login('test-token-long-enough-for-private-admin'),{status:401});assert.equal(locked,1);await assert.rejects(denied.request('/api/config'),{status:401});
});
