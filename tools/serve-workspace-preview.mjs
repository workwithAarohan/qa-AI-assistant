import http from 'node:http';
import {readFile} from 'node:fs/promises';
import {resolve,extname,sep} from 'node:path';
const root=resolve('workspace-ui/dist/aegis-workspace/browser');
const types={'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml'};
http.createServer(async(req,res)=>{
 if(/^\/(api|oauth2|login|logout)(\/|\?|$)/.test(req.url)){
  const upstream=http.request({hostname:'127.0.0.1',port:8080,path:req.url,method:req.method,headers:{...req.headers,'x-forwarded-host':'localhost:4200','x-forwarded-proto':'http'}},r=>{res.writeHead(r.statusCode,r.headers);r.pipe(res);});upstream.on('error',()=>{res.writeHead(502);res.end('Backend unavailable');});req.pipe(upstream);return;
 }
 try{let file=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://localhost').pathname));if(file!==root&&!file.startsWith(root+sep)){res.writeHead(403);res.end();return;}let body;try{body=await readFile(file);}catch{file=resolve(root,'index.html');body=await readFile(file);}res.setHeader('Content-Type',types[extname(file)]||'application/octet-stream');res.end(body);}catch{res.writeHead(500);res.end('Preview unavailable');}
}).listen(4200,'127.0.0.1',()=>console.log('Built workspace preview: http://localhost:4200'));
