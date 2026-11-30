import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import * as esbuild from "esbuild";
import { cacheBindingFixture } from "./fixtures/cache-binding.mjs";

import useCacheHandler, {
  BrrrdUseCacheHandler,
  useCacheHandler as namedUseCacheHandler,
} from "@brrrd/adapter/use-cache-handler";
import IncrementalCacheHandler from "@brrrd/adapter/incremental-cache-handler";

const repoRoot = path.resolve(import.meta.dirname, "..");

async function bytesFromStream(stream) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function entry(bytes, tags = []) {
  return {
    value: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
    tags,
    stale: 60,
    timestamp: Date.now(),
    expire: 3600,
    revalidate: 3600,
  };
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `brrrd-${prefix}-`));
}

function cacheFs() {
  return {
    existsSync: fs.existsSync,
    readFile: fs.promises.readFile,
    readFileSync: fs.readFileSync,
    writeFile: (file, data) => fs.promises.writeFile(file, data),
    mkdir: (dir) => fs.promises.mkdir(dir, { recursive: true }),
    stat: fs.promises.stat,
  };
}

async function freshIncrementalCacheHandlerClass() {
  const url = pathToFileURL(path.join(repoRoot, "runtime/incremental-cache-handler.mjs"));
  url.search = `fresh=${Date.now()}-${Math.random()}`;
  return (await import(url.href)).BrrrdIncrementalCacheHandler;
}

test("cache handlers mirror tag invalidations into Next tags manifest", async () => {
  const previousManifest = globalThis.__brrrd_next_cache_tags_manifest;
  const manifest = new Map();
  try {
    globalThis.__brrrd_next_cache_tags_manifest = manifest;

    await useCacheHandler.updateTags(["tag:use-cache"]);
    assert.ok(manifest.get("tag:use-cache").expired > 0);

    await useCacheHandler.updateTags(["tag:profile"], { expire: 7 });
    assert.ok(manifest.get("tag:profile").stale > 0);
    assert.ok(manifest.get("tag:profile").expired >= manifest.get("tag:profile").stale);

    const incrementalCache = new IncrementalCacheHandler();
    await incrementalCache.revalidateTag(["tag:incremental-cache"]);
    assert.ok(manifest.get("tag:incremental-cache").expired > 0);
  } finally {
    if (previousManifest === undefined) {
      delete globalThis.__brrrd_next_cache_tags_manifest;
    } else {
      globalThis.__brrrd_next_cache_tags_manifest = previousManifest;
    }
  }
});

test("use cache exports a handler object and existing subpaths keep their module identity", async () => {
  assert.equal(useCacheHandler, namedUseCacheHandler);
  assert.equal((await import("@brrrd/adapter/cache-handler")).default, useCacheHandler);
  assert.equal((await import("@brrrd/adapter/cache-handler-legacy")).default, IncrementalCacheHandler);
  assert.ok(useCacheHandler instanceof BrrrdUseCacheHandler);
  for (const method of ["get", "set", "refreshTags", "getExpiration", "updateTags"]) {
    assert.equal(typeof useCacheHandler[method], "function");
  }
});

test("IncrementalCache handler persists build-time fetch cache entries to disk", async () => {
  const tmp = tempDir("incremental-cache-build-fetch-");
  const serverDistDir = path.join(tmp, ".next", "server");
  const FirstHandler = await freshIncrementalCacheHandlerClass();
  const first = new FirstHandler({
    fs: cacheFs(),
    flushToDisk: true,
    serverDistDir,
  });

  await first.set(
    "fetch-key",
    {
      kind: "FETCH",
      data: {
        headers: {},
        body: "cached fetch payload",
        status: 200,
        url: "https://example.test/data",
      },
      revalidate: 900,
    },
    {
      fetchCache: true,
      tags: ["tag:fetch"],
      revalidate: 900,
    },
  );

  const SecondHandler = await freshIncrementalCacheHandlerClass();
  const second = new SecondHandler({
    fs: cacheFs(),
    flushToDisk: true,
    serverDistDir,
  });
  const hit = await second.get("fetch-key", {
    kind: "FETCH",
    tags: ["tag:fetch"],
    softTags: [],
  });

  assert.ok(hit);
  assert.equal(hit.value.kind, "FETCH");
  assert.equal(hit.value.data.body, "cached fetch payload");
  assert.deepEqual(hit.value.tags, ["tag:fetch"]);
});

test("IncrementalCache handler persists build-time app page entries to disk", async () => {
  const tmp = tempDir("incremental-cache-build-app-page-");
  const serverDistDir = path.join(tmp, ".next", "server");
  const FirstHandler = await freshIncrementalCacheHandlerClass();
  const first = new FirstHandler({
    fs: cacheFs(),
    flushToDisk: true,
    serverDistDir,
  });

  await first.set(
    "/",
    {
      kind: "APP_PAGE",
      html: "<html><body>shell</body></html>",
      rscData: Buffer.from("full-rsc"),
      postponed: "postponed-state",
      headers: { "x-next-cache-tags": "tag:page" },
      status: 200,
      segmentData: new Map([
        ["/__PAGE__", Buffer.from("segment-rsc")],
      ]),
    },
    {
      isRoutePPREnabled: true,
      isFallback: false,
    },
  );

  const SecondHandler = await freshIncrementalCacheHandlerClass();
  const second = new SecondHandler({
    fs: cacheFs(),
    flushToDisk: true,
    serverDistDir,
  });
  const hit = await second.get("/", {
    kind: "APP_PAGE",
    isRoutePPREnabled: true,
    isFallback: false,
  });

  assert.ok(hit);
  assert.equal(hit.value.kind, "APP_PAGE");
  assert.equal(hit.value.html, "<html><body>shell</body></html>");
  assert.equal(hit.value.postponed, "postponed-state");
  assert.equal(hit.value.segmentData.get("/__PAGE__").toString(), "segment-rsc");
});

test("IncrementalCache handler reads build-time PPR APP_PAGE entries from serverDistDir", async () => {
  const root = tempDir("incremental-cache-app-page");
  try {
    const serverDistDir = path.join(root, ".next", "server");
    const appDir = path.join(serverDistDir, "app");
    fs.mkdirSync(path.join(appDir, "🎉.segments", "_tree"), { recursive: true });
    fs.mkdirSync(path.join(appDir, "🎉.segments", "$d$slug"), { recursive: true });
    fs.writeFileSync(path.join(appDir, "🎉.html"), "<main>shell</main>", "utf8");
    fs.writeFileSync(
      path.join(appDir, "🎉.meta"),
      JSON.stringify({
        status: 200,
        headers: {
          "x-next-cache-tags": "_N_T_/%F0%9F%8E%89,tag:page",
        },
        postponed: "postponed-state",
        segmentPaths: ["/_tree", "/$d$slug/__PAGE__"],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(appDir, "🎉.segments", "_tree.segment.rsc"),
      "tree",
    );
    fs.writeFileSync(
      path.join(appDir, "🎉.segments", "$d$slug", "__PAGE__.segment.rsc"),
      "page",
    );

    globalThis.__brrrd_next_cache_tags_manifest = new Map();
    const { binding: cacheBinding } = cacheBindingFixture();
    const incrementalCache = new IncrementalCacheHandler({ serverDistDir, cacheBinding });
    const hit = await incrementalCache.get("/%F0%9F%8E%89", {
      kind: "APP_PAGE",
      isRoutePPREnabled: true,
      isFallback: false,
    });

    assert.ok(hit);
    assert.equal(hit.value.kind, "APP_PAGE");
    assert.equal(hit.value.html, "<main>shell</main>");
    assert.equal(hit.value.rscData, undefined);
    assert.equal(hit.value.postponed, "postponed-state");
    assert.equal(hit.value.status, 200);
    assert.equal(hit.value.headers["x-next-cache-tags"], "_N_T_/%F0%9F%8E%89,tag:page");
    assert.deepEqual(Array.from(hit.value.segmentData.keys()), ["/_tree", "/$d$slug/__PAGE__"]);
    assert.equal(hit.value.segmentData.get("/_tree").toString(), "tree");
    assert.equal(hit.value.segmentData.get("/$d$slug/__PAGE__").toString(), "page");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("IncrementalCache handler resolves dynamic build-time PPR APP_PAGE templates for concrete params", async () => {
  const root = tempDir("incremental-cache-dynamic-app-page");
  try {
    const serverDistDir = path.join(root, ".next", "server");
    const appDir = path.join(serverDistDir, "app");
    fs.mkdirSync(path.join(appDir, "[teamSlug]", "[project].segments", "$d$teamSlug", "$d$project"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(appDir, "[teamSlug]", "[project].html"),
      "<main>team project shell</main>",
      "utf8",
    );
    fs.writeFileSync(
      path.join(appDir, "[teamSlug]", "[project].meta"),
      JSON.stringify({
        status: 200,
        headers: {
          "x-next-cache-tags": "_N_T_/[teamSlug]/[project],tag:page",
        },
        postponed: "postponed-state",
        segmentPaths: ["/$d$teamSlug/$d$project/__PAGE__"],
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(
        appDir,
        "[teamSlug]",
        "[project].segments",
        "$d$teamSlug",
        "$d$project",
        "__PAGE__.segment.rsc",
      ),
      "dynamic-page-segment",
    );

    globalThis.__brrrd_next_cache_tags_manifest = new Map();
    const { binding: cacheBinding } = cacheBindingFixture();
    const incrementalCache = new IncrementalCacheHandler({ serverDistDir, cacheBinding });
    const hit = await incrementalCache.get("/acme/dashboard", {
      kind: "APP_PAGE",
      isRoutePPREnabled: true,
      isFallback: false,
    });

    assert.ok(hit);
    assert.equal(hit.value.kind, "APP_PAGE");
    assert.equal(hit.value.html, "<main>team project shell</main>");
    assert.equal(hit.value.postponed, "postponed-state");
    assert.equal(hit.value.status, 200);
    assert.equal(
      hit.value.segmentData.get("/$d$teamSlug/$d$project/__PAGE__").toString(),
      "dynamic-page-segment",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("IncrementalCache handler is safe for edge webpack scans", async () => {
  const source = path.join(repoRoot, "runtime", "incremental-cache-handler.mjs");

  await esbuild.build({
    entryPoints: [source],
    bundle: true,
    platform: "browser",
    format: "esm",
    write: false,
    logLevel: "silent",
  });
});

test('Node build get still waits for its local pending cache producer', {timeout:1000},async()=>{
  const { BrrrdUseCacheHandler }=await import('../runtime/use-cache-handler.mjs');const handler=new BrrrdUseCacheHandler();
  let release;const pending=new Promise(resolve=>{release=resolve;});let completed=false;
  const write=handler.set('node-build-pending-contract',pending);
  const read=handler.get('node-build-pending-contract',[]).then(value=>{completed=true;return value;});
  await new Promise(resolve=>setImmediate(resolve));assert.equal(completed,false);
  release({value:new ReadableStream({start(c){c.enqueue(new Uint8Array([42]));c.close();}}),tags:[],stale:60,timestamp:Date.now(),expire:3600,revalidate:60});
  await write;assert.ok(await read);
});

for (const mode of ["Node build", "workerd binding"]) {
  test(`use cache contract with the ${mode}`, async () => {
    globalThis.__brrrd_next_cache_tags_manifest = new Map();
    const binding = mode === "workerd binding" ? cacheBindingFixture().binding : undefined;
    const handler = new BrrrdUseCacheHandler(binding);
    const key = `useCache-contract-${mode}`;
    const hardTag = `hard-${mode}`;
    const softTag = `soft-${mode}`;
    const bytes = new Uint8Array([0, 255, 128, 10]);
    const original = entry(bytes, [hardTag]);
    original.timestamp -= 1000;

    assert.equal(await handler.get(key, []), undefined);
    await handler.set(key, Promise.resolve(original));
    assert.deepEqual(await bytesFromStream(original.value), bytes);
    const hit = await handler.get(key, []);
    assert.deepEqual(await bytesFromStream(hit.value), bytes);
    for (const field of ["tags", "stale", "timestamp", "expire", "revalidate"]) {
      assert.deepEqual(hit[field], original[field]);
    }

    await handler.updateTags([hardTag], { expire: 60 });
    assert.equal((await handler.get(key, [])).revalidate, -1);
    assert.ok(await handler.getExpiration([hardTag]) > Date.now());
    await handler.updateTags([softTag]);
    assert.equal(await handler.get(key, [softTag]), undefined);
    await handler.updateTags([hardTag]);
    assert.equal(await handler.get(key, []), undefined);
  });

  test(`incremental FETCH cache contract with the ${mode}`, async () => {
    globalThis.__brrrd_next_cache_tags_manifest = new Map();
    const cacheBinding = mode === "workerd binding" ? cacheBindingFixture().binding : undefined;
    const handler = new IncrementalCacheHandler({ cacheBinding });
    const key = `fetch-contract-${mode}`;
    const stored = `stored-${mode}`;
    const added = `added-${mode}`;
    const soft = `soft-${mode}`;
    const data = { kind: "FETCH", data: { body: "cached" }, tags: [stored], revalidate: 60 };
    const ctx = { kind: "FETCH", tags: [stored], revalidate: 60 };
    assert.equal(await handler.get(key, ctx), null);
    await handler.set(key, data, ctx);
    const hit = await handler.get(key, { ...ctx, tags: [stored, added] });
    assert.deepEqual(hit.value, { ...data, tags: [stored, added] });
    assert.deepEqual((await handler.get(key, ctx)).value.tags, [stored, added]);

    await handler.revalidateTag(soft);
    assert.equal(await handler.get(key, { ...ctx, softTags: [soft] }), null);
    await handler.revalidateTag(added);
    assert.equal(await handler.get(key, ctx), null);
  });
}
