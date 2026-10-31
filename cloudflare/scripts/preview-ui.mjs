// Isolated localhost fixture. Never uses Cloudflare/Northflank credentials.
import http from 'node:http';
import {Readable} from 'node:stream';
import {randomBytes} from 'node:crypto';
import {writeFile,stat} from 'node:fs/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import path from 'node:path';
import {handle} from '../src/index.mjs';
import {ConfigStore} from '../src/store.mjs';
import {database,fencingFetcher} from '../test/support.mjs';
import {serveUI} from '../src/ui.mjs';

const stateFile=process.env.PREVIEW_STATE_PATH;
if(!stateFile||!path.isAbsolute(stateFile)||!/^dashboard-preview-[a-z0-9-]+\.json$/.test(path.basename(stateFile)))throw new Error('PREVIEW_STATE_PATH must name a fresh absolute dashboard-preview-*.json fixture file');
const token=randomBytes(32).toString('base64url'),db=database(),store=new ConfigStore(db);
const config={schemaVersion:1,commonRules:['||ads.example.invalid^','||tracker.example.invalid^','@@||allowed.example.invalid^'],siftRules:[],adguardRules:[]};
await store.withLease(()=>store.save(config,null));
const native={sift:{rules:[...config.commonRules],clients:[]},adguard:{rules:[...config.commonRules],clients:[]}};
const fake=fencingFetcher(async(url,init)=>{
  const u=new URL(url),s=native[u.hostname==='sift.fixture'?'sift':'adguard'];
  if(init.method==='GET'){
    if(u.pathname.endsWith('/filtering/status'))return Response.json({user_rules:s.rules});
    if(u.pathname.endsWith('/clients'))return Response.json({clients:s.clients});
    if(u.pathname.endsWith('/services'))return Response.json(['youtube','tiktok','discord']);
    return Response.json({version:'local-fixture',running:true,protection_enabled:true});
  }
  const body=JSON.parse(init.body);
  if(u.pathname.endsWith('/set_rules'))s.rules=body.rules;
  if(u.pathname.endsWith('/clients/add'))s.clients.push(body);
  if(u.pathname.endsWith('/clients/update'))s.clients=s.clients.map(c=>c.name===body.name?body.data:c);
  if(u.pathname.endsWith('/clients/delete'))s.clients=s.clients.filter(c=>c.name!==body.name);
  return new Response(null,{status:200});
});
const env={ADMIN_TOKEN:token,CONFIG_DB:db,ENABLE_ENGINE_WRITES:process.env.LOCAL_PREVIEW_WRITES==='true'?'true':'false',ENABLE_RECONCILE:'false',SIFT_BASE_URL:'https://sift.fixture',ADGUARD_BASE_URL:'https://adguard.fixture',SIFT_ADMIN_USER:'fixture',SIFT_ADMIN_PASSWORD:'not-production',ADGUARD_ADMIN_USER:'fixture',ADGUARD_ADMIN_PASSWORD:'not-production'};
let origin;
const server=http.createServer(async(req,res)=>{
  try{
    const init={method:req.method,headers:req.headers};
    if(!['GET','HEAD'].includes(req.method)){init.body=Readable.toWeb(req);init.duplex='half';}
    const request=new Request(origin+req.url,init);
    const assetFile=fileURLToPath(new URL('../src/ui-assets.mjs',import.meta.url)),modified=(await stat(assetFile)).mtimeMs;
    const document=await import(pathToFileURL(assetFile).href+'?v='+modified);
    let response=serveUI(request,document)||await handle(request,env,fake);
    if(new URL(request.url).pathname==='/api/system'&&response.status===200){const data=await response.json();response=Response.json({...data,demoMode:true},{headers:response.headers});}
    res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));
  }catch{res.writeHead(500,{'Content-Type':'text/plain'});res.end('Local fixture request failed');}
});
const port=Number(process.env.PREVIEW_PORT||0);if(!Number.isInteger(port)||port<0||port>65535)throw new Error('Invalid preview port');
await new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));origin='http://127.0.0.1:'+server.address().port;
await writeFile(stateFile,JSON.stringify({url:origin,token,pid:process.pid,scope:'isolated local fixture; not production credentials'},null,2),{flag:'wx',mode:0o600});
console.log(JSON.stringify({url:origin,pid:process.pid,privateStatePath:stateFile,scope:'local fixture; no external services'}));
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,()=>server.close(()=>{db.sql.close();process.exit(0);}));
