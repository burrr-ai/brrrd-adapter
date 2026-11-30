# Shared snapshots for the Next deploy, logs, and cleanup entry points.
persist_diagnostics() {
  if [[ -z "${GITHUB_WORKSPACE:-}" ]]; then
    return 0
  fi

  local phase="$1"
  local digest
  digest="$(
    node --input-type=module -e '
      import crypto from "node:crypto";
      console.log(crypto.createHash("sha1").update(process.cwd()).digest("hex"));
    '
  )"
  local dest="$GITHUB_WORKSPACE/harness-diagnostics/$phase/$digest"
  mkdir -p "$dest"
  printf '%s\n' "$PWD" > "$dest/source.txt"

  local file
  local files=(.adapter-build.log .adapter-server.log .brrrd-harness/deployment.json)
  if [[ "$phase" != "deploy-failed" ]]; then
    files+=(
      .next/routes-manifest.json
      .next/prerender-manifest.json
      .next/build-manifest.json
      .next/app-build-manifest.json
      .next/server/app-paths-manifest.json
      .next/server/pages-manifest.json
      .next/server/middleware-manifest.json
      dist/brrrd/manifest.json
      dist/brrrd/adapter-context.json
    )
  fi
  if [[ "$phase" == "final" && -d .next/static ]]; then
    while IFS= read -r -d '' file; do
      files+=("$file")
    done < <(find .next/static -type f \( -name "_buildManifest.js" -o -name "_ssgManifest.js" \) -print0)
  fi

  for file in "${files[@]}"; do
    if [[ -f "$file" ]]; then
      local safe_file="$file"
      safe_file="${safe_file#.}"
      safe_file="${safe_file//\/./\/}"
      mkdir -p "$dest/$(dirname "$safe_file")"
      cp "$file" "$dest/$safe_file"
    fi
  done

  if [[ "$phase" == "live" && "${BRRRD_HARNESS_COPY_PACKAGE:-0}" == "1" && -d "dist/brrrd" ]]; then
    rm -rf "$dest/dist/brrrd-package"
    mkdir -p "$dest/dist"
    cp -R "dist/brrrd" "$dest/dist/brrrd-package"
  fi
}
