import { createRequire } from "node:module";
import * as path from "node:path";
import type { NextConfigComplete } from "next/dist/server/config-shared.js";

// workerd's synchronous zlib rejects a maxOutputLength above Z_MAX_CHUNK
// (128 MiB): workerd v1.20261129.1 src/workerd/api/node/zlib-util.h:28,
// checked by checkChunkOptions in src/workerd/api/node/zlib-util.c++:67.
export const WORKERD_INFLATE_MAX_OUTPUT_BYTES = 128 * 1024 * 1024;

// Next inflates a postponed state's resume data cache with
// `maxOutputLength: maxPostponedStateSizeBytes * 5`
// (next/dist/server/resume-data-cache/resume-data-cache.js, createRenderResumeDataCache).
// test/postponed-state-limit.test.mjs fails if the installed Next changes it.
export const NEXT_RESUME_INFLATE_MULTIPLIER = 5;

// The largest maxPostponedStateSize whose inflate limit workerd accepts. Above
// it every resume of a shell with cached data fails to parse its postponed
// state, and Next silently stops server-rendering the dynamic regions.
export const MAX_POSTPONED_STATE_SIZE_BYTES = Math.floor(
  WORKERD_INFLATE_MAX_OUTPUT_BYTES / NEXT_RESUME_INFLATE_MULTIPLIER,
);

export class PostponedStateLimitError extends Error {
  override name = "PostponedStateLimitError";
}

type SizeParser = (size: string | number) => number | undefined;

function nextSizeParser(projectDir: string): SizeParser {
  const projectRequire = createRequire(path.join(projectDir, "package.json"));
  return projectRequire("next/dist/shared/lib/size-limit.js").parseMaxPostponedStateSize;
}

/**
 * Sets `experimental.maxPostponedStateSize` to the brrrd runtime's limit when the
 * app does not set it, and refuses a configured value the runtime cannot inflate.
 */
export function applyPostponedStateLimit(
  config: NextConfigComplete,
  projectDir: string,
  parse?: SizeParser,
): void {
  const experimental = (config.experimental ??= {} as NextConfigComplete["experimental"]);
  const configured = experimental.maxPostponedStateSize as string | number | undefined;
  if (configured === undefined) {
    experimental.maxPostponedStateSize = MAX_POSTPONED_STATE_SIZE_BYTES as never;
    return;
  }
  const bytes = (parse ?? nextSizeParser(projectDir))(configured);
  if (bytes === undefined || bytes > MAX_POSTPONED_STATE_SIZE_BYTES) {
    throw new PostponedStateLimitError(
      `experimental.maxPostponedStateSize ${JSON.stringify(configured)} must be a size of at most ` +
        `${MAX_POSTPONED_STATE_SIZE_BYTES} bytes on the brrrd runtime. Next inflates cached data of a postponed page with ` +
        `${NEXT_RESUME_INFLATE_MULTIPLIER} times this size as its output limit, and the workerd runtime ` +
        `accepts at most ${WORKERD_INFLATE_MAX_OUTPUT_BYTES} bytes. Set it to ${MAX_POSTPONED_STATE_SIZE_BYTES} or less, or remove it.`,
    );
  }
}
