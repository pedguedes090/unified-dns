import test from 'node:test';
import assert from 'node:assert/strict';
import {handle} from '../src/index.mjs';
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

