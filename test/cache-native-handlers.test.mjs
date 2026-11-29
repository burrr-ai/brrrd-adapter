import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BrrrdCacheHandler } from '../runtime/cache-handler.mjs';
import { BrrrdLegacyCacheHandler } from '../runtime/cache-handler-legacy.mjs';
import { tagMutation } from '../runtime/cache-tags.mjs';

// A codec/handler unit provider; this is not a native cache acceptance proof.
// `horizon` models the native ledger: every tag it has no record of reads as
// hard-invalidated at the moment the ledger started (the Fleet process start).
function provider(horizon = 0) {
  const entries = new Map(), tags = new Map(), operations = [];
  const binding = { async fetch(_url, init) {
    const body = init.body, length = new DataView(body.buffer, body.byteOffset, 4).getUint32(0, false);
    const input = JSON.parse(new TextDecoder().decode(body.subarray(4,4+length)));operations.push(input);
    if(input.op === 'set') {
      entries.set(input.key,{value:body.slice(4+length),tags:input.tags});return Response.json(null);
    }
    if(input.op === 'get') {
      const hit=entries.get(input.key);if(!hit)return new Response(null,{status:404});
      const metadata=new TextEncoder().encode(JSON.stringify({tags:hit.tags,age_secs:0,is_expired:false,tag_states:hit.tags.map(tag=>snapshot(tag))}));
      const frame=new Uint8Array(4+metadata.length+hit.value.length);new DataView(frame.buffer).setUint32(0,metadata.length,false);
      frame.set(metadata,4);frame.set(hit.value,4+metadata.length);return new Response(frame);
    }
    if(input.op === 'tag_snapshot')return Response.json(snapshot(input.key));
    if(input.op === 'tag_snapshots')return Response.json({snapshots:input.tags.map(snapshot)});
    if(input.op === 'commit_tag') {
      const previous=snapshot(input.key), next={...previous,revision:String(BigInt(previous.revision)+1n)};
      for(const field of ['stale','expired'])if(input[field]!==null)next[field]=input[field];tags.set(input.key,next);return Response.json(next);
    }
    throw new Error(`unexpected operation ${input.op}`);
  }};
  function snapshot(tag){return tags.get(tag)||{tag,status:'committed',epoch:null,revision:'0',stale:horizon,expired:horizon};}
  return {binding,operations,entries,tags};
}
const fresh=()=>{globalThis.__brrrd_next_cache_tags_manifest=new Map();};

test('modern native handler preserves binary stream envelope through real framed codec',async()=>{
  fresh();const p=provider(),handler=new BrrrdCacheHandler(p.binding),bytes=new Uint8Array([0,255,128,10]);
  const entry={value:new ReadableStream({start(c){c.enqueue(bytes);c.close();}}),tags:['tag'],stale:60,timestamp:Date.now(),expire:3600,revalidate:60};
  await handler.set('binary',Promise.resolve(entry));
  assert.deepEqual(new Uint8Array(await new Response(entry.value).arrayBuffer()),bytes);
  const hit=await handler.get('binary',[]);assert.deepEqual(new Uint8Array(await new Response(hit.value).arrayBuffer()),bytes);
  assert.deepEqual(hit.tags,['tag']);assert.ok(p.operations.some(v=>v.op==='tag_snapshots'));
  assert.equal(await handler.get('missing',[]),undefined);
});

test('legacy native handler keeps Next APP_PAGE Buffer and Map serialization',async()=>{
  fresh();const p=provider(),handler=new BrrrdLegacyCacheHandler({cacheBinding:p.binding});
  const data={kind:'APP_PAGE',html:Buffer.from([0,255,128]),rscData:Buffer.from('rsc'),segmentData:new Map([['x',Buffer.from([1,2])]])};
  await handler.set('page',data,{tags:['page'],revalidate:0});const hit=await handler.get('page',{});
  assert.deepEqual(hit.value.html,data.html);assert.deepEqual(hit.value.rscData,data.rscData);assert.deepEqual(hit.value.segmentData,data.segmentData);
  assert.deepEqual(p.operations.map(v=>v.op),['set','get','tag_snapshots']);
});

test('modern and legacy native mutations share authoritative publication and partial intent',async()=>{
  fresh();const p=provider(),modern=new BrrrdCacheHandler(p.binding),legacy=new BrrrdLegacyCacheHandler({cacheBinding:p.binding});
  await modern.updateTags(['tag'],{expire:60});const future=p.tags.get('tag').expired;
  await legacy.revalidateTag('tag',{});assert.equal(p.tags.get('tag').expired,future);
  assert.equal(p.operations.at(-1).expired,null);assert.equal(p.tags.get('tag').revision,'2');
  await legacy.revalidateTag('tag',{expire:0});assert.ok(p.tags.get('tag').expired<future);
  assert.deepEqual(globalThis.__brrrd_next_cache_tags_manifest.get('tag'),{stale:p.tags.get('tag').stale,expired:p.tags.get('tag').expired});
});

test('native capability failure is propagated without build-time memory fallback',async()=>{
  fresh();const broken={async fetch(){return Response.json({error:'backend unavailable'},{status:500});}};
  const modern=new BrrrdCacheHandler(broken),legacy=new BrrrdLegacyCacheHandler({cacheBinding:broken});
  await assert.rejects(modern.get('key',[]),/backend unavailable/);await assert.rejects(legacy.get('key',{}),/backend unavailable/);
  await assert.rejects(modern.set('key',Promise.resolve({value:new ReadableStream({start(c){c.close();}}),tags:[],timestamp:Date.now()})),/backend unavailable/);
  await assert.rejects(legacy.set('key',{kind:'FETCH',data:{}},{tags:[]}),/backend unavailable/);
  await assert.rejects(new BrrrdCacheHandler({}).get('key',[]),/binding is required/);
});

// A controlled clock for the rate-limited degradation summary.
function clock(){
  const real=globalThis.performance;let now=1_000_000;
  globalThis.performance={timeOrigin:0,now:()=>now};
  return {advance(ms){now+=ms;},restore(){globalThis.performance=real;}};
}

for(const status of [408,429,504]){
  test(`native ${status} degrades reads to a miss, writes to not stored and expiration to get-checked; invalidation keeps its error`,async()=>{
    fresh();const p=provider(),refused=new Set(['get','set','tag_snapshot','tag_snapshots','commit_tag']);
    const binding={async fetch(url,init){
      const body=init.body,length=new DataView(body.buffer,body.byteOffset,4).getUint32(0,false);
      const input=JSON.parse(new TextDecoder().decode(body.subarray(4,4+length)));
      if(refused.has(input.op))return Response.json({error:`refused ${input.op}`},{status});
      return p.binding.fetch(url,init);
    }};
    const modern=new BrrrdCacheHandler(binding),legacy=new BrrrdLegacyCacheHandler({cacheBinding:binding});
    const {cacheDegradation,resetDegradationLog}=await import('../runtime/cache-handler.mjs');const before={...cacheDegradation};
    resetDegradationLog();const warnings=[],warn=console.warn;
    const time=clock();console.warn=line=>warnings.push(JSON.parse(line));
    try{
      assert.equal(await modern.get('key',[]),undefined);assert.equal(await legacy.get('key',{}),null);
      const entry={value:new ReadableStream({start(c){c.enqueue(new Uint8Array([1]));c.close();}}),tags:['t'],timestamp:Date.now()};
      await modern.set('key',Promise.resolve(entry));
      assert.deepEqual(new Uint8Array(await new Response(entry.value).arrayBuffer()),new Uint8Array([1]),'caller stream intact');
      await legacy.set('key',{kind:'FETCH',data:{}},{tags:['t']});
      // Unknown soft-tag expiration: Infinity hands the check to get (Next's
      // contract), never 0 ("never revalidated"), which could revive an entry.
      assert.equal(await modern.getExpiration(['t']),Infinity);
      // A stored entry whose tag state read is refused is a miss, never a stale hit.
      refused.delete('get');refused.delete('set');
      await legacy.set('page',{kind:'FETCH',data:{}},{tags:['t']});
      await modern.set('mpage',Promise.resolve({...entry,value:new ReadableStream({start(c){c.close();}})}));
      assert.equal(await legacy.get('page',{}),null);assert.equal(await modern.get('mpage',['soft']),undefined);
      await assert.rejects(modern.updateTags(['t'],{expire:0}),/refused commit_tag/);
      await assert.rejects(legacy.revalidateTag('t',{}),/refused commit_tag/);
      // The summary is rate limited: one line for the burst above, then one
      // line per interval carrying what happened since the last line.
      assert.equal(warnings.length,1);
      refused.add('get');time.advance(10_000);assert.equal(await modern.get('later',[]),undefined);
    }finally{console.warn=warn;time.restore();}
    assert.deepEqual({readMisses:cacheDegradation.readMisses-before.readMisses,writesSkipped:cacheDegradation.writesSkipped-before.writesSkipped,
      expirationsDeferred:cacheDegradation.expirationsDeferred-before.expirationsDeferred},{readMisses:5,writesSkipped:2,expirationsDeferred:1});
    assert.deepEqual(warnings.map(w=>[w.event,w.status,w.since]),[
      ['brrrd.cache.degraded',status,{readMisses:1,writesSkipped:0,expirationsDeferred:0}],
      ['brrrd.cache.degraded',status,{readMisses:4,writesSkipped:2,expirationsDeferred:1}]]);
  });
}

test('native getExpiration reads committed tag state and keeps non-degraded errors',async()=>{
  fresh();const p=provider(),handler=new BrrrdCacheHandler(p.binding);
  await handler.updateTags(['t'],undefined);const expired=p.tags.get('t').expired;
  assert.ok(expired>0);assert.equal(await handler.getExpiration(['t','other']),expired);
  const broken=new BrrrdCacheHandler({async fetch(){return Response.json({error:'backend unavailable'},{status:500});}});
  await assert.rejects(broken.getExpiration(['t']),/backend unavailable/);
});

test('duration intent is read once, retains omitted expiry and passes explicit zero',()=>{
  let reads=0;assert.deepEqual(tagMutation({get expire(){reads++;return 0;}},100),{stale:100,expired:100});assert.equal(reads,1);
  assert.deepEqual(tagMutation({},100),{stale:100,expired:null});assert.deepEqual(tagMutation(undefined,100),{stale:null,expired:100});
});

// The fake provider checks only handler policy; actual page ISR uses CLI/Fleet.
test('native page stale retention and path invalidation use the backend authority', async()=>{
  fresh();const p=provider(),handler=new BrrrdLegacyCacheHandler({cacheBinding:p.binding});
  await handler.set('timed',{kind:'APP_PAGE',html:'page',rscData:Buffer.from('flight'),headers:{'x-next-cache-tags':'_N_T_/isr'}},{revalidate:5});
  assert.equal(p.operations[0].ttl,0);
  assert.equal((await handler.get('timed',{})).value.html,'page');
  await handler.revalidateTag('_N_T_/isr',{expire:0});
  assert.equal(await handler.get('timed',{}),null);
});

test('native disk fallback uses original artifact age and cannot revive after path invalidation',async t=>{
  fresh();const root=fs.mkdtempSync(path.join(os.tmpdir(),'brrrd-native-disk-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'app'));const html=path.join(root,'app/isr.html');fs.writeFileSync(html,'prerender');fs.utimesSync(html,0,0);
  const generated=Date.now()-10000;
  fs.writeFileSync(path.join(root,'app/isr.rsc'),Buffer.from('real flight'));
  fs.writeFileSync(path.join(root,'app/isr.meta'),JSON.stringify({headers:{'x-next-cache-tags':'_N_T_/isr'}}));
  fs.writeFileSync(path.join(root,'brrrd-prerender-cache.json'),JSON.stringify({version:1,buildId:'disk',lastModified:{'app/isr.html':generated}}));
  const p=provider(),handler=new BrrrdLegacyCacheHandler({cacheBinding:p.binding,serverDistDir:root});
  const hit=await handler.get('/isr',{kind:'APP_PAGE'});assert.equal(hit.lastModified,generated);assert.equal(hit.value.rscData.toString(),'real flight');
  const sidecar=path.join(root,'brrrd-prerender-cache.json');
  for (const age of [0,-1,Date.now()+60000]) {
    fs.writeFileSync(sidecar,JSON.stringify({lastModified:{'app/isr.html':age}}));
    assert.equal(await handler.get('/isr',{kind:'APP_PAGE'}),null);
  }
  fs.writeFileSync(sidecar,JSON.stringify({lastModified:{'app/isr.html':generated}}));
  await handler.revalidateTag('_N_T_/isr',{expire:0});assert.equal(await handler.get('/isr',{kind:'APP_PAGE'}),null);
});


test('native get reads backend authority while another request has an unresolved producer', {timeout:1000},async()=>{
  fresh();const p=provider(),writer=new BrrrdCacheHandler(p.binding),reader=new BrrrdCacheHandler(p.binding);
  const entry=text=>({value:new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(text));c.close();}}),tags:[],stale:60,timestamp:Date.now(),expire:3600,revalidate:60});
  await writer.set('pending-native',Promise.resolve(entry('old')));
  let release;const producer=new Promise(resolve=>{release=resolve;});
  const pending=writer.set('pending-native',producer);
  const hit=await reader.get('pending-native',[]);
  assert.equal(await new Response(hit.value).text(),'old');
  release(entry('new'));await pending;
  assert.equal(await new Response((await reader.get('pending-native',[])).value).text(),'new');
});

test('one native read answers every tag of an entry, in order, deduplicated',async()=>{
  fresh();const p=provider(),handler=new BrrrdCacheHandler(p.binding);
  await handler.updateTags(['b'],undefined);const expired=p.tags.get('b').expired;
  const reads=p.operations.length;
  const tags=['_N_T_/layout','_N_T_/page','_N_T_/x','a','b','a','_N_T_/layout'];
  assert.equal(await handler.getExpiration(tags),expired);
  const batch=p.operations.slice(reads);
  // Was one tag_snapshot per tag (6-8 per warm page); without the batch this is 5 operations.
  assert.deepEqual(batch.map(v=>v.op),['tag_snapshots']);
  assert.deepEqual(batch[0].tags,['_N_T_/layout','_N_T_/page','_N_T_/x','a','b']);
  // A reply that does not answer the asked tags in order is never trusted.
  const shuffled={async fetch(url,init){
    const response=await p.binding.fetch(url,init);
    const value=await response.json();
    if(value?.snapshots)value.snapshots.reverse();
    return Response.json(value);
  }};
  fresh();
  await assert.rejects(new BrrrdCacheHandler(shuffled).getExpiration(['a','b']),/snapshot/);
});

test('after a restart a build-time prerender older than the ledger renders fresh; newer builds are trusted',async t=>{
  // The native ledger lost what happened before the process started, so it
  // reports every unknown tag as invalidated at its start. A revalidatePath
  // before the restart can no longer be seen, so the older prerender must not
  // be served; a build made after the start has nothing to distrust.
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'brrrd-native-restart-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'app'));
  fs.writeFileSync(path.join(root,'app/page.html'),'build-time');fs.writeFileSync(path.join(root,'app/page.rsc'),Buffer.from('flight'));
  fs.writeFileSync(path.join(root,'app/page.meta'),JSON.stringify({headers:{'x-next-cache-tags':'_N_T_/page'}}));
  const started=Date.now()-1000;
  const sidecar=at=>fs.writeFileSync(path.join(root,'brrrd-prerender-cache.json'),JSON.stringify({version:1,buildId:'restart',lastModified:{'app/page.html':at}}));
  sidecar(started-60000);
  fresh();let p=provider(started),handler=new BrrrdLegacyCacheHandler({cacheBinding:p.binding,serverDistDir:root});
  assert.equal(await handler.get('/page',{kind:'APP_PAGE'}),null,'prerender older than the restart');
  // The fresh render is stored after the start and served from then on.
  await handler.set('/page',{kind:'APP_PAGE',html:'fresh',rscData:Buffer.from('flight'),headers:{'x-next-cache-tags':'_N_T_/page'}},{revalidate:0});
  assert.equal((await handler.get('/page',{kind:'APP_PAGE'})).value.html,'fresh');
  // A build made after the process started is served as built.
  sidecar(started+500);
  fresh();p=provider(started);handler=new BrrrdLegacyCacheHandler({cacheBinding:p.binding,serverDistDir:root});
  assert.equal((await handler.get('/page',{kind:'APP_PAGE'})).value.html.toString(),'build-time');
});

test('after a restart Next status pages keep their build-time prerender and status',async t=>{
  // A fresh render of /_not-found answers 200; the build-time page carries 404.
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'brrrd-native-status-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'app'));
  fs.writeFileSync(path.join(root,'app/_not-found.html'),'not found');fs.writeFileSync(path.join(root,'app/_not-found.rsc'),Buffer.from('flight'));
  fs.writeFileSync(path.join(root,'app/_not-found.meta'),JSON.stringify({status:404,headers:{'x-next-cache-tags':'_N_T_/_not-found'}}));
  const started=Date.now();
  fs.writeFileSync(path.join(root,'brrrd-prerender-cache.json'),JSON.stringify({version:1,buildId:'status',lastModified:{'app/_not-found.html':started-60000}}));
  fresh();const p=provider(started),handler=new BrrrdLegacyCacheHandler({cacheBinding:p.binding,serverDistDir:root});
  const hit=await handler.get('/_not-found',{kind:'APP_PAGE'});
  assert.equal(hit.value.status,404);
  // Next16.4's own route-cache key for the same page.
  fs.mkdirSync(path.join(root,'route-cache/APP_PAGE/owner/$'),{recursive:true});
  for(const ext of ['html','rsc','meta'])fs.copyFileSync(path.join(root,'app/_not-found.'+ext),path.join(root,'route-cache/APP_PAGE/owner/$/_not-found.'+ext));
  fs.writeFileSync(path.join(root,'brrrd-prerender-cache.json'),JSON.stringify({version:1,buildId:'status',lastModified:{'app/_not-found.html':started-60000,'route-cache/APP_PAGE/owner/$/_not-found.html':started-60000}}));
  fresh();
  const keyed=await new BrrrdLegacyCacheHandler({cacheBinding:provider(started).binding,serverDistDir:root}).get('/route-cache/APP_PAGE/owner/$/_not-found',{kind:'APP_PAGE'});
  assert.equal(keyed?.value?.status,404);
});

test('after a restart pages a fresh render cannot replace ignore only the ledger start, not a recorded invalidation',async t=>{
  // Current behaviour (tech debt): a Cache Components shell is kept across a
  // restart because regenerating it hangs in workerd; status pages keep 404.
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'brrrd-native-keep-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'app'));
  fs.writeFileSync(path.join(root,'app/shell.html'),'cc shell');
  fs.writeFileSync(path.join(root,'app/shell.meta'),JSON.stringify({postponed:'resume-state',headers:{'x-next-cache-tags':'_N_T_/shell'}}));
  fs.writeFileSync(path.join(root,'app/_not-found.html'),'not found');fs.writeFileSync(path.join(root,'app/_not-found.rsc'),Buffer.from('flight'));
  fs.writeFileSync(path.join(root,'app/_not-found.meta'),JSON.stringify({status:404,headers:{'x-next-cache-tags':'_N_T_/_not-found'}}));
  const started=Date.now()-1000;
  fs.writeFileSync(path.join(root,'brrrd-prerender-cache.json'),JSON.stringify({version:1,buildId:'keep',lastModified:{'app/shell.html':started-60000,'app/_not-found.html':started-60000}}));
  const ctx={kind:'APP_PAGE',isRoutePPREnabled:true};
  fresh();let p=provider(started),handler=new BrrrdLegacyCacheHandler({cacheBinding:p.binding,serverDistDir:root});
  const shell=await handler.get('/shell',ctx);
  assert.equal(shell?.value?.html,'cc shell');assert.equal(shell.value.postponed,'resume-state');
  assert.equal((await handler.get('/_not-found',ctx))?.value?.status,404);
  // Next judges returned entries by its own tag manifest; the ledger start
  // must not reach it, or Next regenerates the kept page itself.
  for(const tag of ['_N_T_/shell','_N_T_/_not-found'])assert.equal(globalThis.__brrrd_next_cache_tags_manifest.get(tag),undefined);
  // An invalidation recorded after the start still applies to both.
  const now=Date.now()-1;
  for(const tag of ['_N_T_/shell','_N_T_/_not-found'])p.tags.set(tag,{tag,status:'committed',epoch:null,revision:'1',stale:now,expired:now});
  fresh();handler=new BrrrdLegacyCacheHandler({cacheBinding:p.binding,serverDistDir:root});
  assert.equal(await handler.get('/shell',ctx),null);
  assert.equal(await handler.get('/_not-found',ctx),null);
});
