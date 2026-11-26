#!/bin/sh
# Build self-contained board-mcpd bundles (Node runtime included) for
# machines that can't reach the npm registry:
#   dist-bundles/board-mcpd-<ver>-win-x64.zip
#   dist-bundles/board-mcpd-<ver>-linux-x64.tar.gz
set -eu
REG="${NPM_REGISTRY:-https://registry.npmjs.org/}"
NODE_VER="${NODE_VER:-22}"
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VER=$(node -p "require('$ROOT/packages/mcpd/package.json').version")
OUT="$ROOT/dist-bundles"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$OUT"

(cd "$ROOT" && npm run build >/dev/null)
for p in core server drivers mcpd; do (cd "$ROOT/packages/$p" && npm pack --pack-destination "$WORK" >/dev/null); done

mkdir -p "$WORK/app"
cd "$WORK/app"
node -e '
const fs = require("fs");
const tgz = fs.readdirSync("..").filter((f) => f.endsWith(".tgz"));
const dep = (n) => "file:../" + tgz.find((f) => f.startsWith("board-mcp-" + n + "-"));
fs.writeFileSync("package.json", JSON.stringify({ name: "board-mcpd-bundle", private: true, type: "module",
  dependencies: { "@board-mcp/mcpd": dep("mcpd"), "@board-mcp/core": dep("core"), "@board-mcp/server": dep("server"), "@board-mcp/drivers": dep("drivers") } }, null, 2));
'
npm install --omit=dev --install-links --no-audit --no-fund --registry "$REG" >/dev/null
cp node_modules/@board-mcp/mcpd/boards.example.yaml "$WORK/"

build() { # $1 = win-x64 | linux-x64
  T="$WORK/board-mcpd-$VER-$1"
  rm -rf "$T"; mkdir -p "$T/runtime"
  cp -r "$WORK/app" "$T/app"
  # Keep only this platform's prebuilt serial binding.
  case "$1" in win-x64) keep=win32-x64 ;; linux-x64) keep=linux-x64 ;; esac
  for d in "$T"/app/node_modules/@serialport/bindings-cpp/prebuilds/*; do [ "$(basename "$d")" = "$keep" ] || rm -rf "$d"; done
  (cd "$WORK" && npm pack "node-$1@$NODE_VER" --registry "$REG" >/dev/null 2>&1 && tar xzf node-$1-*.tgz && rm node-$1-*.tgz)
  cp "$WORK/boards.example.yaml" "$T/"
  if [ "$1" = win-x64 ]; then
    cp "$WORK/package/bin/node.exe" "$T/runtime/"
    printf '@echo off\r\n"%%~dp0runtime\\node.exe" "%%~dp0app\\node_modules\\@board-mcp\\mcpd\\dist\\main.js" %%*\r\n' > "$T/board-mcpd.cmd"
    (cd "$WORK" && python3 -c "
import os, sys, zipfile
src = sys.argv[1]; dst = sys.argv[2]
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED) as z:
    for root, _, files in os.walk(src):
        for f in files:
            p = os.path.join(root, f); z.write(p, os.path.relpath(p, os.path.dirname(src)))
" "$T" "$OUT/board-mcpd-$VER-win-x64.zip")
  else
    cp "$WORK/package/bin/node" "$T/runtime/"
    printf '#!/bin/sh\nD=$(cd "$(dirname "$0")" && pwd)\nexec "$D/runtime/node" "$D/app/node_modules/@board-mcp/mcpd/dist/main.js" "$@"\n' > "$T/board-mcpd"
    chmod +x "$T/board-mcpd" "$T/runtime/node"
    tar czf "$OUT/board-mcpd-$VER-linux-x64.tar.gz" -C "$WORK" "board-mcpd-$VER-$1"
  fi
  rm -rf "$WORK/package"
}
build win-x64
build linux-x64
ls -la "$OUT"
