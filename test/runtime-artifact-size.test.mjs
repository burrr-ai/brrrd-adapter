import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createArtifactPlan, executeArtifactPlan, manifestArtifacts } from "../dist/artifact-planner.js";
import { clientManifestStub, emitClientManifestData } from "../dist/compatibility/next-client-manifest.js";
import { bundleAppHandler } from "../dist/bundler.js";
import { checkExternalAliasPreflight } from "../dist/external-preflight.js";
import { createNextBuildModel } from "../dist/model.js";

const emptySupplement = {
  staticResponseMeta: [], dynamicPrerenderRoutes: [], appPrerenderDataRoutes: [],
  pprSegmentPrefetchRoutes: [], staticRouteSupplement: [], pprPages: [],
};

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brrrd-runtime-artifact-size-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const distDir = path.join(root, ".next");
  const outDir = path.join(root, "dist", "brrrd");
  const write = (rel, contents) => {
    const file = path.join(distDir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
    return file;
  };
  const trace = (entry, files) => fs.writeFileSync(`${entry}.nft.json`, JSON.stringify({
    version: 1,
    files: files.map((file) => path.relative(path.dirname(entry), file)),
  }));
  const packagePaths = (outputs, options) => manifestArtifacts(createArtifactPlan(
    createNextBuildModel({
      projectDir: root, repoRoot: root, distDir, config: {},
      nextVersion: "16.4.6", buildId: "test-build",
      outputs: {
        pages: [], appPages: outputs, appRoutes: [], pagesApi: [],
        prerenders: [], staticFiles: [],
      },
    }),
    emptySupplement, outDir, { hasAppBundle: false, ...options },
  )).map((artifact) => artifact.packagePath);
  return { root, distDir, outDir, write, trace, packagePaths };
}

test("chunks linked into the app bundle are not packaged again", (t) => {
  const f = fixture(t);
  const page = f.write("server/app/page.js", "module.exports = {};\n");
  const instrumentation = f.write("server/instrumentation.js", "module.exports = {};\n");
  const runtime = f.write("server/chunks/[turbopack]_runtime.js", "module.exports = {};\n");
  const pageChunk = f.write("server/chunks/ssr/page.js", "module.exports = [];\n");
  const untraced = f.write("server/chunks/ssr/untraced.js", "module.exports = [];\n");
  const shared = f.write("server/chunks/shared.js", "module.exports = [];\n");
  const hook = f.write("server/chunks/instrumentation.js", "module.exports = [];\n");
  const data = f.write("server/chunks/static/media/data.json", "{}\n");
  f.trace(page, [runtime, pageChunk, shared, data]);
  f.trace(instrumentation, [runtime, shared, hook]);
  const output = {
    id: "/", pathname: "/", filePath: page,
    // Next lists the instrumentation hook and its chunks in every route's assets.
    assets: Object.fromEntries([instrumentation, runtime, shared, hook, pageChunk].map((file) => (
      [path.relative(f.root, file), file]
    ))),
  };

  const both = (rel) => [`runtime/.next/server/chunks/${rel}`, `runtime/chunks/${rel}`];
  const unlinked = f.packagePaths([output], {});
  for (const rel of ["ssr/page.js", "ssr/untraced.js", "shared.js", "instrumentation.js"]) {
    for (const packagePath of both(rel)) assert.ok(unlinked.includes(packagePath), packagePath);
  }

  const linked = f.packagePaths([output], {
    linkedFiles: [pageChunk, untraced, shared, hook],
    bundledEntries: [page],
  });
  for (const rel of ["ssr/page.js", "ssr/untraced.js"]) {
    for (const packagePath of both(rel)) assert.ok(!linked.includes(packagePath), packagePath);
  }
  // Next requires server/instrumentation.js from disk, so its chunks stay.
  for (const rel of ["shared.js", "instrumentation.js", "[turbopack]_runtime.js", "static/media/data.json"]) {
    for (const packagePath of both(rel)) assert.ok(linked.includes(packagePath), packagePath);
  }
  assert.ok(linked.includes("runtime/.next/server/instrumentation.js"));
});

test("the Turbopack graph reports the chunks it links, and only when a bundled entry uses it", async (t) => {
  const f = fixture(t);
  f.write("package.json", '{"type":"commonjs"}');
  const runtime = path.join(f.distDir, "server/chunks/ssr/[turbopack]_runtime.js");
  fs.mkdirSync(path.dirname(runtime), { recursive: true });
  fs.copyFileSync(
    fileURLToPath(new URL("./fixtures/turbopack-node-runtime.js", import.meta.url)),
    runtime,
  );
  const a = f.write("server/chunks/ssr/a.js", 'module.exports = ["a", c => { c.v(1); }];');
  const unused = f.write("server/chunks/unused.js", 'module.exports = ["unused", c => { c.v(2); }];');
  const entry = f.write("server/entry.cjs", `
const R = require('./chunks/ssr/[turbopack]_runtime.js')('server/entry.cjs');
R.c('server/chunks/ssr/a.js');
exports.handler = (_req, res) => res.end(String(R.m('a').exports));`);
  const plain = f.write("server/plain.cjs", "exports.handler = (_req, res) => res.end('plain');");
  const ctx = { projectDir: f.root, distDir: f.distDir, outDir: f.outDir, buildId: "test" };

  const turbopack = await bundleAppHandler([{ id: "probe", filePath: entry }], ctx);
  assert.deepEqual([...turbopack.linkedFiles].sort(), [a, unused].sort());

  const webpack = await bundleAppHandler([{ id: "plain", filePath: plain }], ctx);
  assert.deepEqual(webpack.linkedFiles, []);
});

test("build-only App Router entry JSON is not packaged", (t) => {
  const f = fixture(t);
  const page = f.write("server/app/dashboard/page.js", "module.exports = {};\n");
  f.trace(page, []);
  for (const name of [
    "app-paths-manifest.json", "build-manifest.json", "next-font-manifest.json",
    "server-reference-manifest.json", "react-loadable-manifest.json",
  ]) f.write(`server/app/dashboard/page/${name}`, "{}\n");
  f.write("server/app/dashboard.meta", "{}\n");
  f.write("server/app/data.json", "{}\n");
  f.write("server/route-cache/owner/entry.json", "{}\n");

  const paths = f.packagePaths([{ id: "/dashboard", pathname: "/dashboard", filePath: page, assets: {} }], {});
  const app = "runtime/.next/server/app";
  for (const rel of [
    "dashboard/page.js.nft.json",
    "dashboard/page/app-paths-manifest.json",
    "dashboard/page/build-manifest.json",
    "dashboard/page/next-font-manifest.json",
    "dashboard/page/server-reference-manifest.json",
  ]) assert.ok(!paths.includes(`${app}/${rel}`), rel);
  // Turbopack builds read this one from the entry directory while serving.
  assert.ok(paths.includes(`${app}/dashboard/page/react-loadable-manifest.json`));
  assert.ok(paths.includes(`${app}/dashboard.meta`));
  assert.ok(paths.includes(`${app}/data.json`));
  assert.ok(paths.includes("runtime/.next/server/route-cache/owner/entry.json"));
});

test("external alias preflight reads chunks that exist only in the app bundle", (t) => {
  const f = fixture(t);
  const bundle = path.join(f.outDir, "bundles", "app.js");
  fs.mkdirSync(path.dirname(bundle), { recursive: true });
  fs.writeFileSync(bundle, 'e.y("@libsql/client-7664182d7c51b711/web");\n');
  const { unresolved } = checkExternalAliasPreflight(f.outDir);
  assert.deepEqual(unresolved.map((ref) => ref.alias), ["@libsql/client-7664182d7c51b711"]);
});

test("external alias preflight detects minified imports in the app bundle", (t) => {
  const f = fixture(t);
  const bundle = path.join(f.outDir, "bundles", "app.js");
  const alias = "@libsql/client-7664182d7c51b711";
  fs.mkdirSync(path.dirname(bundle), { recursive: true });
  fs.writeFileSync(bundle, [
    `import { a } from "${alias}/spaced";`,
    `import{b}from"${alias}/minified";`,
    `import"${alias}/side-effect";`,
    `import("${alias}/dynamic");`,
    `otherfrom\`${alias}/ignored\`;`,
    `$import\`${alias}/ignored\`;`,
  ].join("\n"));
  const { unresolved } = checkExternalAliasPreflight(f.outDir);
  assert.deepEqual(unresolved.map((ref) => ref.specifier), [
    `${alias}/spaced`, `${alias}/minified`, `${alias}/side-effect`, `${alias}/dynamic`,
  ]);
});

test("a client reference manifest with a client-data record ships as a hash stub", (t) => {
  const f = fixture(t);
  const source = 'globalThis.__RSC_MANIFEST=(globalThis.__RSC_MANIFEST||{});globalThis.__RSC_MANIFEST["/page"]={"clientModules":{}};';
  const page = f.write("server/app/page.js", "module.exports = {};\n");
  f.write("server/app/page_client-reference-manifest.js", source);
  const model = createNextBuildModel({
    projectDir: f.root, repoRoot: f.root, distDir: f.distDir, config: {},
    nextVersion: "16.4.6", buildId: "test-build",
    outputs: {
      pages: [], appPages: [{ id: "/", pathname: "/", filePath: page, assets: {} }],
      appRoutes: [], pagesApi: [], prerenders: [], staticFiles: [],
    },
  });
  const packagePath = "runtime/.next/server/app/page_client-reference-manifest.js";
  const packaged = () => {
    fs.rmSync(path.join(f.outDir, packagePath), { force: true });
    executeArtifactPlan(createArtifactPlan(model, emptySupplement, f.outDir, { hasAppBundle: false }), f.outDir);
    return fs.readFileSync(path.join(f.outDir, packagePath), "utf8");
  };

  // Without a record the runtime would have to evaluate the source itself.
  assert.equal(packaged(), source);

  emitClientManifestData({ projectDir: f.root, distDir: f.distDir, outDir: f.outDir, buildId: "test-build" });
  assert.equal(packaged(), clientManifestStub(source));
  assert.ok(fs.existsSync(path.join(f.outDir, `${packagePath}.brrrd-client-data.json`)));
});
