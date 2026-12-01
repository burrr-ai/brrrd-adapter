import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  MAX_POSTPONED_STATE_SIZE_BYTES,
  NEXT_RESUME_INFLATE_MULTIPLIER,
  PostponedStateLimitError,
  WORKERD_INFLATE_MAX_OUTPUT_BYTES,
  applyPostponedStateLimit,
} from "../dist/postponed-state-limit.js";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(path.join(repo, "package.json"));

test("installed Next inflates the resume data cache with the multiplier the limit assumes", () => {
  const source = fs.readFileSync(require.resolve("next/dist/server/resume-data-cache/resume-data-cache.js"), "utf8");
  assert.match(source, new RegExp(`maxOutputLength: maxDecompressedSize`));
  assert.ok(
    source.includes(`maxPostponedStateSizeBytes ? maxPostponedStateSizeBytes * ${NEXT_RESUME_INFLATE_MULTIPLIER} :`),
    "Next changed how it derives the resume inflate limit; update NEXT_RESUME_INFLATE_MULTIPLIER",
  );
  assert.ok(MAX_POSTPONED_STATE_SIZE_BYTES * NEXT_RESUME_INFLATE_MULTIPLIER <= WORKERD_INFLATE_MAX_OUTPUT_BYTES);
  assert.ok((MAX_POSTPONED_STATE_SIZE_BYTES + 1) * NEXT_RESUME_INFLATE_MULTIPLIER > WORKERD_INFLATE_MAX_OUTPUT_BYTES);
});

test("an unset maxPostponedStateSize gets the runtime limit", () => {
  const config = {};
  applyPostponedStateLimit(config, repo);
  assert.equal(config.experimental.maxPostponedStateSize, MAX_POSTPONED_STATE_SIZE_BYTES);
});

test("a configured size at or below the limit is kept", () => {
  for (const size of ["20mb", "25 MB", MAX_POSTPONED_STATE_SIZE_BYTES]) {
    const config = { experimental: { maxPostponedStateSize: size } };
    applyPostponedStateLimit(config, repo);
    assert.equal(config.experimental.maxPostponedStateSize, size);
  }
});

test("a configured size above the limit fails the build and names the limit", () => {
  for (const size of ["100mb", "26mb", MAX_POSTPONED_STATE_SIZE_BYTES + 1, "not a size"]) {
    assert.throws(
      () => applyPostponedStateLimit({ experimental: { maxPostponedStateSize: size } }, repo),
      (error) => error instanceof PostponedStateLimitError
        && error.message.includes(String(MAX_POSTPONED_STATE_SIZE_BYTES))
        && error.message.includes(String(WORKERD_INFLATE_MAX_OUTPUT_BYTES)),
    );
  }
});
