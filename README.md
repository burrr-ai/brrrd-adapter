# @brrrd/adapter

Next.js build adapter that packages a Next app for the **brrrd** runtime (the
comwit.io deployment plane). On `next build` it emits a `dist/brrrd/` package
(manifest + bundled handlers + static + runtime) that `brrrd-fleet deploy` ships.

**0.2.x targets workerd only.** Deno maintenance stays on the 0.1.x line.
Packages declare `execution.abi = workerd-node-v1` and require a matching native
brrrd runtime. The current native profile is qualified with Next.js 16.4.6;
the adapter API peer range starts at Next.js 16.2.

**Edge runtime is unsupported in 0.2.x.** Builds fail with all affected Next
outputs listed before writing `dist/brrrd/`. For App Router pages/routes, remove
`runtime = 'edge'` (including inherited layout config) or set it to `'nodejs'`.
For Pages Router pages, remove the Edge/`experimental-edge` runtime declaration.
Pages Router Edge APIs also need a `(req, res)` handler, or migration to an App
Router route handler; removing the declaration alone is insufficient. Rename
Edge `middleware.ts` to `proxy.ts` (and its `middleware` export to `proxy`), or set
`config.runtime = 'nodejs'` in `middleware.ts`.

Node routes can use `next/og` for dynamic Open Graph images and generated
metadata icons with webpack or Turbopack. The adapter packages Next's resvg and
Yoga Wasm modules and bundles its default Geist font. `ImageResponse` still
accepts custom font bytes. Rebuild with this adapter and use a brrrd runtime
that supports `execution.wasmModulesV1` to enable the compiled imports. Image
rendering runs within the worker's CPU and isolate memory budgets.

Node Turbopack chunks and static package imports are linked into one esbuild
graph. Chunk factories remain lazy and share dependency instances. The runtime
still supplies the admitted filesystem roots for asset paths and file metadata.
Node bundles enable both workerd and node export conditions. Each package's
exports key order determines which matching branch is selected.

Next import readiness is tracked only by the current work-unit's cache signal.
The adapter does not retain Next's process-wide import signal or its timers.
An import started outside that work unit, including a cached import Promise from
another request or an earlier prerender, is not added to a later render's signal.
Dynamic SSR/API code still awaits that Promise. Cache Components warming and PPR
may produce fewer static results or fail static validation in this case.

CI tests the locked Next.js and @next/routing 16.4.6 fixtures. The official
deploy harness resolves its configured Next.js range to a release tag. Prerender bodies and public RSC
URLs use the Adapter API metadata, including Next 16.4's owner-scoped
`server/route-cache` storage.

PPR HTML requests use complete runtime rendering because brrrd cannot concatenate
the prerendered shell and resumed HTML. RSC resume metadata and segment prefetch
artifacts remain available.

## Architecture direction

This repository publishes `@brrrd/adapter`.

The adapter should behave as a **Next build-output compiler**, not as a pile of
case-specific `.next` copy rules. Its build pipeline is expected to normalize
Next's `onBuildComplete(ctx)` contract into:

```txt
NextBuildModel
  -> RoutingCompiler
  -> ArtifactPlanner
  -> RuntimeDependencyPolicy
  -> CompatibilityValidator
  -> BrrrdManifestEmitter
```

`ctx.routing` and `ctx.outputs` are the primary source of truth. Raw `.next`
manifests may be read only through a supplementary layer for validation or gaps
not exposed by the Adapter API. Changes to the manifest and execution ABI must
be verified against the matching native runtime.

Routing regexes come from the `sourceRegex` field on each `ctx.routing` phase
entry (`beforeFiles[]`, `afterFiles[]`, `dynamicRoutes[]`, etc.) whenever Next
provides one. Some Adapter API outputs currently omit a `dynamicRoutes[]` entry
for a dynamic request output, so the routing compiler has a narrow fallback that
uses Next's own `route-regex` compiler for that pathname. Do not add ad-hoc
regex generation at call sites, and do not assume a top-level
`ctx.routing.sourceRegex` field.

Pages Router automatic static optimization can emit dynamic static templates
such as `/[post]` or `/[post]/[cmnt]`. Those are not literal bracket URL paths:
the routing compiler registers them with Next's route-regex semantics while the
artifact planner still stores the template under a collision-safe static path.
For i18n SSG, default-locale files such as `/en/posts/a` and their
`/_next/data/<build>/en/...` JSON siblings also get public unprefixed aliases
(`/posts/a`, `/_next/data/<build>/...`) that point at the same stored artifact.

The emitted brrrd manifest is coupled to the runtime schema. A schema-breaking
adapter release must be tested with the matching brrrd runtime/fleet build before
publish/deploy is considered complete. The minimum manifest contract is
`schemaVersion`, `build`, `routes[]`, phase-aware `routing`,
`artifacts[].packagePath`, optional Node `middleware`, and
`compatibility`.

## Releases

Tags `vX.Y.Z` publish to npm under `latest`. Prerelease tags such as
`v0.2.0-rc.0` publish under `next` for gradual adoption
(`pnpm add @brrrd/adapter@next`); a prerelease is promoted by publishing the
final `vX.Y.Z` tag, since the trusted-publishing release workflow cannot move
dist-tags.

## Use

```sh
pnpm add @brrrd/adapter
```

`next.config.ts`:

```ts
import type { NextConfig } from "next";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const nextConfig: NextConfig = {
  adapterPath: require.resolve("@brrrd/adapter"),
};
export default nextConfig;
```

Then `next build` produces `dist/brrrd/`. Deploy it with `brrrd-fleet deploy
--package dist/brrrd ...`.

The package omits generated Next server JavaScript source maps from automatically
collected runtime files, including traced dependencies and both server chunk
locations. The original maps remain in Next's build directory for separate
debugging or error-reporting uploads; deployed server stack traces therefore use
compiled code locations. Public/browser source maps and application `.map` data
files are preserved.

Turbopack server chunks linked into `bundles/app.js` are loaded from the bundle,
so the package does not carry them a second time under `runtime/`. A chunk stays
at both runtime chunk locations when an entry outside the bundle traces it:
Next requires `server/instrumentation.js` from the filesystem, and that file
reads its chunks from disk. Webpack chunks are loaded from the filesystem and are
always packaged. The build-time `*.nft.json` traces and the per-entry manifests
that Turbopack merges into root manifests are not packaged either.

`bundles/app.js` is written with whitespace minified, because esbuild otherwise
re-expands the minified chunks it links. Identifiers and syntax are unchanged.
Each `*_client-reference-manifest.js` under `runtime/` is a one-line stub that
carries the SHA-256 of the manifest Next built. Its value ships once, in the
`.brrrd-client-data.json` record beside it, and the manifest loader checks the
record against that hash.

During `modifyConfig`, the adapter materializes its cache handler support files
under `node_modules/.cache/@brrrd/adapter/` inside the app project. Both bundlers
use the adapter's IncrementalCache during the build. Webpack uses the adapter's
`cacheHandlers.default` for Cache Components, and Turbopack uses Next's
default build cache because injecting this option breaks its Edge template.
Both bundles install the adapter's workerd handlers when serving.

The source modules are `runtime/use-cache-handler.mjs` for `cacheHandlers`
and `runtime/incremental-cache-handler.mjs` for `cacheHandler` (ISR, fetch
caching, and `unstable_cache`). The `workerd-node-v1` artifact paths remain
`cache-handler.mjs` and `cache-handler-legacy.mjs` because brrrd validates
them. The earlier npm subpaths still resolve to the renamed modules.

### Conventions for apps on the platform

- **Database**: use libSQL (Louhi), not a Cloudflare/Workers binding —
  `@tursodatabase/serverless/compat` + `drizzle-orm/libsql/web`, reading your
  `DATABASE_URL` / `DATABASE_AUTH_TOKEN` from the brrrd env bundle.
- **No native `.node` addons** in the served request path. `next/og` image
  routes are handled through Next's WASM fallback path, so they do not need
  `export const runtime = "edge"` just to avoid optional `sharp` traces.
- **Image config**: the adapter preserves Next's image rendering config. Use
  `images.unoptimized` or a custom loader for assets that would go through
  `/_next/image`, which returns 501 in the native runtime.
- **Middleware matcher**: standard Next matcher regexes, including common
  negative-lookahead patterns such as `/((?!api|...).*)`, are supported by the
  brrrd runtime.

### Next compatibility policies

The adapter keeps platform-specific Next built-in fixes in `src/compatibility/`
instead of scattering one-off branches through the build pipeline. Current
policies:

- `next/og`: routes using `ImageResponse` use Next's WASM renderer fallback.
  Optional traced `sharp` native files are excluded, and the edge/WASM renderer
  plus its fallback font are bundled into the request handler for isolates.

Next server runtime dependency handling lives in `src/runtime-dependency-policy.ts`.
It owns brrrd-provided Node builtins, always-external platform stubs, and
missing bare `require()` calls emitted by Next's generated build output or
Next's own runtime package. Resolved packages are bundled or packaged normally;
unresolved runtime-only requires are left as Node-shaped runtime
`MODULE_NOT_FOUND` behavior instead of failing esbuild at adapter compile time.
Direct missing app dependencies still fail the adapter build.

> Version note: the adapter's manifest format is coupled to the brrrd runtime
> version. Use an adapter release that matches your deployed runtime.

## Next official adapter harness

This repo includes the deploy/logs/cleanup script contract expected by Next's
official adapter harness:

- `scripts/e2e-deploy.sh`
- `scripts/e2e-logs.sh`
- `scripts/e2e-cleanup.sh`
- `.github/workflows/next-adapter-harness.yml`

The manual workflow runs the official deploy suite against `brrrd <dist/brrrd>`.
It defaults to shard `1/64` and accepts `webpack`, `turbopack`, or `next-default`.
Local runs require the native CLI path via `--brrrd-bin` or `BRRRD_BIN`.
Build the adapter with `pnpm build` before running the local harness.
See the [official harness runbook](docs/next-official-harness-matrix.md).

For a workflow run, supply the brrrd producer's full protected-main commit SHA,
native Actions artifact ID, and archive digest. The workflow verifies producer
provenance and bundle checksums before staging the Linux ARM64 CLI. It needs
`RUNTIME_REPO_DEPLOY_KEY` for read-only source checkout and
`RUNTIME_ARTIFACT_READ_TOKEN` with Actions read access to `burrr-ai/brrrd`.

## Native cache request lifetime

The native bundle registers complete operations for both Next cache interfaces with
`cloudflare:workers.waitUntil`, including producer serialization and RPC body
consumption after the foreground response. Its live module exports and Next
registry share one owned handler. Native reads never await another request's
JavaScript producer promise: they read the backend. Build-time Node cache maps
retain their existing in-memory/pending behavior.

Native tag publication stores committed revision/epoch snapshots and causality
fences only. Each operation snapshots its input batch and sequences that batch
locally; it stores no generation-wide pending promises or speculative intent.
Next's request-local pending revalidation tags provide immediate invalidation
within that request. Other requests observe backend commits.

An owner ending **before native submission** leaves no submitted write or
invalidation. After submission, accepted backend work drains independently and
may commit after that owner's CPU-limit response; subsequent requests must still
make progress without awaiting the terminated owner's promise. This is not a
rollback or exactly-once contract. An IncrementalCache SET HTTP 200 is not an unconditional
durable-commit acknowledgement because the current backend trait can log and
consume a write error; healthy commit/read observations and unknown outcomes
remain distinct.
