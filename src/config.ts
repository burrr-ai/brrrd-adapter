import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { NextConfigComplete } from "next/dist/server/config-shared.js";

import { hostPathToPosix } from "./posix-path.js";
import { applyPostponedStateLimit } from "./postponed-state-limit.js";

const SUPPORT_DIR = "node_modules/.cache/@brrrd/adapter";
const USE_CACHE_SOURCE = "use-cache-handler.mjs";

function cacheSupportFile(name: string, sourceName: string) {
  const filename = `${name}.mjs`;
  return {
    name,
    filename,
    relative: `${SUPPORT_DIR}/${filename}`,
    source: fileURLToPath(new URL(`../runtime/${sourceName}`, import.meta.url)),
  };
}

// brrrd's workerd-node-v1 admission checks these exact artifact paths.
export const useCacheSupport = cacheSupportFile("cache-handler", USE_CACHE_SOURCE);
export const incrementalCacheSupport = cacheSupportFile("cache-handler-legacy", "incremental-cache-handler.mjs");
export const cacheSupportFiles = [
  useCacheSupport,
  incrementalCacheSupport,
  cacheSupportFile("cache-tags", "cache-tags.mjs"),
];

export function incrementalCacheArtifactContents(): Buffer {
  const source = fs.readFileSync(incrementalCacheSupport.source, "utf8");
  return Buffer.from(source.replace(`./${USE_CACHE_SOURCE}`, `./${useCacheSupport.filename}`));
}

type BuildBundler = "webpack" | "turbopack";
type ModifyConfigContext = {
  phase: string;
  nextVersion: string;
  projectDir?: string;
};

function envFlag(name: string): boolean | undefined {
  const value = process.env[name]?.toLowerCase();
  if (value === undefined || value === "") {
    return undefined;
  }
  if (["0", "false", "no", "off"].includes(value)) {
    return false;
  }
  return true;
}

function cliFlag(name: string): boolean {
  return process.argv.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

export function detectBuildBundler(): BuildBundler {
  if (envFlag("IS_WEBPACK_TEST")) {
    return "webpack";
  }
  if (envFlag("IS_TURBOPACK_TEST")) {
    return "turbopack";
  }

  const turbopackMode = envFlag("TURBOPACK");
  if (turbopackMode !== undefined) {
    return turbopackMode ? "turbopack" : "webpack";
  }

  if (cliFlag("--webpack")) {
    return "webpack";
  }
  if (cliFlag("--turbopack") || cliFlag("--turbo")) {
    return "turbopack";
  }

  return "turbopack";
}

export function materializeCacheSupport(projectDir: string): string {
  const targetDir = path.join(projectDir, SUPPORT_DIR);
  fs.mkdirSync(targetDir, { recursive: true });
  for (const file of cacheSupportFiles) {
    const sourceBytes = file === incrementalCacheSupport
      ? incrementalCacheArtifactContents()
      : fs.readFileSync(file.source);
    const target = path.join(targetDir, file.filename);
    const current = fs.existsSync(target) ? fs.readFileSync(target) : undefined;
    if (!current?.equals(sourceBytes)) fs.writeFileSync(target, sourceBytes);
  }
  return targetDir;
}

export function modifyConfig(
  config: NextConfigComplete,
  ctx: ModifyConfigContext,
): NextConfigComplete {
  const projectDir = ctx.projectDir ?? process.cwd();
  const support = materializeCacheSupport(projectDir);

  // Next 16.4.6's Turbopack Edge template cannot parse an injected cacheHandlers
  // config. Let Next use its build cache so the adapter can report Edge outputs
  // together. The workerd dispatcher installs its shared handler on both bundlers.
  if (detectBuildBundler() === "webpack") {
    config.cacheHandlers ??= {};
    config.cacheHandlers.default ||= hostPathToPosix(path.join(support, useCacheSupport.filename));
  }
  // Next's IncrementalCache interface handles ISR, unstable_cache and fetch caching.
  config.cacheHandler ||= hostPathToPosix(path.join(support, incrementalCacheSupport.filename));
  applyPostponedStateLimit(config, projectDir);

  return config;
}
