import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import type { Metafile, Plugin } from "esbuild";
import type { BuildContext } from "../types.js";
import type { CompatibilityPackageFile, CompatibilityPolicy, CompatibilityTracedOutput } from "./types.js";

const NEXT_OG_IMPORT_RE = /^(next\/og|next\/dist\/api\/og|next\/dist\/server\/og\/image-response(?:\.js)?)$/;
const NEXT_OG_EDGE_ENTRY = "next/dist/compiled/@vercel/og/index.edge.js";
const NEXT_OG_COMPILED_ENTRY_RE = /^next\/dist\/compiled\/@vercel\/og\/index\.(?:node|edge)\.js$/;
const NEXT_OG_EDGE_ENTRY_RE = /next[\\/]dist[\\/]compiled[\\/]@vercel[\\/]og[\\/]index\.edge\.js$/;
const NEXT_OG_SHIM_NAMESPACE = "brrrd-next-og";
const NEXT_OG_EDGE_NAMESPACE = "brrrd-next-og-edge";
const NEXT_OG_WASM_FILES = ["resvg.wasm", "yoga.wasm"];
const NEXT_OG_FALLBACK_FONT = "Geist-Regular.ttf";
const NEXT_OG_FALLBACK_FONT_FETCH_RE =
  /var fallbackFont = fetch\(\s*new URL\("\.\/Geist-Regular\.ttf", import\.meta\.url\)\s*\)\.then\(\(res\) => res\.arrayBuffer\(\)\);/;

const NEXT_OG_SHIM_SOURCE = `
function importModule() {
  return import("${NEXT_OG_EDGE_ENTRY}");
}

export class ImageResponse extends Response {
  static displayName = "ImageResponse";

  constructor(...args) {
    const readable = new ReadableStream({
      async start(controller) {
        const OGImageResponse = (await importModule()).ImageResponse;
        const imageResponse = new OGImageResponse(...args);
        if (!imageResponse.body) {
          controller.close();
          return;
        }
        const reader = imageResponse.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          controller.enqueue(value);
        }
      },
    });
    const options = args[1] || {};
    const headers = new Headers({
      "content-type": "image/png",
      "cache-control": process.env.NODE_ENV === "development"
        ? "no-cache, no-store"
        : "public, max-age=0, must-revalidate",
    });
    if (options.headers) {
      const newHeaders = new Headers(options.headers);
      newHeaders.forEach((value, key) => headers.set(key, value));
    }
    super(readable, {
      headers,
      status: options.status,
      statusText: options.statusText,
    });
  }
}
`;

function normalizePathForMatch(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function resolveFromProject(ctx: BuildContext, specifier: string): string {
  const projectRequire = createRequire(path.join(ctx.projectDir, "package.json"));
  try {
    return projectRequire.resolve(specifier);
  } catch {
    return createRequire(import.meta.url).resolve(specifier);
  }
}

function isNextOgEdgeEntry(filePath: string): boolean {
  return NEXT_OG_EDGE_ENTRY_RE.test(normalizePathForMatch(filePath));
}

function isNextOgTraceFile(filePath: string): boolean {
  const normalized = normalizePathForMatch(filePath);
  return normalized.endsWith("/next/og.js")
    || normalized.endsWith("/next/dist/api/og.js")
    || normalized.endsWith("/next/dist/server/og/image-response.js")
    || normalized.endsWith("/next/dist/compiled/@vercel/og/index.node.js")
    || normalized.endsWith("/next/dist/compiled/@vercel/og/index.edge.js");
}

function outputUsesNextOg(output: CompatibilityTracedOutput): boolean {
  return [
    output.filePath,
    ...Object.values(output.assets ?? {}),
  ].some((assetPath) => typeof assetPath === "string" && isNextOgTraceFile(assetPath));
}

function isSharpNativeAsset(filePath: string): boolean {
  const normalized = normalizePathForMatch(filePath);
  return normalized.includes("/node_modules/@img/sharp-")
    || normalized.includes("/node_modules/sharp/");
}

function isSharpPackageInput(filePath: string): boolean {
  const normalized = normalizePathForMatch(filePath);
  return normalized.includes("/node_modules/sharp/")
    || normalized.includes("/node_modules/@img/sharp-");
}

function assertNoBundledSharp(metafile: { inputs?: Record<string, unknown> } | undefined): void {
  const sharpInputs = Object.keys(metafile?.inputs ?? {}).filter(isSharpPackageInput);
  if (sharpInputs.length === 0) return;

  throw new Error(
    [
      "sharp is not supported in brrrd isolates. next/og is rewritten to use Next's edge/WASM renderer, but direct sharp imports must be removed.",
      ...sharpInputs.map((input) => `  - ${input}`),
    ].join("\n"),
  );
}

function patchNextOgEdgeSource(ctx: BuildContext, source: string): string {
  const fontPath = resolveFromProject(ctx, `next/dist/compiled/@vercel/og/${NEXT_OG_FALLBACK_FONT}`);
  const fontBase64 = fs.readFileSync(fontPath).toString("base64");
  const patched = source.replace(
    NEXT_OG_FALLBACK_FONT_FETCH_RE,
    `var fallbackFont = Promise.resolve(Uint8Array.from(atob("${fontBase64}"), (c) => c.charCodeAt(0)).buffer);`,
  );
  if (patched === source) {
    throw new Error("failed to patch next/og edge fallback font loader");
  }
  return patched;
}

function ogWasmPackagePath(filename: string): string {
  return `runtime/.brrrd/next-og/${filename}`;
}

function nextOgPackageFiles(metafile: Metafile): CompatibilityPackageFile[] {
  // Inputs preserve the renderer's resolved imports even when esbuild drops
  // unused exports. Custom-namespace input keys prefix the real file path.
  const prefix = `${NEXT_OG_EDGE_NAMESPACE}:`;
  const renderers = Object.entries(metafile.inputs).filter(([name]) => (
    name.startsWith(prefix) || isNextOgEdgeEntry(name)
  )).reverse();
  return NEXT_OG_WASM_FILES.flatMap((filename) => {
    const packagePath = ogWasmPackagePath(filename);
    const renderer = renderers.find(([, input]) => input.imports.some((item) => (
      item.external && item.path === `../${packagePath}`
    )));
    if (!renderer) return [];
    const [name] = renderer;
    const importer = name.startsWith(prefix) ? name.slice(prefix.length) : name;
    return [{
      id: `wasm-module:${packagePath}`,
      packagePath,
      sourceAbsPath: path.resolve(path.dirname(importer), filename),
      mountPath: packagePath.slice("runtime/".length),
      immutable: true,
      required: true,
      nativeModule: "wasm",
      reason: "Next OG compiled Wasm import",
    }];
  });
}

function createNextOgPlugin(ctx: BuildContext): Plugin {
  return {
    name: "brrrd-next-og",
    setup(build) {
      build.onResolve({ filter: NEXT_OG_IMPORT_RE }, () => ({
        path: "image-response",
        namespace: NEXT_OG_SHIM_NAMESPACE,
      }));
      build.onLoad({ filter: /.*/, namespace: NEXT_OG_SHIM_NAMESPACE }, () => ({
        contents: NEXT_OG_SHIM_SOURCE,
        loader: "js",
        resolveDir: ctx.projectDir,
      }));
      build.onResolve({ filter: NEXT_OG_COMPILED_ENTRY_RE }, () => ({
        path: resolveFromProject(ctx, NEXT_OG_EDGE_ENTRY),
        namespace: NEXT_OG_EDGE_NAMESPACE,
      }));
      build.onLoad({ filter: /.*/, namespace: NEXT_OG_EDGE_NAMESPACE }, (args) => ({
        contents: patchNextOgEdgeSource(ctx, fs.readFileSync(args.path, "utf8")),
        loader: "js",
        resolveDir: path.dirname(args.path),
      }));
      build.onResolve({ filter: /^\.\/(resvg|yoga)\.wasm\?module$/ }, (args) => {
        if (!isNextOgEdgeEntry(args.importer) && args.namespace !== NEXT_OG_EDGE_NAMESPACE) {
          return undefined;
        }
        const filename = args.path.slice(2, -"?module".length);
        // This specifier is relative to bundles/app.js in the sealed artifact.
        return { path: `../${ogWasmPackagePath(filename)}`, external: true };
      });
    },
  };
}

export const nextOgPolicy: CompatibilityPolicy = {
  name: "next-og",
  bundle: (ctx) => ({ plugins: [createNextOgPlugin(ctx)], packageFiles: nextOgPackageFiles }),
  afterBundle(_ctx, metafile) {
    assertNoBundledSharp(metafile);
  },
  shouldIgnoreNativeAsset(assetPath, output) {
    return outputUsesNextOg(output) && isSharpNativeAsset(assetPath);
  },
};
