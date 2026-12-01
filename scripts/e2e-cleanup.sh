#!/usr/bin/env bash
set -euo pipefail

DEPLOYMENT_FILE=".brrrd-harness/deployment.json"

log() {
  printf '[brrrd-harness] %s\n' "$*" >&2
}

source "$(dirname "${BASH_SOURCE[0]}")/harness-diagnostics.sh"
source "$(dirname "${BASH_SOURCE[0]}")/harness-process.sh"
trap 'persist_diagnostics final || true' EXIT

if [[ ! -f "$DEPLOYMENT_FILE" ]]; then
  log "no deployment metadata found; nothing to clean up"
  exit 0
fi

metadata="$(
  node --input-type=module -e '
    import fs from "node:fs";
    try {
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (Number.isSafeInteger(data.pid) && data.pid > 0 &&
          typeof data.processIdentity === "string" && data.processIdentity.length > 0) {
        console.log(data.pid);
        console.log(data.processIdentity);
      }
    } catch {}
  ' "$DEPLOYMENT_FILE"
)"

if [[ -z "$metadata" ]]; then
  log "deployment metadata has no process identity; nothing to clean up"
  exit 0
fi

PID="${metadata%%$'\n'*}"
process_identity="${metadata#*$'\n'}"

same_process() {
  [[ "$(harness_process_identity "$PID")" == "$process_identity" ]]
}

if ! same_process; then
  log "deployment process $PID is no longer running"
  exit 0
fi

log "stopping brrrd process $PID"
kill "$PID" 2>/dev/null || true

for _ in $(seq 1 50); do
  if ! same_process; then
    exit 0
  fi
  sleep 0.1
done

log "process $PID did not exit after SIGTERM; sending SIGKILL"
if same_process; then
  kill -9 "$PID" 2>/dev/null || true
fi
