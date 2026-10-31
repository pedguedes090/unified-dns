import {html,assets} from './ui-assets.mjs';
const security={
  'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
  'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
  'Permissions-Policy':'camera=(), microphone=(), geolocation=()',
};
export function serveUI(request,document={html,assets}){
  const url=new URL(request.url),entry=url.pathname==='/'||url.pathname==='/index.html',asset=document.assets[url.pathname];
  if(!entry&&!asset)return null;
  if(!['GET','HEAD'].includes(request.method))return new Response('Method not allowed',{status:405,headers:{...security,Allow:'GET, HEAD','Cache-Control':'no-store'}});
  const headers={...security,'Content-Type':entry?'text/html; charset=utf-8':asset.type,'Cache-Control':entry?'no-store':'public, max-age=31536000, immutable'};
  if(asset)headers.ETag='"'+asset.hash+'"';
  if(asset&&request.headers.get('If-None-Match')===headers.ETag)return new Response(null,{status:304,headers});
  if(request.method==='HEAD')return new Response(null,{headers});
  const body=entry?document.html:asset.binary?Uint8Array.from(atob(asset.body),c=>c.charCodeAt(0)):asset.body;
  return new Response(body,{headers});
}
