#!/bin/bash
# Bundles ML-KEM-768 (FIPS 203, from @noble/post-quantum, audited, MIT) into one CommonJS file the TV's Node 16 can load.
# The TV engine has no native ML-KEM; the bundle is service/mlkem.cjs and is copied next to securechannel.js on the computer.
# Usage: tools/build-mlkem.sh   (needs network and npm; verifies the registry attestations of the packages it installs)
set -euo pipefail
VERSION="0.7.1"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
npm init -y >/dev/null
npm install --no-audit --no-fund --ignore-scripts "@noble/post-quantum@$VERSION" esbuild >/dev/null
npm audit signatures
cat > entry.js <<'JS'
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
export { ml_kem768 };
JS
npx esbuild entry.js --bundle --format=cjs --platform=node --target=node16 --minify --outfile="$HERE/service/mlkem.cjs"
shasum -a 256 "$HERE/service/mlkem.cjs"
