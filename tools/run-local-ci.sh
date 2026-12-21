#!/bin/sh
# Local CI for stremio-webos. Usage: tools/run-local-ci.sh syntax|fast|full
# fast: lint, syntax, staged secret scan. full: fast plus profiles, build, history secret scan.

set -e

ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
cd "$ROOT"
MODE=${1:-full}

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    printf '%s\n' "ERROR: $1 is required for local CI" >&2
    exit 127
  }
}

run_lint() {
  test -x node_modules/.bin/eslint || {
    printf '%s\n' "ERROR: run npm install so eslint is in node_modules/.bin" >&2
    exit 127
  }
  test -x node_modules/.bin/stylelint || {
    printf '%s\n' "ERROR: run npm install so stylelint is in node_modules/.bin" >&2
    exit 127
  }
  printf '%s\n' "==> eslint"
  node_modules/.bin/eslint --no-config-lookup --config eslint.config.mjs .
  printf '%s\n' "==> stylelint"
  node_modules/.bin/stylelint "service/*.css" --config stylelint.config.mjs
}

run_syntax() {
  need_cmd node
  printf '%s\n' "==> node --check"
  list=$(mktemp)
  trap 'rm -f "$list"' EXIT
  find app service samsung mac macapp tools \
    \( -name node_modules -o -name www -o -name bin -o -name dist \) -prune -o \
    \( -name '*.js' -o -name '*.cjs' -o -name '*.mjs' \) -type f -print >"$list"
  while IFS= read -r file; do
    case "$file" in
      service/server.js|service/mlkem.cjs) continue ;;
    esac
    node --check "$file"
  done <"$list"
}

run_secrets_staged() {
  need_cmd gitleaks
  printf '%s\n' "==> gitleaks staged"
  gitleaks git --staged --redact --no-banner --log-level warn
}

run_secrets_history() {
  need_cmd gitleaks
  printf '%s\n' "==> gitleaks history"
  gitleaks git --redact --no-banner --log-level warn
}

run_full() {
  printf '%s\n' "==> target profiles"
  make check-profiles
  printf '%s\n' "==> build (patches fuzz 0, brand gate, compat gate)"
  make build
  run_secrets_history
}

case "$MODE" in
  syntax)
    run_syntax
    printf '%s\n' "==> syntax passed"
    exit 0
    ;;
  fast|full) ;;
  *)
    printf '%s\n' "Usage: tools/run-local-ci.sh syntax|fast|full" >&2
    exit 2
    ;;
esac

run_lint
run_syntax
run_secrets_staged
if [ "$MODE" = full ]; then
  run_full
fi
printf '%s\n' "==> local CI $MODE passed"
