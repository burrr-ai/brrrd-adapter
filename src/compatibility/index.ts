import type { Metafile } from "esbuild";
import type { BuildContext } from "../types.js";
import { nextClientManifestPolicy } from "./next-client-manifest.js";
import { nextImportSignalPolicy } from "./next-import-signal.js";
import { nextOgPolicy } from "./next-og.js";
import { nextRouterContextPolicy } from "./next-router-context.js";
import { nextServerSourceMapPolicy } from "./next-server-source-map.js";
import { turbopackServerPolicy } from "./turbopack-server.js";
import type { CompatibilityPolicy, CompatibilityTracedOutput } from "./types.js";

// Central registry for Next built-in behavior that needs platform adaptation.
// Build and bundle stages call this registry instead of knowing individual
// module quirks such as @vercel/og assets or optional native fallbacks.
const POLICIES: CompatibilityPolicy[] = [
  nextClientManifestPolicy,
  nextImportSignalPolicy,
  nextOgPolicy,
  nextRouterContextPolicy,
  nextServerSourceMapPolicy,
  turbopackServerPolicy,
];

export function prepareCompatibilityBundle(ctx: BuildContext) {
  const contributions = POLICIES.map((policy) => policy.bundle(ctx));
  return {
    plugins: contributions.flatMap(({ plugins }) => plugins),
    packageFiles: (metafile: Metafile) => contributions.flatMap((contribution) => (
      contribution.packageFiles?.(metafile) ?? []
    )),
    linkedFiles: (metafile: Metafile) => contributions.flatMap((contribution) => (
      contribution.linkedFiles?.(metafile) ?? []
    )),
  };
}

export function runCompatibilityAfterBundle(
  ctx: BuildContext,
  metafile: Metafile | undefined,
): void {
  for (const policy of POLICIES) {
    policy.afterBundle?.(ctx, metafile);
  }
}

export function shouldIgnoreNativeAssetForCompatibility(
  assetPath: string,
  output: CompatibilityTracedOutput,
): boolean {
  return POLICIES.some(
    (policy) => policy.shouldIgnoreNativeAsset?.(assetPath, output) === true,
  );
}
