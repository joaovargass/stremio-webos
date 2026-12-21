#!/bin/sh
# Sourced by run-local-ci.sh and merge-gate.sh: exports a git tree to a scratch folder so the
# checks read the committed content instead of the checkout. The caller sets REPO (repository
# root) and WORK (scratch folder).

# snapshot_export TREE_ISH DEST: files of TREE_ISH in DEST. The temporary index stays in
# SNAP_INDEX so ls-files can answer pathspecs against exactly that tree.
snapshot_export() {
  SNAP_INDEX=$WORK/snapshot.index
  mkdir -p "$2"
  GIT_INDEX_FILE=$SNAP_INDEX git -C "$REPO" read-tree "$1"
  GIT_INDEX_FILE=$SNAP_INDEX git -C "$REPO" checkout-index -a --prefix="$2/"
}

# snapshot_same DEST FILE...: true when every FILE is byte-identical in REPO and DEST.
snapshot_same() {
  dest=$1
  shift
  for f in "$@"; do
    cmp -s "$REPO/$f" "$dest/$f" || return 1
  done
}

# snapshot_seed DEST: node_modules and the downloaded server.js, reused only when the files that
# produce them are identical in the snapshot (a different recipe downloads again).
snapshot_seed() {
  dest=$1
  if [ -d "$REPO/node_modules" ]; then
    ln -s "$REPO/node_modules" "$dest/node_modules"
  fi
  if [ -s "$REPO/service/server.js" ] && snapshot_same "$dest" Makefile tools/patch-webos-server.py; then
    cp "$REPO/service/server.js" "$dest/service/server.js"
    for stamp in "$REPO"/service/.server-*.stamp; do
      if [ -e "$stamp" ]; then
        cp "$stamp" "$dest/service/"
      fi
    done
  fi
}

# snapshot_seed_ffmpeg DEST: the bundled ffmpeg, reused only when its build script is identical
# (the stamp tells make the binaries are current).
snapshot_seed_ffmpeg() {
  dest=$1
  if [ -x "$REPO/service/bin/ffmpeg" ] && [ -x "$REPO/service/bin/ffprobe" ] \
    && snapshot_same "$dest" tools/build-ffmpeg.sh; then
    mkdir -p "$dest/service"
    cp -R "$REPO/service/bin" "$dest/service/bin"
    touch "$dest/service/bin/.ffmpeg-built"
  fi
}
