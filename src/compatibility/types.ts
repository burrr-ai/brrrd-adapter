import type { Metafile, Plugin } from "esbuild";
import type { BrrrdArtifact, BuildContext } from "../types.js";

export type CompatibilityTracedOutput = {
  filePath?: string;
  assets?: Record<string, string>;
};

export type CompatibilityPackageFile = Omit<BrrrdArtifact, "kind"> & {
  sourceAbsPath: string;
  reason: string;
  nativeModule?: "wasm";
};

export type CompatibilityBundle = {
  plugins: Plugin[];
  packageFiles?(metafile: Metafile): CompatibilityPackageFile[];
  /**
   * Absolute paths of Next build files whose code the app bundle now carries
   * and loads without touching the runtime filesystem.
   */
  linkedFiles?(metafile: Metafile): string[];
};

export type CompatibilityPolicy = {
  name: string;
  bundle(ctx: BuildContext): CompatibilityBundle;
  afterBundle?(ctx: BuildContext, metafile: Metafile | undefined): void;
  shouldIgnoreNativeAsset?(
    assetPath: string,
    output: CompatibilityTracedOutput,
  ): boolean;
};
