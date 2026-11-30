import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import type { NextConfigComplete } from "next/dist/server/config-shared.js";
import { applyPostponedStateLimit } from "./postponed-state-limit.js";

const SUPPORT_DIR = "node_modules/.cache/@brrrd/adapter";
export const cacheSupportFiles = ["cache-handler", "cache-handler-legacy", "cache-tags"]
  .map((name) => ({
    name,
    relative: `${SUPPORT_DIR}/${name}.mjs`,
    source: fileURLToPath(new URL(`../runtime/${name}.mjs`, import.meta.url)),
  }));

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
  for (const { name, source } of cacheSupportFiles) {
    const sourceBytes = fs.readFileSync(source);
    const target = path.join(targetDir, `${name}.mjs`);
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
    config.cacheHandlers.default ||= path.join(support, "cache-handler.mjs");
  }
  // Next's IncrementalCache interface handles ISR, unstable_cache and fetch caching.
  config.cacheHandler ||= path.join(support, "cache-handler-legacy.mjs");
  applyPostponedStateLimit(config, projectDir);

  return config;
}
