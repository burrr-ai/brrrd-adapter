// A codec/handler unit provider; this is not a native cache acceptance proof.
// `horizon` models the native ledger: every tag it has no record of reads as
// hard-invalidated at the moment the ledger started (the Fleet process start).
export function cacheBindingFixture(horizon = 0) {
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
