import { cacheTagPublication, tagMutation } from './cache-tags.mjs';

// Implements Next's `cacheHandlers` interface for `use cache`. Next expects
// a handler object as the default export during the build and in workerd.

const memoryEntries = new Map();
const memoryTagStates = new Map();
// Build-time Node work has no request I/O lifetime. Native requests must never
// await another request's producer promise; their reads go to the backend.
const buildPendingSets = new Map();
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const ENVELOPE_MAGIC = textEncoder.encode("brrrd-next-cache-v1\n");

// The cache is an optimization. When the native backend refuses an operation
// (429) or it misses its deadline (408 frame, 504 reply), a read is a miss and
// a write is not stored: Next renders fresh output either way. An unknown tag
// expiration is left to `get`, which checks the soft tags itself. Tag and path
// invalidation never degrade; their errors stay errors.
const DEGRADED_STATUSES = new Set([408, 429, 504]);
// Cumulative counters, one per outcome; the log is a rate-limited summary.
export const cacheDegradation = { readMisses: 0, writesSkipped: 0, expirationsDeferred: 0 };
export const DEGRADATION_LOG_INTERVAL_MS = 10_000;
const degradationLog = { lastAt: -Infinity, logged: { ...cacheDegradation } };

// Test seam: forget when the last summary was written.
export function resetDegradationLog() {
  degradationLog.lastAt = -Infinity;
  degradationLog.logged = { ...cacheDegradation };
}

function degraded(counter, error) {
  if (!DEGRADED_STATUSES.has(error?.cacheStatus)) throw error;
  cacheDegradation[counter] += 1;
  const now = nowMs();
  if (now - degradationLog.lastAt < DEGRADATION_LOG_INTERVAL_MS) return;
  const since = {};
  for (const [name, total] of Object.entries(cacheDegradation)) since[name] = total - degradationLog.logged[name];
  degradationLog.lastAt = now;
  degradationLog.logged = { ...cacheDegradation };
  console.warn(JSON.stringify({ event: "brrrd.cache.degraded", status: error.cacheStatus,
    since, totals: { ...cacheDegradation } }));
}

export async function degradedCacheRead(read) {
  try {
    return { value: await read() };
  } catch (error) {
    degraded("readMisses", error);
    return { degraded: true };
  }
}

export async function degradedCacheWrite(write) {
  try {
    await write();
  } catch (error) {
    degraded("writesSkipped", error);
  }
}

// Native requests have finite I/O lifetimes. Own the complete operation, not
// just its RPC headers: serialization, response body consumption and finally
// cleanup can all continue after the foreground response has been consumed.
export function ownRequestWork(owner, promise) {
  if (typeof owner !== "function") throw new TypeError("request work owner is required");
  if (!promise || typeof promise.then !== "function") {
    throw new TypeError("request work must be a promise");
  }
  owner(promise);
  return promise;
}

export function createOwnedUseCacheHandler(handler, owner) {
  if (typeof owner !== "function") throw new TypeError("request work owner is required");
  for (const method of ["get", "set", "refreshTags", "getExpiration", "updateTags"]) {
    if (typeof handler?.[method] !== "function") throw new TypeError(`cache handler requires ${method}`);
  }
  return {
    get: (...args) => ownRequestWork(owner, handler.get(...args)),
    set: (...args) => ownRequestWork(owner, handler.set(...args)),
    refreshTags: (...args) => ownRequestWork(owner, handler.refreshTags(...args)),
    getExpiration: (...args) => ownRequestWork(owner, handler.getExpiration(...args)),
    updateTags: (...args) => ownRequestWork(owner, handler.updateTags(...args)),
  };
}

export function createOwnedIncrementalCacheHandler(Handler, owner) {
  if (typeof owner !== "function") throw new TypeError("request work owner is required");
  for (const method of ["get", "set", "revalidateTag"]) {
    if (typeof Handler?.prototype?.[method] !== "function") throw new TypeError(`IncrementalCache handler requires ${method}`);
  }
  return class OwnedIncrementalCacheHandler extends Handler {
    get(...args) { return ownRequestWork(owner, super.get(...args)); }
    set(...args) { return ownRequestWork(owner, super.set(...args)); }
    revalidateTag(...args) { return ownRequestWork(owner, super.revalidateTag(...args)); }
  };
}

function isNativeCacheExecution(binding) {
  return binding !== undefined || configuredNativeOwner !== undefined
    || globalThis.process?.env?.BRRRD_RUNTIME_ABI === 'workerd-node-v1';
}

export function nowMs() {
  const perf = globalThis.performance;
  if (
    perf
    && typeof perf.now === "function"
    && typeof perf.timeOrigin === "number"
  ) {
    return Math.round(perf.timeOrigin + perf.now());
  }
  return Date.now();
}

function streamFromBytes(bytes) {
  const valueBuf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(valueBuf);
      controller.close();
    },
  });
}

function bytesStartWith(bytes, prefix) {
  if (bytes.byteLength < prefix.byteLength) return false;
  for (let i = 0; i < prefix.byteLength; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

function encodeStoredEntry(entry, bytes) {
  const metadata = textEncoder.encode(JSON.stringify({
    tags: entry.tags || [],
    stale: entry.stale,
    timestamp: entry.timestamp,
    expire: entry.expire,
    revalidate: entry.revalidate,
  }));
  const out = new Uint8Array(
    ENVELOPE_MAGIC.byteLength + 4 + metadata.byteLength + bytes.byteLength,
  );
  out.set(ENVELOPE_MAGIC, 0);
  new DataView(out.buffer, out.byteOffset + ENVELOPE_MAGIC.byteLength, 4)
    .setUint32(0, metadata.byteLength, false);
  out.set(metadata, ENVELOPE_MAGIC.byteLength + 4);
  out.set(bytes, ENVELOPE_MAGIC.byteLength + 4 + metadata.byteLength);
  return out;
}

function decodeStoredEntry(bytes, fallbackTags, fallbackTimestamp) {
  const valueBuf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (!bytesStartWith(valueBuf, ENVELOPE_MAGIC)) {
    return {
      bytes: valueBuf,
      tags: fallbackTags || [],
      stale: 60,
      timestamp: fallbackTimestamp,
      expire: 3600,
      revalidate: 60,
    };
  }

  const headerOffset = ENVELOPE_MAGIC.byteLength;
  const headerLength = new DataView(
    valueBuf.buffer,
    valueBuf.byteOffset + headerOffset,
    4,
  ).getUint32(0, false);
  const bodyOffset = headerOffset + 4 + headerLength;
  const metadataBytes = valueBuf.subarray(headerOffset + 4, bodyOffset);
  const metadata = JSON.parse(textDecoder.decode(metadataBytes));
  return {
    bytes: valueBuf.subarray(bodyOffset),
    tags: Array.isArray(metadata.tags) ? metadata.tags : fallbackTags || [],
    stale: Number.isFinite(metadata.stale) ? metadata.stale : 60,
    timestamp: Number.isFinite(metadata.timestamp) ? metadata.timestamp : fallbackTimestamp,
    expire: Number.isFinite(metadata.expire) ? metadata.expire : 3600,
    revalidate: Number.isFinite(metadata.revalidate) ? metadata.revalidate : 60,
  };
}

async function bytesFromStream(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function maxMemoryTagState(tags, asOf = Infinity) {
  const out = { staleAtMs: 0, expiredAtMs: 0 };
  for (const tag of tags || []) {
    const state = memoryTagStates.get(tag);
    out.staleAtMs = Math.max(out.staleAtMs, state?.staleAtMs || 0);
    if (state?.expiredAtMs <= asOf) out.expiredAtMs = Math.max(out.expiredAtMs, state.expiredAtMs);
  }
  return out;
}

export function updateBuildTagsManifest(tags, { stale, expired }) {
  const manifest = globalThis.__brrrd_next_cache_tags_manifest;
  if (!manifest || typeof manifest.get !== "function" || typeof manifest.set !== "function") {
    return;
  }
  for (const tag of tags) {
    const state = { ...manifest.get(tag) };
    if (stale !== null) state.stale = stale;
    if (expired !== null) state.expired = expired;
    manifest.set(tag, state);
  }
}

function cacheEntryWithTagState(entry, tagState) {
  if (tagState.staleAtMs > entry.timestamp) {
    return {
      ...cacheEntryFromStored(entry),
      revalidate: -1,
    };
  }
  return cacheEntryFromStored(entry);
}

function memoryTagStateForEntry(entry, softTags, now) {
  return maxMemoryTagState([...entry.tags, ...(softTags || [])], now);
}

function isMemoryEntryExpired(entry, tagState, now) {
  if (entry.expire > 0 && now > entry.timestamp + entry.expire * 1000) return true;
  if (entry.revalidate > 0 && now > entry.timestamp + entry.revalidate * 1000) return true;
  return tagState.expiredAtMs > entry.timestamp;
}

function cacheEntryFromStored(stored) {
  return {
    value: streamFromBytes(stored.bytes),
    tags: stored.tags || [],
    stale: stored.stale,
    timestamp: stored.timestamp,
    expire: stored.expire,
    revalidate: stored.revalidate,
  };
}

function cloneCacheEntryForStorage(entry) {
  const [valueForCaller, valueForStorage] = entry.value.tee();
  entry.value = valueForCaller;
  return valueForStorage;
}

class BrrrdUseCacheHandler {
  constructor(binding) { this.binding = binding; }

  async get(cacheKey, softTags) {
    if (!isNativeCacheExecution(this.binding)) {
      const pending = buildPendingSets.get(cacheKey);
      if (pending) await pending;
    }

    const native = await nativeCacheBinding(this.binding);
    if (native) {
      const read = await degradedCacheRead(async () => {
        const publication = cacheTagPublication();
        const order = publication.issueRead();
        const hit = await native.get(cacheKey);
        publication.hydrate(hit?.tag_states, order);
        if (!hit) return undefined;
        const stored = decodeStoredEntry(hit.value, hit.tags || [], nowMs() - Math.floor((hit.age_secs || 0) * 1000));
        const state = await nativeTagState(native, [...stored.tags, ...(softTags || [])], nowMs);
        if (state.expiredAtMs > stored.timestamp) return undefined;
        return cacheEntryWithTagState(stored, state);
      });
      return read.value;
    }
    const entry = memoryEntries.get(cacheKey);
    if (!entry) return undefined;
    const now = nowMs();
    const state = memoryTagStateForEntry(entry, softTags, now);
    if (isMemoryEntryExpired(entry, state, now)) return undefined;
    return cacheEntryWithTagState(entry, state);
  }

  async set(cacheKey, pendingEntry) {
    const isNative = isNativeCacheExecution(this.binding);
    const setPromise = (async () => {
      const entry = await pendingEntry;
      const native = isNative ? await nativeCacheBinding(this.binding) : undefined;
      const bytes = await bytesFromStream(cloneCacheEntryForStorage(entry));
      const stored = {
        bytes,
        tags: entry.tags || [],
        stale: entry.stale,
        timestamp: entry.timestamp ?? nowMs(),
        expire: entry.expire,
        revalidate: entry.revalidate,
      };

      if (native) {
        await degradedCacheWrite(() => native.set(cacheKey, encodeStoredEntry(stored, bytes), stored.tags,
          stored.revalidate || 0));
        return;
      }
      memoryEntries.set(cacheKey, stored);
    })();
    if (isNative) return setPromise;
    buildPendingSets.set(cacheKey, setPromise);
    try {
      await setPromise;
    } finally {
      if (buildPendingSets.get(cacheKey) === setPromise) buildPendingSets.delete(cacheKey);
    }
  }

  async refreshTags() {
    // The brrrd backend and Node build fallback both check tags on read.
  }

  async getExpiration(tags) {
    const native = await nativeCacheBinding(this.binding);
    if (native) {
      // Infinity tells Next that `get` checks these soft tags itself (Next's
      // CacheHandler contract); native `get` does, and is a miss when it cannot.
      // 0 ("never revalidated") could revive an invalidated entry.
      try {
        return (await nativeTagState(native, tags)).expiredAtMs;
      } catch (error) {
        degraded("expirationsDeferred", error);
        return Infinity;
      }
    }
    return maxMemoryTagState(tags).expiredAtMs;
  }

  async updateTags(tags, durations) {
    const mutation = tagMutation(durations, nowMs());
    const native = await nativeCacheBinding(this.binding);
    if (native) return cacheTagPublication().update(native, tags, mutation);
    updateBuildTagsManifest(tags, mutation);
    for (const tag of tags) {
      const previous = memoryTagStates.get(tag);
      memoryTagStates.set(tag, {
        staleAtMs: mutation.stale ?? previous?.staleAtMs ?? 0,
        expiredAtMs: mutation.expired ?? previous?.expiredAtMs ?? 0,
      });
    }
  }
}

const buildCacheHandler = new BrrrdUseCacheHandler();
let useCacheHandler = buildCacheHandler;
let configuredNativeOwner;

export function configureNativeUseCacheHandler(owner) {
  if (configuredNativeOwner !== undefined) {
    if (configuredNativeOwner !== owner) throw new Error('competing native cache work owner');
    return useCacheHandler;
  }
  const owned = createOwnedUseCacheHandler(buildCacheHandler, owner);
  configuredNativeOwner = owner;
  useCacheHandler = owned;
  return useCacheHandler;
}

// Live exports keep bootstrap publication and Next's later dynamic import of
// this external module on the same owned handler. Node build never configures it.
export { BrrrdUseCacheHandler, useCacheHandler, useCacheHandler as default };


// The workerd-node-v1 cache transport. The caller supplies its real env binding;
// this helper owns no cache data, namespace, retry, or request-completion state.
export function createCacheBinding(binding) {
  if (!binding || typeof binding.fetch !== "function") {
    throw new TypeError("native BRRRD_CACHE binding is required");
  }
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  async function call(op, key, extra = {}, payload) {
    const metadata = encoder.encode(JSON.stringify({ op, key, ...extra }));
    if (metadata.byteLength > 65536) throw new RangeError("cache metadata exceeds 64KiB");
    if (payload !== undefined && !(payload instanceof Uint8Array)) {
      throw new TypeError("cache payload must be Uint8Array");
    }
    const bytes = payload === undefined ? new Uint8Array(0) : payload;
    const frame = new Uint8Array(4 + metadata.byteLength + bytes.byteLength);
    new DataView(frame.buffer).setUint32(0, metadata.byteLength, false);
    frame.set(metadata, 4);
    frame.set(bytes, 4 + metadata.byteLength);
    const response = await binding.fetch("http://cache/", { method: "POST", body: frame });
    if (op === "get" && response.status === 404) {
      // A miss has nothing to read; release the reply instead of leaving it
      // unread. Releasing is best effort: it never turns the miss into an error.
      try { await response.body?.cancel(); } catch { /* the miss stands */ }
      return null;
    }
    if (!response.ok) {
      const body = await response.json();
      const error = new Error(body.error || `cache binding failed: ${response.status}`);
      error.cacheStatus = response.status;
      throw error;
    }
    if (op !== "get") return response.json();
    const body = await response.arrayBuffer();
    if (body.byteLength < 4) throw new Error("cache reply has no metadata length");
    const length = new DataView(body).getUint32(0, false);
    if (length > body.byteLength - 4) throw new Error("cache reply metadata is truncated");
    return { ...JSON.parse(decoder.decode(new Uint8Array(body, 4, length))),
      value: new Uint8Array(body, 4 + length) };
  }
  return {
    get: key => call("get", key),
    set: (key, value, tags = [], ttl = 0) => call("set", key, { tags, ttl }, value),
    commitTag: (key, { stale = null, expired = null } = {}) => call("commit_tag", key, { stale, expired }),
    tagSnapshot: key => call("tag_snapshot", key),
    tagSnapshots: tags => call("tag_snapshots", undefined, { tags }),
    revalidatePath: key => call("revalidate_path", key),
  };
}


// Native mode has one explicit ABI and requires the real official env capability.
// Import is lazy so Next's build-time handler never requires a workerd-only module.
export async function nativeCacheBinding(binding) {
  if (binding !== undefined) return createCacheBinding(binding);
  if (!isNativeCacheExecution(binding)) return undefined;
  // Next's build/edge scanner must leave this native-only built-in to workerd.
  const workersModule = 'cloudflare:workers';
  const { env } = await import(/* webpackIgnore: true */ workersModule);
  return createCacheBinding(env?.BRRRD_CACHE);
}

// One native read for every tag of an entry: the ledger answers them together,
// in request order, from one read point.
export async function nativeTagState(cache, tags, expirationCutoff) {
  const publication = cacheTagPublication();
  // recordedExpiredAtMs leaves out tags whose only expiry is the ledger start.
  const result = { staleAtMs: 0, expiredAtMs: 0, recordedExpiredAtMs: 0 };
  const unique = [...new Set(tags || [])];
  if (unique.length === 0) return result;
  const order = publication.issueRead();
  const snapshots = (await cache.tagSnapshots(unique))?.snapshots;
  if (!Array.isArray(snapshots) || snapshots.length !== unique.length) {
    throw new Error('cache tag snapshots invalid');
  }
  snapshots.forEach((state, index) => {
    if (state?.status !== 'committed' || state.tag !== unique[index]) {
      throw new Error(`cache tag snapshot ${state?.status || 'invalid'}`);
    }
  });
  publication.hydrate(snapshots, order);
  // Eligibility checks only consider elapsed expirations. A future expiry on
  // one tag must not mask an already-expired tag on the same entry.
  const asOf = expirationCutoff?.() ?? Infinity;
  for (const tag of unique) {
    const published = publication.read(tag);
    result.staleAtMs = Math.max(result.staleAtMs, published.stale);
    if (published.expired <= asOf) {
      result.expiredAtMs = Math.max(result.expiredAtMs, published.expired);
      if (published.recorded) result.recordedExpiredAtMs = Math.max(result.recordedExpiredAtMs, published.expired);
    }
  }
  return result;
}
