#!/usr/bin/env bash
# SPDX-License-Identifier: MPL-2.0
set -euo pipefail

web=$(cd "$(dirname "$0")" && pwd)
caddy=$(command -v "${CADDY_BIN:-caddy}")
[[ $("$caddy" version | cut -d" " -f1) == v2.5.2 ]]
tmp=$(mktemp -d)
cleanup() {
  if [[ -n ${pid:-} ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

mkdir -p "$tmp/www/nested"
cd "$tmp/www"
asset=nested/main.0123456789abcdef.js
node -e 'process.stdout.write("console.log(42);\n".repeat(4096))' > "$asset"
echo 'SPA entry' > index.html
cp "$asset" cos-config.js
echo '{"version":"fixture"}' > _version.json
node "$web/precompressAssets.mjs" "$PWD"
[[ ! -f cos-config.js.br && ! -f cos-config.js.gz ]]
# Deployment-provided runtime files may change without a rebuild.
cp "$asset.br" cos-config.js.br
cp "$asset.br" index.html.br

# Use the shipping routes on a private loopback port; keep the developer's Caddy admin API untouched.
port=$(node -e 'const s=require("node:net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});')
awk -v addr="http://127.0.0.1:$port" 'NR==1 {print; print " admin off"; next} /^:8080 / {sub(":8080",addr)} {print}' "$web/Caddyfile" > "$tmp/Caddyfile"
XDG_CONFIG_HOME="$tmp/config" XDG_DATA_HOME="$tmp/data" "$caddy" run --config "$tmp/Caddyfile" > "$tmp/server.log" 2>&1 &
pid=$!
url="http://127.0.0.1:$port/"
for _ in {1..50}; do
  if curl -fsS "$url" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$pid" 2>/dev/null; then cat "$tmp/server.log"; exit 1; fi
  sleep 0.1
done

get() {
  [[ $(curl -sS -D "$tmp/raw" -o "$tmp/body" -w '%{http_code}' -H "Accept-Encoding: $1" "$url$2") == 200 ]]
  tr -d '\r' < "$tmp/raw" > "$tmp/headers"
}
for encoding in br gzip identity 'br;q=0,gzip;q=0'; do
  get "$encoding" "$asset?v=1"
  grep -iqx 'cache-control: public, max-age=31536000, immutable' "$tmp/headers"
  [[ $(grep -icx 'vary: Accept-Encoding' "$tmp/headers") == 1 ]]
  ! grep -iq '^etag: "' "$tmp/headers" || exit 1
  case "$encoding" in
    br|gzip)
      grep -iqx "content-encoding: $encoding" "$tmp/headers"
      node -e 'const fs=require("node:fs"), z=require("node:zlib"); const body=fs.readFileSync(process.argv[2]); const raw=process.argv[1]==="br"?z.brotliDecompressSync(body):z.gunzipSync(body); require("node:assert/strict").deepEqual(raw,fs.readFileSync(process.argv[3]));' "$encoding" "$tmp/body" "$asset"
      ;;
    *) ! grep -iq '^content-encoding:' "$tmp/headers" || exit 1; cmp "$asset" "$tmp/body" ;;
  esac
done
for path in '' 'index.html' 'record/view' 'missing.0123456789abcdef.js'; do
  get br "$path"
  grep -iqx 'cache-control: no-cache' "$tmp/headers"
  cmp index.html "$tmp/body"
done
for path in cos-config.js _version.json; do
  get br "$path?v=2"
  grep -iqx 'cache-control: no-cache' "$tmp/headers"
  cmp "$path" "$tmp/body"
done
echo 'Caddy static delivery checks passed'
