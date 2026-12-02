import {readFile,writeFile,mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
if (!process.env.STOW_CHECKOUT || !process.env.MINIFLARE_MODULE) throw new Error('Set STOW_CHECKOUT and MINIFLARE_MODULE');
const {Miniflare}=await import(pathToFileURL(resolve(process.env.MINIFLARE_MODULE)));
const pkg=join(resolve(process.env.STOW_CHECKOUT),'packages/stow-s3');
const root=(await mkdtemp(join(tmpdir(),'aboiteau-stow-workerd-')))+'/';
const script=`import './wasm_exec.js';
import module from './stow-runtime.wasm';
export default {async fetch(){
 let go,run;
 try{
 go=new globalThis.Go();const instance=await WebAssembly.instantiate(module,go.importObject);run=go.run(instance);
 for(let i=0;i<100&&!globalThis.stow;i++)await new Promise(r=>setTimeout(r,1));
 if(!globalThis.stow)throw new Error('Stow bridge not ready');
 const bridge=globalThis.stow;
 const call=(request,data=new Uint8Array())=>{const r=bridge.callBinary(JSON.stringify({version:2,...request}),data);const m=JSON.parse(r.metadata);if(!m.ok)throw new Error(JSON.stringify(m));return {meta:m.result,data:r.data};};
 const opened=call({op:'open',options:{backend:'memory',maxBytes:1000000,maxObjects:10}});const handle=opened.meta.handle;
 call({op:'createBucket',handle,bucket:'probe'});call({op:'putObject',handle,bucket:'probe',key:'binary'},new Uint8Array([0,128,255]));
 const got=call({op:'getObject',handle,bucket:'probe',key:'binary'});
 if(JSON.stringify(Array.from(got.data))!=='[0,128,255]')throw new Error('binary mismatch');
 call({op:'close',handle});return Response.json({pass:true,capabilities:opened.meta.capabilities,bytes:Array.from(got.data)});
 }catch(e){return Response.json({pass:false,error:e.message,stack:e.stack},{status:500});}
 finally{if(globalThis.stow){globalThis.stow.exit();await run;}if(go)for(const t of go._scheduledTimeouts.values())clearTimeout(t);}
}};`;
const mf=new Miniflare({workers:[{config:{name:'stow-probe',compatibilityDate:'2026-11-01',manifest:{mainModule:'worker.js',modulesRoot:root,modules:{'worker.js':{type:'esm',contents:script},'wasm_exec.js':{type:'esm',contents:await readFile(join(pkg,'dist/wasm_exec.js'),'utf8')},'stow-runtime.wasm':{type:'wasm',contents:new Uint8Array(await readFile(join(pkg,'dist/stow-runtime.wasm')))}}}}}],port:0,telemetry:{enabled:false},cf:false});
try{const r=await mf.dispatchFetch('http://localhost/');const result={status:r.status,...await r.json()};await writeFile(root+'workerd.json',JSON.stringify(result,null,2));console.log(JSON.stringify({artifact:root+'workerd.json',...result},null,2));if(!result.pass)process.exitCode=1;}finally{await mf.dispose();}
