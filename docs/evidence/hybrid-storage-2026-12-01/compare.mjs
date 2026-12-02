import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
if (!process.env.STOW_CHECKOUT) throw new Error('Set STOW_CHECKOUT to a built Stow checkout');
const checkout=resolve(process.env.STOW_CHECKOUT);
const pkg=join(checkout,'packages/stow-s3');
const {Stow}=await import(pathToFileURL(join(pkg,'dist/index.js')));
const {AsyncEmbeddedStow}=await import(pathToFileURL(join(pkg,'dist/async-embedded.js')));
const {loadNodeWasmHost}=await import(pathToFileURL(join(pkg,'dist/node-wasm-host.js')));
const require=createRequire(join(pkg,'package.json'));
const {S3Client,PutObjectCommand,GetObjectCommand,HeadObjectCommand,ListObjectsV2Command,DeleteObjectCommand}=require('@aws-sdk/client-s3');
process.env.STOW_BIN=join(checkout,'bin/stow-s3');
const root=(await mkdtemp(join(tmpdir(),'aboiteau-stow-comparison-')))+'/';
const outcomes=[];
async function native(){
  await mkdir(root+'native-data',{recursive:true});
  const instance=await Stow.start({dataDir:root+'native-data',backend:'filesystem',mode:'local',isolatedEnvironment:true,host:'127.0.0.1',port:0,accessKey:'hybrid-fixture-key',secretKey:'hybrid-fixture-secret',maxBytes:10000000,maxObjects:100});
  const client=new S3Client({...instance.awsSdkV3Config(),maxAttempts:1});
  const bucket='hybrid'; await instance.createBucket(bucket);
  return {
    put: async(key,data,options={})=>{const r=await client.send(new PutObjectCommand({Bucket:bucket,Key:key,Body:data,ContentType:options.contentType,Metadata:options.metadata,IfMatch:options.ifMatch,IfNoneMatch:options.ifNoneMatch}));return {etag:r.ETag};},
    get:async(key,range)=>{const r=await client.send(new GetObjectCommand({Bucket:bucket,Key:key,...(range?{Range:`bytes=${range.offset}-${range.offset+range.length-1}`}:{})}));return {data:new Uint8Array(await r.Body.transformToByteArray()),metadata:r.Metadata,contentType:r.ContentType};},
    head:async(key)=>{const r=await client.send(new HeadObjectCommand({Bucket:bucket,Key:key}));return {etag:r.ETag};},
    list:async()=>{const r=await client.send(new ListObjectsV2Command({Bucket:bucket,Prefix:'dir/'}));return (r.Contents??[]).map(x=>x.Key);},
    delete:async(key)=>client.send(new DeleteObjectCommand({Bucket:bucket,Key:key})),
    close:async()=>{client.destroy();await instance.stop();},
  };
}
async function embedded(){
  const host=await loadNodeWasmHost();
  const runtime=await AsyncEmbeddedStow.open({callBinary:(m,d)=>host.callBinaryAsync(m,d)},{maxBytes:10000000,maxObjects:100});
  await runtime.createBucket('hybrid');
  return {put:(k,d,o)=>runtime.putObject('hybrid',k,d,o),get:(k,r)=>r?runtime.getObjectRange('hybrid',k,r):runtime.getObject('hybrid',k),head:k=>runtime.headObject('hybrid',k),list:async()=>(await runtime.listObjects('hybrid',{prefix:'dir/'})).objects.map(x=>x.key),delete:k=>runtime.deleteObject('hybrid',k),close:async()=>{await runtime.close();await host.close();},capabilities:runtime.capabilities()};
}
async function contract(label,open,expectedPersistence){
  const start=performance.now(); const api=await open(); const checks=[];
  const check=async(name,fn)=>{try{await fn();checks.push({name,pass:true});}catch(e){checks.push({name,pass:false,error:e.message,code:e.code,status:e.$metadata?.httpStatusCode});}};
  try{
    const data=new Uint8Array([0,128,255,1,2]);
    await check('binary unicode metadata roundtrip',async()=>{await api.put('dir/é.bin',data,{contentType:'application/octet-stream',metadata:{fixture:'synthetic'}});const r=await api.get('dir/é.bin');assert.deepEqual(r.data,data);assert.equal(r.metadata.fixture,'synthetic');assert.equal(r.contentType,'application/octet-stream');});
    await check('byte range',async()=>assert.deepEqual((await api.get('dir/é.bin',{offset:1,length:3})).data,new Uint8Array([128,255,1])));
    await check('empty object',async()=>{await api.put('dir/empty',new Uint8Array());assert.equal((await api.get('dir/empty')).data.length,0);});
    await check('prefix listing',async()=>assert.deepEqual((await api.list()).sort(),['dir/empty','dir/é.bin'].sort()));
    await check('conditional create rejects existing object',async()=>assert.rejects(api.put('dir/empty',data,{ifNoneMatch:'*'}),e=>e.code==='precondition_failed'||e.$metadata?.httpStatusCode===412));
    await check('stale conditional overwrite rejected',async()=>{const old=await api.head('dir/é.bin');await api.put('dir/é.bin',new Uint8Array([8]));await assert.rejects(api.put('dir/é.bin',data,{ifMatch:old.etag}),e=>e.code==='precondition_failed'||e.$metadata?.httpStatusCode===412);assert.deepEqual((await api.get('dir/é.bin')).data,new Uint8Array([8]));});
    await check('concurrent conditional creates have one winner',async()=>{const r=await Promise.allSettled([api.put('race',new Uint8Array([1]),{ifNoneMatch:'*'}),api.put('race',new Uint8Array([2]),{ifNoneMatch:'*'})]);assert.equal(r.filter(x=>x.status==='fulfilled').length,1);});
    await check('delete object',async()=>{await api.delete('dir/empty');await assert.rejects(api.get('dir/empty'));});
    await api.put('retained',new Uint8Array([42]));
    outcomes.push({label,startupAndContractMs:Math.round(performance.now()-start),checks,capabilities:api.capabilities});
  }finally{await api.close();}
  const reopened=await open();
  try{let survives;try{survives=(await reopened.get('retained')).data[0]===42;}catch{survives=false;}outcomes.at(-1).survivesCloseReopen=survives;assert.equal(survives,expectedPersistence,'close/reopen persistence expectation');}finally{await reopened.close();}
}
await contract('native filesystem S3',native,true);
await contract('embedded Go Wasm memory in Node',embedded,false);
await writeFile(root+'comparison.json',JSON.stringify(outcomes,null,2));
console.log(JSON.stringify({artifact:root+'comparison.json',results:outcomes},null,2));
if(outcomes.some(r=>r.checks.some(c=>!c.pass)))process.exitCode=1;
