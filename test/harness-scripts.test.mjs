import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";

import {
  normalizePnpmBuildPolicy,
  projectHasOnlyBuiltDependencies,
} from "../scripts/pnpm-build-policy.mjs";
import { forwardedBrrrdEnvAssignments } from "../scripts/runtime-env.mjs";

const repoRoot = path.resolve(import.meta.dirname, "..");

test("deploy requires an explicit native CLI before installing app dependencies", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brrrd-harness-bin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), "{}\n");
  assert.throws(() => execFileSync(path.join(repoRoot, "scripts", "e2e-deploy.sh"), {
    cwd: dir,
    env: { ...process.env, BRRRD_BIN: "" },
    stdio: "pipe",
  }), /Set BRRRD_BIN to the native brrrd CLI path/);
  assert.equal(fs.existsSync(path.join(dir, ".brrrd-harness")), false);
});

test("runtime env helper forwards app env through brrrd service env names", () => {
  assert.deepEqual(
    forwardedBrrrdEnvAssignments({
      ANOTHER_MIDDLEWARE_TEST: "asdf2",
      STRING_ENV_VAR: "asdf3",
      MIDDLEWARE_TEST: "asdf",
      NEXT_DEPLOYMENT_ID: "deploy-1",
      NEXT_TEST_JOB: "1",
      NEXT_RUNTIME: "nodejs",
      BRRRD_BIN: "/tmp/brrrd",
      GITHUB_WORKSPACE: "/tmp/workspace",
      PATH: "/bin",
    }).sort(),
    [
      "BRRRD_ENV_ANOTHER_MIDDLEWARE_TEST=asdf2",
      "BRRRD_ENV_MIDDLEWARE_TEST=asdf",
      "BRRRD_ENV_NEXT_DEPLOYMENT_ID=deploy-1",
      "BRRRD_ENV_STRING_ENV_VAR=asdf3",
    ],
  );
});

test("runtime env helper preserves explicit brrrd service env overrides", () => {
  assert.deepEqual(
    forwardedBrrrdEnvAssignments({
      BRRRD_ENV_NEXT_PRIVATE_DEBUG_CACHE: "1",
      BRRRD_ENV_STRING_ENV_VAR: "override",
      BRRRD_ENV_: "ignored-empty",
      BRRRD_ENV_1INVALID: "ignored-invalid",
      NEXT_PRIVATE_DEBUG_CACHE: "not-forwarded-implicitly",
      STRING_ENV_VAR: "regular",
    }).sort(),
    [
      "BRRRD_ENV_NEXT_PRIVATE_DEBUG_CACHE=1",
      "BRRRD_ENV_STRING_ENV_VAR=override",
    ],
  );
});

test("e2e-logs prefers final harness markers over build-time echoes", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brrrd-harness-logs-"));
  fs.mkdirSync(path.join(dir, ".brrrd-harness"));
  fs.writeFileSync(
    path.join(dir, ".adapter-build.log"),
    [
      "BUILD_ID: build-from-next",
      "DEPLOYMENT_ID: undefined",
      "IMMUTABLE_ASSET_TOKEN: undefined",
      "BUILD_ID: build-from-harness",
      "DEPLOYMENT_ID: brrrd-local-test",
      "IMMUTABLE_ASSET_TOKEN: immutable-token",
      "",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(dir, ".adapter-server.log"), "");
  fs.writeFileSync(
    path.join(dir, ".brrrd-harness", "deployment.json"),
    "{}\n",
  );

  const out = execFileSync(path.join(repoRoot, "scripts", "e2e-logs.sh"), {
    cwd: dir,
    encoding: "utf8",
  });

  assert.match(out, /^BUILD_ID: build-from-harness$/m);
  assert.match(out, /^DEPLOYMENT_ID: brrrd-local-test$/m);
  assert.match(out, /^IMMUTABLE_ASSET_TOKEN: immutable-token$/m);
  assert.doesNotMatch(out.split("\n").slice(0, 3).join("\n"), /undefined/);
});

test("e2e-logs persists route and runtime manifests into diagnostics", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brrrd-harness-diags-"));
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "brrrd-harness-workspace-"));
  const files = [
    ".adapter-build.log",
    ".adapter-server.log",
    ".brrrd-harness/deployment.json",
    ".next/routes-manifest.json",
    ".next/prerender-manifest.json",
    ".next/build-manifest.json",
    ".next/app-build-manifest.json",
    ".next/server/app-paths-manifest.json",
    ".next/server/pages-manifest.json",
    ".next/server/middleware-manifest.json",
    "dist/brrrd/manifest.json",
    "dist/brrrd/adapter-context.json",
  ];
  for (const file of files) {
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "{}\n");
  }

  execFileSync(path.join(repoRoot, "scripts", "e2e-logs.sh"), {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GITHUB_WORKSPACE: workspace },
  });

  const liveRoot = path.join(workspace, "harness-diagnostics", "live");
  const runDirs = fs.readdirSync(liveRoot);
  assert.equal(runDirs.length, 1);
  const runDir = path.join(liveRoot, runDirs[0]);
  for (const file of files) {
    const copied = path.join(runDir, file.replace(/^\./, ""));
    assert.equal(fs.existsSync(copied), true, `${file} should be copied`);
  }
});

test("e2e-cleanup persists final runtime logs into diagnostics", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brrrd-harness-cleanup-"));
  const workspace = fs.mkdtempSync(
    path.join(os.tmpdir(), "brrrd-harness-workspace-"),
  );
  const files = [
    ".adapter-build.log",
    ".adapter-server.log",
    ".brrrd-harness/deployment.json",
    "dist/brrrd/manifest.json",
  ];
  for (const file of files) {
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
  }
  fs.writeFileSync(path.join(dir, ".adapter-build.log"), "build log\n");
  fs.writeFileSync(
    path.join(dir, ".adapter-server.log"),
    "final runtime request log\n",
  );
  fs.writeFileSync(
    path.join(dir, ".brrrd-harness", "deployment.json"),
    JSON.stringify({ pid: 99999999 }) + "\n",
  );
  fs.writeFileSync(path.join(dir, "dist/brrrd/manifest.json"), "{}\n");

  execFileSync(path.join(repoRoot, "scripts", "e2e-cleanup.sh"), {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GITHUB_WORKSPACE: workspace },
  });

  const finalRoot = path.join(workspace, "harness-diagnostics", "final");
  const runDirs = fs.readdirSync(finalRoot);
  assert.equal(runDirs.length, 1);
  const runDir = path.join(finalRoot, runDirs[0]);
  for (const file of files) {
    const copied = path.join(runDir, file.replace(/^\./, ""));
    assert.equal(fs.existsSync(copied), true, `${file} should be copied`);
  }
  assert.match(
    fs.readFileSync(path.join(runDir, "adapter-server.log"), "utf8"),
    /final runtime request log/,
  );
});

test("cleanup only stops the process recorded by deploy", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brrrd-cleanup-owner-"));
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  const exited = once(child, "exit");
  t.after(() => {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const scripts = path.join(repoRoot, "scripts");
  const processIdentity = execFileSync("bash", [
    "-c", 'source "$1"; harness_process_identity "$2"',
    "bash", path.join(scripts, "harness-process.sh"), String(child.pid),
  ], { encoding: "utf8" }).trim();
  const metadata = path.join(dir, ".brrrd-harness", "deployment.json");
  fs.mkdirSync(path.dirname(metadata));
  const cleanup = () => execFileSync(path.join(scripts, "e2e-cleanup.sh"), {
    cwd: dir,
    env: { ...process.env, GITHUB_WORKSPACE: "" },
    stdio: "pipe",
  });
  fs.writeFileSync(metadata, JSON.stringify({ pid: child.pid, processIdentity: "stale" }));
  cleanup();
  assert.doesNotThrow(() => process.kill(child.pid, 0));

  fs.writeFileSync(metadata, JSON.stringify({ pid: child.pid, processIdentity }));
  cleanup();
  assert.deepEqual(await exited, [null, "SIGTERM"]);
});

test("pnpm post-build shim runs deploy marker script for npm packageManager apps", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brrrd-pnpm-post-build-"));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        packageManager: "npm@10.9.2",
        scripts: {
          "post-build": "node -e \"require('fs').writeFileSync('marker.txt', 'ok')\"",
        },
      },
      null,
      2,
    ),
  );

  execFileSync("node", [
    path.join(repoRoot, "scripts", "pnpm-post-build-shim.mjs"),
    "post-build",
  ], {
    cwd: dir,
    encoding: "utf8",
  });

  assert.equal(fs.readFileSync(path.join(dir, "marker.txt"), "utf8"), "ok");
});

test("pnpm build policy keeps native allow-list and removes never-build conflicts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brrrd-pnpm-policy-"));
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify(
      {
        dependencies: { sqlite3: "5.0.2" },
        pnpm: {
          neverBuiltDependencies: ["sqlite3"],
          onlyBuiltDependencies: ["sqlite3"],
        },
      },
      null,
      2,
    ),
  );
  fs.writeFileSync(
    path.join(dir, "pnpm-workspace.yaml"),
    [
      "packages:",
      "  - .",
      "neverBuiltDependencies:",
      "  - sqlite3",
      "onlyBuiltDependencies:",
      "  - sqlite3",
      "",
    ].join("\n"),
  );

  normalizePnpmBuildPolicy(dir);

  assert.equal(projectHasOnlyBuiltDependencies(dir), true);
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  assert.deepEqual(pkg.pnpm.onlyBuiltDependencies, ["sqlite3"]);
  assert.equal(Object.hasOwn(pkg.pnpm, "neverBuiltDependencies"), false);
  const workspace = fs.readFileSync(path.join(dir, "pnpm-workspace.yaml"), "utf8");
  assert.doesNotMatch(workspace, /^neverBuiltDependencies:/m);
  assert.match(workspace, /^onlyBuiltDependencies:/m);
});
