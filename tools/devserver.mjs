import http from 'node:http';import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

// Local test server for HitTheGrid: runs src/worker.js under Node with an in-memory
// SQLite database standing in for D1 and a small WebSocket server standing in for
// the Hub Durable Object. Needs Node 22.5+ (node:sqlite). No Cloudflare account.
//   node tools/devserver.mjs        → http://localhost:8787
// Sign-in codes and invite links are shown on screen / returned (DEV_SHOW_CODES=1).
// Data lives in memory: restart the server for a clean slate.
import { fileURLToPath } from 'node:url';
const REPO=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const mod=await import(path.join(REPO,'src/worker.js'));const worker=mod.default,Hub=mod.Hub;
const sq=new DatabaseSync(':memory:');for(const f of fs.readdirSync(REPO+'/migrations').sort())sq.exec(fs.readFileSync(REPO+'/migrations/'+f,'utf8'));
class Stmt{constructor(s,a=[]){this.s=s;this.a=a}bind(...a){return new Stmt(this.s,a)}async run(){sq.prepare(this.s).run(...this.a);return{}}async first(){return sq.prepare(this.s).get(...this.a)??null}async all(){return{results:sq.prepare(this.s).all(...this.a)}}}
const DB={prepare:s=>new Stmt(s),batch:async ss=>{for(const s of ss)await s.run()}};
const MIME={'.html':'text/html; charset=utf-8','.js':'text/javascript','.json':'application/json','.jpg':'image/jpeg','.png':'image/png','.webp':'image/webp','.mp4':'video/mp4'};
const ASSETS={fetch:async req=>{let p=new URL(req.url).pathname;if(p==='/')p='/index.html';const f=path.join(REPO,'public',p);if(!fs.existsSync(f))return new Response('nf',{status:404});return new Response(fs.readFileSync(f),{headers:{'content-type':MIME[path.extname(f)]||'text/plain'}})}};
const sockets=new Set();const ctx={getWebSockets:()=>[...sockets]};let hub;
const HUB={idFromName:()=>'main',get:()=>({fetch:async(input,init)=>{const req=input instanceof Request?input:new Request(input,init);const u=new URL(req.url);
  if(u.pathname==='/connect')return {status:101,att:JSON.parse(req.headers.get('X-Att')||'{}'),headers:new Headers()};return hub.fetch(req);}})};
const env={DB,ASSETS,HUB,OWNER_EMAILS:process.env.OWNER_EMAILS||'director@test.com',REVIEWER_EMAILS:process.env.REVIEWER_EMAILS||'reviewer@test.com',TESTER_EMAILS:process.env.TESTER_EMAILS||'tester@test.com',DEV_SHOW_CODES:'1',APP_NAME:'Hit The Grid'};hub=new Hub(ctx,env);
const wctx={waitUntil:p=>p};
const toReq=(req,b)=>new Request('http://localhost:8787'+req.url,{method:req.method,headers:req.headers,body:['GET','HEAD'].includes(req.method)?undefined:b});
const srv=http.createServer(async(req,res)=>{const ch=[];for await(const c of req)ch.push(c);
  const out=await worker.fetch(toReq(req,Buffer.concat(ch)),env,wctx);const h={};out.headers.forEach((v,k)=>h[k]=v);res.writeHead(out.status,h);res.end(Buffer.from(await out.arrayBuffer()));});
srv.on('upgrade',async(req,sock)=>{const out=await worker.fetch(toReq(req),env,wctx);
  if(out.status!==101){sock.end(`HTTP/1.1 ${out.status} X\r\n\r\n`);return;}
  const acc=crypto.createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
  let att=out.att;const ws={send(t){const b=Buffer.from(t);let hd;if(b.length<126)hd=Buffer.from([0x81,b.length]);else if(b.length<65536){hd=Buffer.alloc(4);hd[0]=0x81;hd[1]=126;hd.writeUInt16BE(b.length,2);}else{hd=Buffer.alloc(10);hd[0]=0x81;hd[1]=127;hd.writeBigUInt64BE(BigInt(b.length),2);}sock.write(Buffer.concat([hd,b]));},
    close(){try{sock.write(Buffer.from([0x88,0]));sock.end();}catch{}sockets.delete(ws);},serializeAttachment(a){att=a},deserializeAttachment(){return att}};
  sockets.add(ws);let buf=Buffer.alloc(0);
  sock.on('data',d=>{buf=Buffer.concat([buf,d]);while(buf.length>=2){const op=buf[0]&15;let len=buf[1]&127,o=2;if(len===126){len=buf.readUInt16BE(2);o=4}else if(len===127){len=Number(buf.readBigUInt64BE(2));o=10}
    if(buf.length<o+4+len)break;const mk=buf.slice(o,o+4),pl=Buffer.from(buf.slice(o+4,o+4+len));for(let i=0;i<pl.length;i++)pl[i]^=mk[i%4];buf=buf.slice(o+4+len);
    if(op===8){ws.close();return;}if(op===1){const t=pl.toString();if(t==='ping')ws.send('pong');else hub.webSocketMessage(ws,t);}}});
  sock.on('close',()=>sockets.delete(ws));sock.on('error',()=>sockets.delete(ws));});
srv.listen(8787,()=>console.log('HitTheGrid dev server on http://localhost:8787 (director: '+env.OWNER_EMAILS+')'));
