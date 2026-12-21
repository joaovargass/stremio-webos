#!/bin/sh
# Merge gate for pull requests: one command, exit codes. Publishes nothing and touches no device.
#   tools/merge-gate.sh check HEAD_REF [--base BASE_REF]   make ci on the merge candidate of HEAD_REF
#                                                          into BASE_REF (default dev; main for dev);
#                                                          on a pass, records the candidate tree
#   tools/merge-gate.sh package [REV]                      after the merge: local IPK (and Samsung
#                                                          widget when the Tizen CLI exists) of REV
#                                                          (default HEAD) in dist/release/<short sha>/
#   tools/merge-gate.sh verify TREE                        exit 0 only when check passed that tree
#                                                          (the merge and push hooks ask this)
# Exit codes: 0 pass, 1 CI failed, 2 usage, 3 ref missing or merge conflict, 4 packaging failed,
# 5 the tree never passed the gate.

set -e

REPO=$(CDPATH='' cd -- "$(dirname "$0")/.." && pwd)
cd "$REPO"
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
GITCOMMON=$(git rev-parse --path-format=absolute --git-common-dir)
PASSED_DIR=$GITCOMMON/merge-gate

# shellcheck source=tools/ci-snapshot.sh
. "$REPO/tools/ci-snapshot.sh"

usage() {
  sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//' >&2
  exit 2
}

# The merge the pull request would create, as a commit object no ref points to.
merge_candidate() {
  base=$1
  head=$2
  if ! tree=$(git merge-tree --write-tree "$base" "$head"); then
    printf '%s\n' "merge gate: $head conflicts with $base" >&2
    exit 3
  fi
  tree=$(printf '%s\n' "$tree" | sed -n '1p')
  GIT_AUTHOR_NAME=merge-gate GIT_AUTHOR_EMAIL=merge-gate@localhost \
    GIT_COMMITTER_NAME=merge-gate GIT_COMMITTER_EMAIL=merge-gate@localhost \
    git commit-tree "$tree" -p "$base" -p "$head" -m "merge candidate"
}

resolve_commit() {
  git rev-parse --verify --quiet "$1^{commit}" || {
    printf '%s\n' "merge gate: unknown ref $1" >&2
    exit 3
  }
}

cmd_check() {
  head_ref=${1:-}
  [ -n "$head_ref" ] || usage
  shift
  base_ref=
  while [ $# -gt 0 ]; do
    case "$1" in
      --base)
        [ $# -ge 2 ] || usage
        base_ref=$2
        shift
        ;;
      *) usage ;;
    esac
    shift
  done
  if [ -z "$base_ref" ]; then
    base_ref=dev
    [ "$head_ref" != dev ] || base_ref=main
  fi
  head=$(resolve_commit "$head_ref")
  base=$(resolve_commit "$base_ref")
  candidate=$(merge_candidate "$base" "$head")
  tree=$(git rev-parse "$candidate^{tree}")
  printf '%s\n' "==> merge candidate: $head_ref into $base_ref, tree $tree"
  make ci CI_ARGS="--rev $candidate" || exit 1
  mkdir -p "$PASSED_DIR"
  printf '%s\n' "passed base=$base head=$head" >"$PASSED_DIR/$tree"
  printf '%s\n' "==> merge gate passed for tree $tree"
}

cmd_verify() {
  tree=${1:-}
  [ -n "$tree" ] || usage
  if [ -f "$PASSED_DIR/$tree" ]; then
    exit 0
  fi
  printf '%s\n' "merge gate: tree $tree has no pass; open a pull request and run tools/merge-gate.sh check <branch> first." >&2
  exit 5
}

find_ares() {
  command -v ares-package >/dev/null 2>&1 && return 0
  cli=$HOME/.local/share/target-sdks/webos-cli/node_modules/.bin
  if [ -x "$cli/ares-package" ]; then
    PATH=$cli:$PATH
    export PATH
    return 0
  fi
  return 1
}

# Packaging runs in a snapshot of REV, then the artifacts are copied out.
cmd_package() {
  rev=$(resolve_commit "${1:-HEAD}")
  if ! find_ares; then
    printf '%s\n' "merge gate: ares-package not found (webos-cli)" >&2
    exit 4
  fi
  snap=$WORK/tree
  snapshot_export "$rev" "$snap"
  snapshot_seed "$snap"
  snapshot_seed_ffmpeg "$snap"
  out=$REPO/dist/release/$(git rev-parse --short "$rev")
  mkdir -p "$out"
  (cd "$snap" && make package) || exit 4
  cp "$snap"/*.ipk "$out/" || exit 4
  if command -v tizen >/dev/null 2>&1 || [ -x "${TIZEN:-$HOME/.local/share/target-sdks/tizen-studio/tools/ide/bin/tizen}" ]; then
    (cd "$snap" && make samsung-package) || exit 4
    cp "$snap"/dist/*.wgt "$out/" || exit 4
  fi
  printf '%s\n' "==> packaged $rev into $out"
}

sub=${1:-}
[ $# -gt 0 ] || usage
shift
case "$sub" in
  check) cmd_check "$@" ;;
  package) cmd_package "$@" ;;
  verify) cmd_verify "$@" ;;
  *) usage ;;
esac
