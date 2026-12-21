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

HOOK_DIRS=".githooks tooling/agent-config/githooks"

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    printf '%s\n' "ERROR: $1 is required for local CI" >&2
    exit 127
  }
}

# Skip generated and vendor trees. Extra find predicates come in as "$@".
find_src() {
  find . \
    \( -path './.git' -o -path './node_modules' -o -path '*/node_modules' \
       -o -path './service/www' -o -path './service/bin' -o -path './build' \
       -o -path './macapp/src-tauri/target' -o -path './macapp/src-tauri/gen' \) -prune -o \
    "$@" -print0
}

# Tracked files plus untracked, non-ignored files. NUL-separated.
list_git_src() {
  dest=$1
  shift
  git ls-files -z --cached --others --exclude-standard -- "$@" >"$dest"
}

require_list() {
  list=$1
  label=$2
  if [ ! -s "$list" ]; then
    printf '%s\n' "ERROR: no $label found" >&2
    exit 1
  fi
}

require_hook_dirs() {
  for dir in $HOOK_DIRS; do
    if [ ! -d "$dir" ]; then
      printf '%s\n' "ERROR: hook folder missing: $dir" >&2
      exit 1
    fi
    list_git_src "$WORK/hooks-$(basename "$dir").txt" "$dir"
    require_list "$WORK/hooks-$(basename "$dir").txt" "hook files in $dir"
  done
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
  list_git_src "$WORK/css.txt" '*.css'
  require_list "$WORK/css.txt" 'CSS files'
  # Inner sh expands "$@"; this shell must not.
  # shellcheck disable=SC2016
  xargs -0 sh -c 'set -e; for f in "$@"; do node_modules/.bin/stylelint "$f" --config stylelint.config.mjs; done' sh <"$WORK/css.txt"
  run_file_kinds
}

run_file_kinds() {
  # Docs: https://www.shellcheck.net/wiki/Home
  need_cmd shellcheck
  printf '%s\n' "==> shellcheck"
  require_hook_dirs
  list_git_src "$WORK/sh.txt" '*.sh' .githooks tooling/agent-config/githooks
  require_list "$WORK/sh.txt" 'shell files'
  # Inner sh expands "$@"; this shell must not.
  # shellcheck disable=SC2016
  xargs -0 sh -c '
    set -e
    for f in "$@"; do
      first=$(sed -n "1p" "$f")
      case "$first" in
        *zsh*)
          command -v zsh >/dev/null 2>&1 || {
            printf "%s\n" "ERROR: zsh is required for local CI" >&2
            exit 127
          }
          zsh -n "$f"
          ;;
        *)
          shellcheck "$f"
          ;;
      esac
    done
  ' sh <"$WORK/sh.txt"

  # Docs: https://docs.astral.sh/ruff/linter/
  need_cmd ruff
  printf '%s\n' "==> ruff"
  list_git_src "$WORK/py.txt" '*.py' ':!:tooling/**'
  require_list "$WORK/py.txt" 'Python files'
  xargs -0 ruff check --force-exclude <"$WORK/py.txt"

  # Docs: plutil(1) Darwin, -lint
  need_cmd plutil
  printf '%s\n' "==> plutil -lint"
  find_src -name '*.plist' -type f >"$WORK/plist.txt"
  require_list "$WORK/plist.txt" 'plist files'
  # Inner sh expands "$@"; this shell must not.
  # shellcheck disable=SC2016
  xargs -0 sh -c 'set -e; for f in "$@"; do plutil -lint "$f"; done' sh <"$WORK/plist.txt"

  # Docs: https://gnome.pages.gitlab.gnome.org/libxml2/xmllint.html
  need_cmd xmllint
  printf '%s\n' "==> xmllint"
  find_src -name '*.xml' -type f >"$WORK/xml.txt"
  require_list "$WORK/xml.txt" 'xml files'
  # Inner sh expands "$@"; this shell must not.
  # shellcheck disable=SC2016
  xargs -0 sh -c 'set -e; for f in "$@"; do xmllint --noout --nonet "$f"; done' sh <"$WORK/xml.txt"

  # Docs: https://docs.python.org/3/library/json.html#json.load
  need_cmd python3
  printf '%s\n' "==> json.load"
  find_src -name '*.json' -type f >"$WORK/json.txt"
  require_list "$WORK/json.txt" 'json files'
  # Inner sh expands "$@"; this shell must not.
  # shellcheck disable=SC2016
  xargs -0 sh -c '
    set -e
    for f in "$@"; do
      case "$f" in
        */server-settings.json) continue ;;
      esac
      python3 -c "import json,sys; json.load(open(sys.argv[1], encoding=\"utf-8\"))" "$f"
    done
  ' sh <"$WORK/json.txt"

  # Docs: https://github.com/rhysd/actionlint/blob/v1.7.12/docs/usage.md
  need_cmd actionlint
  printf '%s\n' "==> actionlint"
  if [ ! -d .github/workflows ]; then
    printf '%s\n' 'ERROR: .github/workflows is missing' >&2
    exit 1
  fi
  find .github/workflows \( -name '*.yml' -o -name '*.yaml' \) -type f -print0 >"$WORK/workflows.txt"
  require_list "$WORK/workflows.txt" 'GitHub workflow files'
  actionlint
}

run_syntax() {
  need_cmd node
  need_cmd python3
  printf '%s\n' '==> python syntax'
  list_git_src "$WORK/py-syntax.txt" '*.py'
  require_list "$WORK/py-syntax.txt" 'Python files'
  xargs -0 python3 -c 'import ast, pathlib, sys; [ast.parse(pathlib.Path(p).read_text(encoding="utf-8"), filename=p) for p in sys.argv[1:]]' <"$WORK/py-syntax.txt"
  printf '%s\n' "==> node --check"
  find_src \( -name '*.js' -o -name '*.cjs' -o -name '*.mjs' \) -type f >"$WORK/js.txt"
  require_list "$WORK/js.txt" 'JavaScript files'
  # Inner sh expands "$@"; this shell must not.
  # shellcheck disable=SC2016
  xargs -0 sh -c '
    set -e
    for f in "$@"; do
      case "$f" in
        ./service/server.js|service/server.js|./service/mlkem.cjs|service/mlkem.cjs) continue ;;
      esac
      node --check "$f"
    done
  ' sh <"$WORK/js.txt"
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
