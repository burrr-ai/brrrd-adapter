# Next official adapter harness

The manual GitHub workflow runs Next's official deploy tests against the
`workerd-node-v1` runtime on Linux ARM64. Supply the protected-main brrrd
producer's full source SHA, native Actions artifact ID, and archive digest.
The build job verifies those inputs, builds the adapter and Next.js checkout,
and stages the verified native CLI for the selected shards. [Workflow](../.github/workflows/next-adapter-harness.yml)

Choose `webpack`, `turbopack`, or `next-default`. The last option lets the
selected Next.js ref choose its bundler and leaves both test flags unset.
Use `group=1/64` for a smoke run, a comma-separated list for several shards,
or `group=all` for all 64. A passing shard covers its own tests and bundler.

## Local execution

Build the adapter once with `pnpm install --frozen-lockfile` and `pnpm build`.
Prepare a Next.js checkout with its test dependencies and Playwright Chromium.
Pass the exact native static `brrrd` CLI and checkout on each run, either with
the flags below or through `BRRRD_BIN` and `NEXT_DIR`.

```sh
pnpm harness:group --group 1/64 --bundler webpack \
  --next-dir /absolute/next.js --brrrd-bin /absolute/brrrd
pnpm harness:fixture --fixture test/e2e/app-dir/app/index.test.ts --bundler turbopack \
  --next-dir /absolute/next.js --brrrd-bin /absolute/brrrd
pnpm harness:harvest --groups 1/64,2/64 --bundlers webpack,turbopack --expand-fixtures \
  --next-dir /absolute/next.js --brrrd-bin /absolute/brrrd
```

Deploy waits for the native readiness endpoint. Each fixture has its own cache
directories and writes build, server, and deployment diagnostics. Cleanup uses
the recorded process identity to stop the deployment. Local runs
record the command, selected Node version and exit status under
`../.brrrd-local-harness` by default. Supply `--artifacts-dir` to choose the
location. `--expand-fixtures` gets the test list from the selected Next checkout
and schedules individual fixtures.

## Results and triage

Use the current run's fixture results and classify failures as adapter, runtime,
upstream assumptions, unsupported, or infrastructure. Record the affected ref
and bundler along with the reason and retry condition for any exclusion. Ledger
tools can import an existing harvest summary or completed local harness result.
Run `pnpm harness:ledger --help` for the supported commands. [Event log](next-harness-failure-ledger.jsonl) · [Ledger state](next-harness-failure-ledger.state.json)

Earlier pass and failure counts describe the exact revisions and inputs in
their records. [June 2026 results](evidence/next-official-harness-2026-06.md)
