import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createDatabase,users} from './local-db.mjs';
import {createHandler} from '../supabase/functions/_shared/core.mjs';
const port=Number(process.env.PORT||4176),origin=`http://127.0.0.1:${port}`;
const {db,rpc}=await createDatabase();
const photos=new Map();
const handler=createHandler({
  origins:[origin,`http://localhost:${port}`],storageOrigin:origin,
  linkSecret:'LOCAL-FICTIONAL-PREVIEW-KEY-NEVER-USE-IN-PRODUCTION',workerSecret:'LOCAL-PREVIEW-WORKER',rpc,
  kick:()=>{},drain:async()=>({processed:0,configured:false,preview:true}),
  authenticate:async header=>{const u=users[(header||'').replace('Bearer preview-','')];return u?{...u,email_confirmed_at:'2026-01-01T00:00:00Z'}:null;},
  catalog:async()=>({rooms:(await db.query("select id,slug,published,version from public.fn_rooms where published is not null order by slug")).rows.map(r=>({id:r.id,slug:r.slug,...r.published,version:r.version})),revision:(await db.query('select revision from public.fn_catalog_version')).rows[0].revision}),
  upload:async bytes=>{const filename=`/storage/v1/object/public/room-photos/preview/${crypto.randomUUID()}.webp`;photos.set(filename,bytes);return {src:origin+filename};}
});
const root=process.cwd();
http.createServer(async(req,res)=>{
  try{
    const url=new URL(req.url,origin);
    if(url.pathname==='/api'){
      const chunks=[];let size=0;for await(const part of req){size+=part.length;if(size>1100000){res.writeHead(413);res.end();return;}chunks.push(part);}
      const request=new Request(origin+'/api',{method:req.method,headers:req.headers,...(req.method==='POST'?{body:Buffer.concat(chunks)}:{})});
      const response=await handler(request);res.writeHead(response.status,Object.fromEntries(response.headers));res.end(Buffer.from(await response.arrayBuffer()));return;
    }
    if(photos.has(url.pathname)){res.writeHead(200,{'Content-Type':'image/webp'});res.end(Buffer.from(photos.get(url.pathname)));return;}
    if(url.pathname==='/assets/config.js'){res.writeHead(200,{'Content-Type':'text/javascript','Cache-Control':'no-store'});res.end(`window.FRANKN_CONFIG={enabled:true,preview:true,apiUrl:'${origin}/api',supabaseUrl:'${origin}'};`);return;}
    const rel=url.pathname==='/'?'index.html':decodeURIComponent(url.pathname.slice(1));
    if(!/^(?:assets\/[a-z0-9_.-]+\.(?:js|mjs|css)|[a-zA-Z0-9_.-]+\.(?:html|jpg|png|svg|webp))$/.test(rel)){res.writeHead(404);res.end();return;}
    const file=path.resolve(root,rel);if(!file.startsWith(root+path.sep)){res.writeHead(403);res.end();return;}
    const data=await fs.readFile(file);const ext=path.extname(file);
    const mime={'.html':'text/html','.css':'text/css','.js':'text/javascript','.mjs':'text/javascript','.jpg':'image/jpeg','.png':'image/png','.svg':'image/svg+xml','.webp':'image/webp'}[ext];
    res.writeHead(200,{'Content-Type':mime+'; charset=utf-8','Cache-Control':'no-store','Referrer-Policy':'no-referrer'});res.end(data);
  }catch{res.writeHead(404);res.end('Not found');}
}).listen(port,'127.0.0.1',()=>console.log(`Isolated FrankN preview: ${origin}\nAdmin: ${origin}/frank-n-hotel-admin.html\nSynthetic records only; email delivery disabled.`));
