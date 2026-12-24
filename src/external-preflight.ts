import * as fs from "node:fs";
import * as path from "node:path";

// Turbopack externalizes some node_modules packages and rewrites the built
// server code to import a hashed alias, e.g. `@libsql/client-7664182d7c51b711/web`
// or `firebase-1a2b3c4d5e6f7a8b/firestore`. The alias is a symlink under
// `.next/node_modules/<alias>`; the adapter must materialize the alias package's
// files under `dist/brrrd/runtime/node_modules/<alias>/...`. If that step misses
// an alias (e.g. a scoped one before the recursive fix), the bundle still builds
// but every request that touches the package 500s at runtime with:
//   Failed to load external module <alias>: ... not prefixed with / or ./ or ../
//
// This preflight scans the built runtime chunks for those synthetic alias
// specifiers and fails the build (fail-fast) when the alias was NOT materialized
// into the runtime node_modules tree, so a broken bundle never ships.

// A Turbopack synthetic alias segment: `<name>-<hash>` where `<hash>` is a long
// lowercase-hex run (Turbopack uses 16 hex chars). Anchored to avoid matching
// ordinary versioned/hyphenated package names.
const HASH_SUFFIX = /-[0-9a-f]{12,}$/;

// Specifier forms that carry an external module id in Turbopack/Next output:
//   e.y("<id>")            externalImport (ESM dynamic import)
//   e.x("<id>", ...)       externalRequire
//   import("<id>")         raw dynamic import
//   require("<id>")        raw require
//   from "<id>"            static import
//   import "<id>"          side-effect import
const SPECIFIER_RE =
  /(?:\b[exy]\(|\brequire\(|(?<![$\p{ID_Continue}\u200c\u200d])(?:from\s*|import(?:\(|\s*)))["'`]([^"'`]+)["'`]/gu;

export interface SyntheticAliasRef {
  /** The full specifier, e.g. `@libsql/client-<hash>/web`. */
  specifier: string;
  /** The package portion that should exist under node_modules, e.g. `@libsql/client-<hash>`. */
  alias: string;
  /** Built file the reference was found in (for diagnostics). */
  file: string;
}

/** Extract the alias package name from a specifier whose package segment is a
 *  Turbopack synthetic alias (`<name>-<hash>`); `null` if it is an ordinary
 *  specifier (relative, builtin, scheme, or an un-hashed package). */
export function syntheticAliasOf(specifier: string): string | null {
  if (!specifier || specifier.startsWith(".") || specifier.startsWith("/")) return null;
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier)) return null; // node:, file:, data:, http(s):
  const segments = specifier.split("/");
  let alias: string;
  if (segments[0].startsWith("@")) {
    if (segments.length < 2) return null;
    alias = `${segments[0]}/${segments[1]}`;
  } else {
    alias = segments[0];
  }
  const lastSegment = alias.startsWith("@") ? alias.split("/")[1] : alias;
  return HASH_SUFFIX.test(lastSegment) ? alias : null;
}

function walkFiles(root: string, predicate: (file: string) => boolean): string[] {
  if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile() && predicate(abs)) {
        out.push(abs);
      }
    }
  };
  walk(root);
  return out;
}

/** Scan the built runtime tree and app bundle for synthetic alias specifiers. */
export function collectSyntheticAliasRefs(outDir: string): SyntheticAliasRef[] {
  const refs = new Map<string, SyntheticAliasRef>();
  // Turbopack chunks linked into the app bundle exist only under bundles/.
  const files = ["runtime", "bundles"].flatMap((dir) => (
    walkFiles(path.join(outDir, dir), (f) => /\.(js|mjs|cjs)$/.test(f))
  ));
  for (const file of files) {
    let source: string;
    try {
      source = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (!source.includes("-")) continue;
    SPECIFIER_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SPECIFIER_RE.exec(source)) !== null) {
      const specifier = match[1];
      const alias = syntheticAliasOf(specifier);
      if (!alias) continue;
      const key = `${alias}\0${specifier}`;
      if (!refs.has(key)) refs.set(key, { specifier, alias, file });
    }
  }
  return [...refs.values()];
}

/** A synthetic alias is materialized when its package directory exists with a
 *  package.json under the runtime node_modules tree. */
function aliasMaterialized(outDir: string, alias: string): boolean {
  const aliasDir = path.join(outDir, "runtime", "node_modules", ...alias.split("/"));
  try {
    return fs.statSync(aliasDir).isDirectory()
      && fs.existsSync(path.join(aliasDir, "package.json"));
  } catch {
    return false;
  }
}

export interface PreflightResult {
  refs: SyntheticAliasRef[];
  unresolved: SyntheticAliasRef[];
}

/** Pure check: returns refs found and the ones whose alias was not materialized. */
export function checkExternalAliasPreflight(outDir: string): PreflightResult {
  const refs = collectSyntheticAliasRefs(outDir);
  const unresolved = refs.filter((ref) => !aliasMaterialized(outDir, ref.alias));
  return { refs, unresolved };
}

/** Fail-fast preflight: throws if any synthetic external alias is imported by the
 *  built output but was not materialized into runtime/node_modules. */
export function assertExternalAliasesResolvable(outDir: string): void {
  const { unresolved } = checkExternalAliasPreflight(outDir);
  if (unresolved.length === 0) return;
  const byAlias = new Map<string, SyntheticAliasRef[]>();
  for (const ref of unresolved) {
    const list = byAlias.get(ref.alias) ?? [];
    list.push(ref);
    byAlias.set(ref.alias, list);
  }
  const lines: string[] = [
    "Unresolved external module alias(es) in the built bundle.",
    "The runtime would 500 with \"Failed to load external module ... not prefixed with / or ./ or ../\".",
    "Each alias below is imported by the built output but was not materialized under runtime/node_modules:",
  ];
  for (const [alias, list] of byAlias) {
    const specifiers = [...new Set(list.map((r) => r.specifier))].join(", ");
    const example = path.relative(outDir, list[0].file);
    lines.push(`  - ${alias}  (imported as: ${specifiers}; e.g. in ${example})`);
  }
  lines.push(
    "This usually means a Turbopack-externalized package alias under .next/node_modules was not packaged.",
  );
  throw new Error(lines.join("\n"));
}
