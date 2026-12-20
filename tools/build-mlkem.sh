#!/bin/bash
# Bundles ML-KEM-768 (FIPS 203, from @noble/post-quantum, audited, MIT) into one CommonJS file the TV's Node 16 can load.
# The TV engine has no native ML-KEM; the bundle is service/mlkem.cjs and is copied next to securechannel.js on the computer.
# Usage: tools/build-mlkem.sh   (needs network and npm; verifies the registry attestations of the packages it installs)
set -euo pipefail
VERSION="0.7.1"
ESBUILD_VERSION="0.25.0"
MLKEM_SHA256="${MLKEM_SHA256:-fd1cc536d946361fc7ab0916c2dba6ab4490b581ceff14e79e5a50a53c1cddcc}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
npm init -y >/dev/null
npm install --no-audit --no-fund --ignore-scripts "@noble/post-quantum@$VERSION" "esbuild@$ESBUILD_VERSION" >/dev/null
npm audit signatures
cat > entry.js <<'JS'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
export { ml_kem768 };
JS
OUT_TMP="$(mktemp)"
trap 'rm -rf "$WORK" "$OUT_TMP"' EXIT
npx esbuild entry.js --bundle --format=cjs --platform=node --target=node16 --minify --outfile="$OUT_TMP"
echo "$MLKEM_SHA256  $OUT_TMP" | shasum -a 256 -c -
mv "$OUT_TMP" "$HERE/service/mlkem.cjs"