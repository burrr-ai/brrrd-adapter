import * as fs from "node:fs";
import * as path from "node:path";

import {
  artifactProvenance,
  createArtifactPlan,
  executeArtifactPlan,
} from "./artifact-planner.js";
import { bundleAppHandler } from "./bundler.js";
import { validateCompatibility } from "./compatibility-validator.js";
import {
  adapterContextSnapshotEnabled,
  writeAdapterContextSnapshot,
} from "./diagnostics.js";
import { assertExternalAliasesResolvable } from "./external-preflight.js";
import {
  artifactProvenancePath,
  writeArtifactProvenance,
  writeManifest,
} from "./manifest-emitter.js";
import { createManifestSupplement } from "./manifest-supplement.js";
import { compileMiddleware } from "./middleware-compiler.js";
import {
  allOutputs,
  createNextBuildModel,
  requestOutputs,
  type AdapterBuildContext,
} from "./model.js";
import { nextServerRuntimeEnv } from "./next-config.js";
import { compileRouteTable, compileRouting } from "./routing-compiler.js";
import { sanitizeId } from "./routing.js";
import { assertNodeRuntime } from "./runtime-validator.js";
import type { BuildContext, BrrrdMiddleware } from "./types.js";

function proxySourceFor(middleware: BrrrdMiddleware): "middleware" | "proxy" {
  const probe = [
    middleware.name,
    middleware.page,
    middleware.entry,
  ].join("\n").toLowerCase();
  return probe.includes("proxy") ? "proxy" : "middleware";
}

export async function onBuildComplete(
  ctx: AdapterBuildContext,
  options: { windowsBuildHost?: boolean } = {},
): Promise<void> {
  assertNodeRuntime(ctx);
  const outDir = path.join(ctx.projectDir, "dist", "brrrd");

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, "bundles"), { recursive: true });
  fs.mkdirSync(path.join(outDir, "static"), { recursive: true });

  const model = createNextBuildModel(ctx);
  const supplement = createManifestSupplement(model.distDir, model.outputs.prerenders);
  const requestOutputList = requestOutputs(model);
  const compatibility = validateCompatibility(
    model,
    allOutputs(model),
  );

  const buildCtx: BuildContext = {
    projectDir: model.projectDir,
    distDir: model.distDir,
    outDir,
    buildId: model.buildId,
    config: model.config,
  };

  console.log(`[@brrrd/adapter] Building for brrrd runtime...`);
  console.log(`  Project: ${model.projectDir}`);
  console.log(`  Next.js: ${model.nextVersion}`);
  console.log(`  Build ID: ${model.buildId}`);
  if (adapterContextSnapshotEnabled()) {
    const snapshotFile = writeAdapterContextSnapshot(outDir, ctx, model);
    console.log(`  Adapter context snapshot: ${snapshotFile}`);
  }

  const nodeOutputs = requestOutputList
    .filter((output): output is typeof output & { filePath: string } => (
      typeof output.filePath === "string"
    ))
    .map((output) => ({ ...output, id: sanitizeId(output.id) }));

  const middleware = compileMiddleware(model);
  const proxyOutput = model.outputs.middleware;
  const nodeProxy = middleware && proxyOutput?.filePath
    ? { filePath: proxyOutput.filePath, assets: proxyOutput.assets }
    : undefined;
  const bundle = nodeOutputs.length > 0
    ? await bundleAppHandler(nodeOutputs, buildCtx, nodeProxy)
    : undefined;
  if (bundle) {
    console.log(`  Bundled ${nodeOutputs.length} handlers into app.js`);
  }
  const artifactPlan = createArtifactPlan(model, supplement, outDir, {
    hasAppBundle: bundle !== undefined,
    compatibilityFiles: bundle?.packageFiles,
    linkedFiles: bundle?.linkedFiles,
    bundledEntries: [
      ...nodeOutputs.map((output) => output.filePath),
      ...(nodeProxy ? [nodeProxy.filePath] : []),
    ],
    middleware,
    windowsBuildHost: options.windowsBuildHost,
  });
  const copySummary = executeArtifactPlan(artifactPlan, outDir);
  console.log(
    `  Copied ${copySummary.staticCount} static files (${copySummary.compressedCount} precompressed)`,
  );
  console.log(`  Copied ${copySummary.prerenderCount} prerenders`);
  console.log(`  Copied ${copySummary.runtimeCount} runtime files`);
  if (copySummary.middlewareCount > 0) {
    console.log(`  Copied ${copySummary.middlewareCount} proxy/middleware files`);
  }

  // Fail-fast: the built server can carry a bundler-externalized package alias
  // (e.g. a Turbopack `@scope/name-<hash>/subpath`) that must be materialized
  // under runtime/node_modules. If any such alias is imported but not packaged,
  // every request touching it 500s at runtime; reject the build here instead.
  assertExternalAliasesResolvable(outDir);

  const routes = compileRouteTable(model, supplement);
  const routing = compileRouting(model, supplement);
  if (middleware) {
    routing.proxy = {
      source: proxySourceFor(middleware),
    };
    console.log(
      `  Proxy/middleware: ${middleware.entry} (${middleware.matchers.length} matchers, ${middleware.wasm.length} wasm, ${middleware.assets.length} assets)`,
    );
  }

  const rewriteCount = routing.rewrites.beforeFiles.length
    + routing.rewrites.afterFiles.length
    + routing.rewrites.fallback.length;
  if (routing.headers.length > 0 || routing.redirects.length > 0 || rewriteCount > 0) {
    console.log(
      `  Routing rules: ${routing.headers.length} headers, ${routing.redirects.length} redirects, ${rewriteCount} rewrites`,
    );
  }
  if (supplement.pprPages.length > 0) {
    console.log(
      `  PPR enabled for ${supplement.pprPages.length} page(s): ${supplement.pprPages.join(", ")}`,
    );
  }

  const env: Record<string, string> = {
    ...nextServerRuntimeEnv(model.config),
    __NEXT_RELATIVE_PROJECT_DIR: ".",
    __NEXT_RELATIVE_DIST_DIR: ".next",
    __NEXT_PRIVATE_PREBUNDLED_REACT: "next",
  };

  writeManifest(
    outDir,
    model,
    routes,
    env,
    routing,
    artifactPlan,
    compatibility,
    bundle ? "bundles/app.js" : undefined,
    middleware,
    supplement.pprPages,
    supplement.preview,
  );
  console.log(`  Manifest written to ${path.join(outDir, "manifest.json")}`);
  writeArtifactProvenance(outDir, artifactProvenance(artifactPlan));
  console.log(`  Artifact provenance written to ${artifactProvenancePath(outDir)}`);
  console.log(`[@brrrd/adapter] Done!`);
}
