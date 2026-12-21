#!/bin/sh
# Local CI for stremio-webos. Usage: tools/run-local-ci.sh syntax|fast|full|lint
# lint: eslint, stylelint, and file-kind checks. fast: lint, syntax, staged secret scan.
# full: fast plus profiles, build, history secret scan.

set -e

ROOT=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
cd "$ROOT"
MODE=${1:-full}
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    printf '%s\n' "ERROR: $1 is required for local CI" >&2
    exit 127
  }
}

# Skip generated and vendor trees. Extra find predicates come in as "$@".
find_src() {
  find . \
    \( -path './.git' -o -path './node_modules' -o -path './service/www' \
       -o -path './service/bin' -o -path './build' \
       -o -path './macapp/src-tauri/target' -o -path './macapp/src-tauri/gen' \) -prune -o \
    "$@" -print
}

run_each() {
  list=$1
  cmd=$2
  while IFS= read -r file; do
    [ -n "$file" ] || continue
    "$cmd" "$file"
  done <"$list"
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
  git ls-files '*.css' >"$WORK/css.txt"
  test -s "$WORK/css.txt" || { printf '%s\n' 'ERROR: no tracked CSS files found' >&2; exit 1; }
  run_each "$WORK/css.txt" stylelint_file
  run_file_kinds
}

lint_json_file() {
  case "$1" in
    */server-settings.json) return 0 ;;
  esac
  python3 -c 'import json,sys; json.load(open(sys.argv[1], encoding="utf-8"))' "$1"
}

lint_shell_file() {
  first=$(sed -n '1p' "$1")
  case "$first" in
    *zsh*)
      need_cmd zsh
      zsh -n "$1"
      ;;
    *)
      shellcheck "$1"
      ;;
  esac
}

stylelint_file() {
  node_modules/.bin/stylelint "$1" --config stylelint.config.mjs
}

run_file_kinds() {
  # Docs: https://www.shellcheck.net/wiki/Home
  need_cmd shellcheck
  printf '%s\n' "==> shellcheck"
  if ! git ls-files '*.sh' >"$WORK/sh.txt"; then
    printf '%s\n' 'ERROR: shell file discovery failed' >&2
    exit 1
  fi
  if ! git ls-files .githooks/* tooling/agent-config/githooks/* >>"$WORK/sh.txt"; then
    printf '%s\n' 'ERROR: hook file discovery failed' >&2
    exit 1
  fi
  sort -u "$WORK/sh.txt" -o "$WORK/sh.txt"
  test -s "$WORK/sh.txt" || { printf '%s\n' 'ERROR: no tracked shell files found' >&2; exit 1; }
  run_each "$WORK/sh.txt" lint_shell_file

  # Docs: https://docs.astral.sh/ruff/linter/
  need_cmd ruff
  printf '%s\n' "==> ruff"
  git ls-files '*.py' ':!:tooling/**' >"$WORK/py.txt"
  test -s "$WORK/py.txt" || { printf '%s\n' 'ERROR: no tracked Python files found' >&2; exit 1; }
  xargs ruff check --force-exclude <"$WORK/py.txt"

  # Docs: plutil(1) Darwin, -lint
  need_cmd plutil
  printf '%s\n' "==> plutil -lint"
  find_src -name '*.plist' -type f | sort >"$WORK/plist.txt"
  run_each "$WORK/plist.txt" plutil_lint

  # Docs: https://gnome.pages.gitlab.gnome.org/libxml2/xmllint.html
  need_cmd xmllint
  printf '%s\n' "==> xmllint"
  find_src -name '*.xml' -type f | sort >"$WORK/xml.txt"
  run_each "$WORK/xml.txt" xmllint_file

  # Docs: https://docs.python.org/3/library/json.html#json.load
  need_cmd python3
  printf '%s\n' "==> json.load"
  find_src -name '*.json' -type f | sort >"$WORK/json.txt"
  run_each "$WORK/json.txt" lint_json_file

  # Docs: https://github.com/rhysd/actionlint/blob/v1.7.12/docs/usage.md
  need_cmd actionlint
  printf '%s\n' "==> actionlint"
  actionlint
}

plutil_lint() {
  plutil -lint "$1"
}

xmllint_file() {
  xmllint --noout --nonet "$1"
}

run_syntax() {
  need_cmd node
  need_cmd python3
  printf '%s\n' '==> python syntax'
  git ls-files '*.py' >"$WORK/py-syntax.txt"
  xargs python3 -c 'import ast, pathlib, sys; [ast.parse(pathlib.Path(p).read_text(encoding="utf-8"), filename=p) for p in sys.argv[1:]]' <"$WORK/py-syntax.txt"
  printf '%s\n' "==> node --check"
  list="$WORK/js.txt"
  find app service samsung mac macapp tools tooling \
    \( -name node_modules -o -name www -o -name bin -o -name dist \) -prune -o \
    \( -name '*.js' -o -name '*.cjs' -o -name '*.mjs' \) -type f -print >"$list"
  while IFS= read -r file; do
    case "$file" in
      service/server.js|service/mlkem.cjs) continue ;;
    esac
    node --check "$file"
  done <"$list"
  node --check macapp/dist/retry.js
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
  lint)
    run_lint
    printf '%s\n' "==> lint passed"
    exit 0
    ;;
  fast|full) ;;
  *)
    printf '%s\n' "Usage: tools/run-local-ci.sh syntax|fast|full|lint" >&2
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
