import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  artifactRunDir,
  buildInvocation,
  harnessEnv,
  parseArgs,
  removeGeneratedResultFiles,
  resolveExecutable,
  resolveNodeRunner,
  runHarness,
} from "../scripts/local-harness.mjs";

function tempDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), name));
}

function fakeNextCheckout({ nodeVersion } = {}) {
  const dir = tempDir("brrrd-local-next-");
  fs.writeFileSync(path.join(dir, "run-tests.js"), "");
  if (nodeVersion) {
    fs.writeFileSync(path.join(dir, ".node-version"), `${nodeVersion}\n`);
  }
  const fixture = path.join(dir, "test", "e2e", "sample", "sample.test.ts");
  fs.mkdirSync(path.dirname(fixture), { recursive: true });
  fs.writeFileSync(fixture, "");
  const jest = path.join(dir, "node_modules", ".bin", "jest");
  fs.mkdirSync(path.dirname(jest), { recursive: true });
  fs.writeFileSync(jest, "#!/usr/bin/env node\n");
  fs.chmodSync(jest, 0o755);
  const jestJs = path.join(dir, "node_modules", "jest", "bin", "jest.js");
  fs.mkdirSync(path.dirname(jestJs), { recursive: true });
  fs.writeFileSync(jestJs, "");
  return dir;
}

test("parseArgs supports fixture mode with explicit local paths", () => {
  const options = parseArgs([
    "fixture",
    "--fixture",
    "test/e2e/sample/sample.test.ts",
    "--next-dir",
    "/tmp/next",
    "--brrrd-bin",
    "/tmp/brrrd",
    "--bundler",
    "turbopack",
    "--node-version",
    "20",
    "--artifacts-dir",
    "/tmp/artifacts",
    "--timeout-ms",
    "12345",
  ], {});

  assert.equal(options.mode, "fixture");
  assert.equal(options.fixture, "test/e2e/sample/sample.test.ts");
  assert.equal(options.nextDir, "/tmp/next");
  assert.equal(options.brrrdBin, "/tmp/brrrd");
  assert.equal(options.bundler, "turbopack");
  assert.equal(options.nodeVersion, "20");
  assert.equal(options.artifactsDir, "/tmp/artifacts");
  assert.equal(options.timeoutMs, "12345");
  assert.equal(options.cleanResults, false);
});

test("local harness requires an explicit native CLI path and rejects directories", (t) => {
  const dir = tempDir("brrrd-explicit-cli-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "brrrd");
  fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
  assert.throws(() => resolveExecutable(parseArgs(["group"], { BRRD_BIN: bin })), /set BRRRD_BIN/);
  assert.throws(() => resolveExecutable({ brrrdBin: dir }), /not a file/);
  assert.equal(resolveExecutable(parseArgs(["group"], { BRRRD_BIN: bin })), bin);
});

test("dry run keeps Next results and omits inherited app environment", async (t) => {
  const nextDir = fakeNextCheckout();
  const artifactsDir = tempDir("brrrd-dry-run-");
  for (const dir of [nextDir, artifactsDir]) {
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  }
  const results = path.join(nextDir, "test", "fixture.results.json");
  fs.writeFileSync(results, "{}");
  const saved = process.env.BRRRD_ENV_TEST_VALUE;
  process.env.BRRRD_ENV_TEST_VALUE = "app-env-fixture";
  t.after(() => {
    if (saved === undefined) delete process.env.BRRRD_ENV_TEST_VALUE;
    else process.env.BRRRD_ENV_TEST_VALUE = saved;
  });
  const printed = t.mock.method(console, "log", () => {});
  const options = parseArgs([
    "group", "--next-dir", nextDir, "--artifacts-dir", artifactsDir,
    "--brrrd-bin", process.execPath, "--dry-run", "--clean-results",
  ], {});
  assert.equal(await runHarness(options), 0);
  assert.equal(fs.readFileSync(results, "utf8"), "{}");
  assert.equal(JSON.parse(printed.mock.calls[0].arguments[0]).env.BRRRD_ENV_TEST_VALUE, undefined);
});

test("parseArgs enables explicit result cleanup for serial harness runs", () => {
  const options = parseArgs(["group", "--clean-results"], {});

  assert.equal(options.mode, "group");
  assert.equal(options.cleanResults, true);
});

test("parseArgs enables Adapter API context capture diagnostics", () => {
  assert.equal(
    parseArgs(["fixture", "--fixture", "test/e2e/sample/sample.test.ts", "--capture-context"], {})
      .captureContext,
    true,
  );
  assert.equal(
    parseArgs(["fixture", "--fixture", "test/e2e/sample/sample.test.ts"], {
      BRRRD_HARNESS_CAPTURE_CONTEXT: "1",
    }).captureContext,
    true,
  );
});

test("parseArgs defaults group mode to 1/64 and rejects unknown bundlers", () => {
  const options = parseArgs(["group"], {});
  assert.equal(options.mode, "group");
  assert.equal(options.group, "1/64");

  assert.throws(
    () => parseArgs(["group", "--bundler", "magic"], {}),
    /unsupported bundler/,
  );
  assert.throws(
    () => parseArgs(["group", "--timeout-ms", "0"], {}),
    /--timeout-ms must be a positive integer/,
  );
});

test("buildInvocation runs a single fixture through Jest", () => {
  const nextDir = fakeNextCheckout();
  const options = parseArgs([
    "fixture",
    "--fixture",
    "test/e2e/sample/sample.test.ts",
  ], {});

  const invocation = buildInvocation(options, nextDir);

  assert.equal(invocation.cwd, nextDir);
  assert.equal(invocation.command, process.execPath);
  assert.deepEqual(invocation.args.slice(0, 6), [
    path.join(nextDir, "node_modules", "jest", "bin", "jest.js"),
    "--ci",
    "--runInBand",
    "--forceExit",
    "--no-cache",
    "--verbose",
  ]);
  assert.equal(invocation.args.at(-1), "test/e2e/sample/sample.test.ts");
});

test("buildInvocation can narrow a fixture by Jest test name pattern", () => {
  const nextDir = fakeNextCheckout();
  const options = parseArgs([
    "fixture",
    "--fixture",
    "test/e2e/sample/sample.test.ts",
    "--test-name-pattern",
    "server action",
  ], {});

  const invocation = buildInvocation(options, nextDir);

  assert.deepEqual(invocation.args.slice(-3), [
    "test/e2e/sample/sample.test.ts",
    "--testNamePattern",
    "server action",
  ]);
  assert.throws(
    () => parseArgs(["group", "--group", "9/64", "--test-name-pattern", "server action"], {}),
    /only supported in fixture mode/,
  );
});

test("buildInvocation runs shard groups through Next run-tests.js", () => {
  const nextDir = fakeNextCheckout();
  const options = parseArgs(["group", "--group", "9/64", "--concurrency", "2"], {});

  const invocation = buildInvocation(options, nextDir);

  assert.equal(invocation.cwd, nextDir);
  assert.equal(invocation.command, process.execPath);
  assert.deepEqual(invocation.args, [
    "run-tests.js",
    "--timings",
    "-g",
    "9/64",
    "-c",
    "2",
    "--type",
    "e2e",
  ]);
});

test("resolveNodeRunner follows Next .node-version when current major differs", () => {
  const nextDir = fakeNextCheckout({ nodeVersion: "20" });
  const options = parseArgs(["group"], {});

  const runner = resolveNodeRunner(options, nextDir, {
    currentVersion: "24.16.0",
    currentExecPath: "/current/node",
  });

  assert.equal(runner.command, "npx");
  assert.deepEqual(runner.argsPrefix, ["-y", "node@20"]);
  assert.equal(runner.selectedVersion, "20");
  assert.equal(runner.source, "npx-node-package");
});

test("removeGeneratedResultFiles cleans stale Jest result artifacts only", () => {
  const nextDir = fakeNextCheckout();
  const stale = path.join(nextDir, "test", "e2e", "sample", "sample.test.ts.results.json");
  const keep = path.join(nextDir, "test", "e2e", "sample", "fixture.json");
  fs.writeFileSync(stale, "{}\n");
  fs.writeFileSync(keep, "{}\n");

  const result = removeGeneratedResultFiles(nextDir);

  assert.deepEqual(result, { removed: 1 });
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(keep), true);
});

test("resolveNodeRunner keeps current node when major matches or is explicitly requested", () => {
  const nextDir = fakeNextCheckout({ nodeVersion: "20" });

  assert.deepEqual(
    resolveNodeRunner(parseArgs(["group"], {}), nextDir, {
      currentVersion: "20.20.2",
      currentExecPath: "/node20",
    }),
    {
      command: "/node20",
      argsPrefix: [],
      selectedVersion: "20.20.2",
      source: "current-compatible",
    },
  );

  assert.deepEqual(
    resolveNodeRunner(parseArgs(["group", "--node-version", "current"], {}), nextDir, {
      currentVersion: "24.16.0",
      currentExecPath: "/node24",
    }),
    {
      command: "/node24",
      argsPrefix: [],
      selectedVersion: "24.16.0",
      source: "current",
    },
  );
});

test("buildInvocation can wrap fixtures and groups in an alternate node runner", () => {
  const nextDir = fakeNextCheckout();
  const nodeRunner = {
    command: "npx",
    argsPrefix: ["-y", "node@20"],
    selectedVersion: "20",
    source: "npx-node-package",
  };

  const fixtureInvocation = buildInvocation(
    parseArgs(["fixture", "--fixture", "test/e2e/sample/sample.test.ts"], {}),
    nextDir,
    nodeRunner,
  );
  assert.equal(fixtureInvocation.command, "npx");
  assert.deepEqual(fixtureInvocation.args.slice(0, 3), [
    "-y",
    "node@20",
    path.join(nextDir, "node_modules", "jest", "bin", "jest.js"),
  ]);

  const groupInvocation = buildInvocation(
    parseArgs(["group", "--group", "9/64"], {}),
    nextDir,
    nodeRunner,
  );
  assert.equal(groupInvocation.command, "npx");
  assert.deepEqual(groupInvocation.args.slice(0, 4), [
    "-y",
    "node@20",
    "run-tests.js",
    "--timings",
  ]);
});

test("harnessEnv wires official deploy scripts and bundler axis", () => {
  const nextDir = fakeNextCheckout();
  const options = parseArgs(["group", "--bundler", "webpack"], {});
  const env = harnessEnv({
    options,
    nextDir,
    brrrdBin: "/tmp/brrrd-bin",
    artifactsDir: "/tmp/artifacts",
  });

  assert.equal(env.ADAPTER_DIR, path.resolve(fileURLToPath(new URL("..", import.meta.url))));
  assert.match(env.NEXT_TEST_DEPLOY_SCRIPT_PATH, /scripts\/e2e-deploy\.sh$/);
  assert.match(env.NEXT_TEST_DEPLOY_LOGS_SCRIPT_PATH, /scripts\/e2e-logs\.sh$/);
  assert.match(env.NEXT_TEST_CLEANUP_SCRIPT_PATH, /scripts\/e2e-cleanup\.sh$/);
  assert.equal(env.NEXT_E2E_TEST_TIMEOUT, "240000");
  assert.equal(env.NEXT_PRIVATE_TEST_MODE, "e2e");
  assert.equal(env.VERCEL_NEXT_BUNDLED_SERVER, "1");
  assert.equal(env.BRRRD_BIN, "/tmp/brrrd-bin");
  assert.equal(env.GITHUB_WORKSPACE, "/tmp/artifacts");
  assert.equal(env.TMPDIR, "/tmp/artifacts/tmp");
  assert.equal(env.TEMP, "/tmp/artifacts/tmp");
  assert.equal(env.TMP, "/tmp/artifacts/tmp");
  assert.equal(env.IS_WEBPACK_TEST, "1");
  assert.equal(env.IS_TURBOPACK_TEST, undefined);
});

test("harnessEnv keeps next-default free of explicit bundler test flags", () => {
  const nextDir = fakeNextCheckout();
  const options = parseArgs(["group", "--bundler", "next-default"], {
    IS_WEBPACK_TEST: "1",
    IS_TURBOPACK_TEST: "1",
  });
  const env = harnessEnv({
    options,
    nextDir,
    brrrdBin: "/tmp/brrrd-bin",
    artifactsDir: "/tmp/artifacts",
  });

  assert.equal(env.IS_WEBPACK_TEST, undefined);
  assert.equal(env.IS_TURBOPACK_TEST, undefined);
});

test("harnessEnv wires optional Adapter API context capture", () => {
  const nextDir = fakeNextCheckout();
  const options = parseArgs([
    "fixture",
    "--fixture",
    "test/e2e/sample/sample.test.ts",
    "--capture-context",
  ], {});
  const env = harnessEnv({
    options,
    nextDir,
    brrrdBin: "/tmp/brrrd-bin",
    artifactsDir: "/tmp/artifacts",
  });

  assert.equal(env.BRRRD_HARNESS_CAPTURE_CONTEXT, "1");
  assert.equal(env.BRRRD_ADAPTER_DEBUG_CONTEXT, "1");
});

test("artifactRunDir derives a stable readable target label", () => {
  const options = parseArgs([
    "fixture",
    "--fixture",
    "test/e2e/i18n-ignore-rewrite-source-locale/rewrites.test.ts",
    "--artifacts-dir",
    "/tmp/brrrd-artifacts",
  ], {});

  const dir = artifactRunDir(options);

  assert.equal(path.dirname(dir), "/tmp/brrrd-artifacts");
  assert.match(path.basename(dir), /fixture-webpack-test-e2e-i18n-ignore-rewrite-source-locale-rewrites\.test\.ts$/);
});
