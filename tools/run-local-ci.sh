#!/bin/sh
# Local CI for stremio-webos.
# Usage: tools/run-local-ci.sh syntax|fast|full|lint|test [--index | --rev TREE_ISH [--scan LOG_OPTS]]
# lint: eslint, stylelint, and file-kind checks. test: service/test/test-*.js.
# fast: lint, syntax, secret scan of the staged changes or pushed commits.
# full: fast plus profiles, build, service tests, history secret scan.
# Source of the files (default: the working tree, a preview only):
#   --index           the tree about to be committed (the commit hook)
#   --rev TREE_ISH    that commit's tree (the push hook and the merge gate); --scan LOG_OPTS
#                     names the commits the fast secret scan reads, default the history of TREE_ISH
# A snapshot is exported to a scratch folder, so uncommitted edits can neither hide nor cause a failure.

set -e

REPO=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
cd "$REPO"

usage() {
  printf '%s\n' "Usage: tools/run-local-ci.sh syntax|fast|full|lint|test [--index | --rev TREE_ISH [--scan LOG_OPTS]]" >&2
  exit 2
}

MODE=${1:-full}
if [ $# -gt 0 ]; then
  shift
fi
SOURCE=worktree
REV=
SCAN=
while [ $# -gt 0 ]; do
  case "$1" in
    --index) SOURCE=index ;;
    --rev)
      [ $# -ge 2 ] || usage
      SOURCE=rev
      REV=$2
      shift
      ;;
    --scan)
      [ $# -ge 2 ] || usage
      SCAN=$2
      shift
      ;;
    *) usage ;;
  esac
  shift
done
case "$MODE" in
  syntax | fast | full | lint | test) ;;
  *) usage ;;
esac

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
GITDIR=$(git rev-parse --absolute-git-dir)
SNAP=$WORK/tree
SNAP_INDEX=

# shellcheck source=tools/ci-snapshot.sh
. "$REPO/tools/ci-snapshot.sh"

HOOK_DIRS=".githooks tooling/agent-config/githooks"

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    printf '%s\n' "ERROR: $1 is required for local CI" >&2
    exit 127
  }
}

# Export the chosen tree and continue inside it; the working tree is the default source.
enter_source() {
  case "$SOURCE" in
    worktree)
      printf '%s\n' "==> source: working tree (preview; hooks and the merge gate check committed content)"
      return 0
      ;;
    index) tree=$(git write-tree) ;;
    rev) tree=$(git rev-parse --verify "$REV^{tree}") ;;
  esac
  printf '%s\n' "==> source: $SOURCE tree $tree"
  snapshot_export "$tree" "$SNAP"
  snapshot_seed "$SNAP"
  cd "$SNAP"
}

# Skip generated and vendor trees. Extra find predicates come in as "$@".
find_src() {
  find . \
    \( -path './.git' -o -path './node_modules' -o -path '*/node_modules' \
       -o -path './service/www' -o -path './service/bin' -o -path './build' \
       -o -path './macapp/src-tauri/target' -o -path './macapp/src-tauri/gen' \) -prune -o \
    "$@" -print0
}

# Files of the source tree matching the pathspecs, NUL-separated. The working tree adds
# untracked, non-ignored files; a snapshot lists exactly the exported tree.
list_git_src() {
  dest=$1
  shift
  if [ "$SOURCE" = worktree ]; then
    git ls-files -z --cached --others --exclude-standard -- "$@" >"$dest"
  else
    GIT_DIR=$GITDIR GIT_INDEX_FILE=$SNAP_INDEX GIT_WORK_TREE=$SNAP \
      git ls-files -z --cached -- "$@" >"$dest"
  fi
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

# Docs: https://www.shellcheck.net/wiki/Home
check_shell() {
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
          shellcheck -x "$f"
          ;;
      esac
    done
  ' sh <"$WORK/sh.txt"
}

# Docs: https://docs.astral.sh/ruff/linter/
check_python() {
  need_cmd ruff
  printf '%s\n' "==> ruff"
  list_git_src "$WORK/py.txt" '*.py' ':!:tooling/**'
  require_list "$WORK/py.txt" 'Python files'
  xargs -0 ruff check --force-exclude <"$WORK/py.txt"
}

# Docs: plutil(1) Darwin -lint, https://gnome.pages.gitlab.gnome.org/libxml2/xmllint.html
check_plist_xml() {
  need_cmd plutil
  printf '%s\n' "==> plutil -lint"
  find_src -name '*.plist' -type f >"$WORK/plist.txt"
  require_list "$WORK/plist.txt" 'plist files'
  # Inner sh expands "$@"; this shell must not.
  # shellcheck disable=SC2016
  xargs -0 sh -c 'set -e; for f in "$@"; do plutil -lint "$f"; done' sh <"$WORK/plist.txt"
  need_cmd xmllint
  printf '%s\n' "==> xmllint"
  find_src -name '*.xml' -type f >"$WORK/xml.txt"
  require_list "$WORK/xml.txt" 'xml files'
  # Inner sh expands "$@"; this shell must not.
  # shellcheck disable=SC2016
  xargs -0 sh -c 'set -e; for f in "$@"; do xmllint --noout --nonet "$f"; done' sh <"$WORK/xml.txt"
}

# Docs: https://docs.python.org/3/library/json.html#json.load
check_json() {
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
}

# Docs: https://github.com/rhysd/actionlint/blob/v1.7.12/docs/usage.md
check_workflows() {
  need_cmd actionlint
  printf '%s\n' "==> actionlint"
  if [ ! -d .github/workflows ]; then
    printf '%s\n' 'ERROR: .github/workflows is missing' >&2
    exit 1
  fi
  find .github/workflows \( -name '*.yml' -o -name '*.yaml' \) -type f -print0 >"$WORK/workflows.txt"
  require_list "$WORK/workflows.txt" 'GitHub workflow files'
  xargs -0 actionlint <"$WORK/workflows.txt"
}

run_file_kinds() {
  check_shell
  check_python
  check_plist_xml
  check_json
  check_workflows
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

# The service tests in service/test; each file exits non-zero on a failed assertion.
run_tests() {
  need_cmd node
  printf '%s\n' "==> service tests"
  list_git_src "$WORK/tests.txt" 'service/test/test-*.js'
  require_list "$WORK/tests.txt" 'service test files'
  # Inner sh expands "$@"; this shell must not.
  # shellcheck disable=SC2016
  xargs -0 sh -c 'set -e; for f in "$@"; do printf "%s\n" "--> $f"; node "$f"; done' sh <"$WORK/tests.txt"
}

# The secret scan reads the repository itself: the staged changes, or the commits being checked.
run_secrets_fast() {
  need_cmd gitleaks
  if [ "$SOURCE" = rev ]; then
    printf '%s\n' "==> gitleaks commits (${SCAN:-$REV})"
    (cd "$REPO" && gitleaks git --log-opts="${SCAN:-$REV}" --redact --no-banner --log-level warn)
  else
    printf '%s\n' "==> gitleaks staged"
    (cd "$REPO" && gitleaks git --staged --redact --no-banner --log-level warn)
  fi
}

run_secrets_history() {
  need_cmd gitleaks
  printf '%s\n' "==> gitleaks history"
  if [ "$SOURCE" = rev ]; then
    (cd "$REPO" && gitleaks git --log-opts="$REV" --redact --no-banner --log-level warn)
  else
    (cd "$REPO" && gitleaks git --redact --no-banner --log-level warn)
  fi
}

run_full() {
  printf '%s\n' "==> target profiles"
  make check-profiles
  printf '%s\n' "==> build (patches fuzz 0, brand gate, compat gate)"
  make build
  run_tests
  run_secrets_history
}

enter_source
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
  test)
    run_tests
    printf '%s\n' "==> tests passed"
    exit 0
    ;;
esac

run_lint
run_syntax
run_secrets_fast
if [ "$MODE" = full ]; then
  run_full
fi
printf '%s\n' "==> local CI $MODE passed"
