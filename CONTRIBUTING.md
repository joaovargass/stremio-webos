# Contributing

Local CI only. GitHub Actions is not used for checks.

## Branches

- `main` is stable. It receives `dev` through a pull request, only after the merge gate passes.
- `dev` is the integration branch. It receives each short-lived branch through a squash pull request, only after the merge gate passes.
- Short-lived `feat/*`, `fix/*`, `chore/*` and `docs/*` branches start from `dev`.
- Do not commit on `main`, and do not merge or push into `main` outside a pull request.

## Merge gate

```sh
tools/merge-gate.sh check feat/my-branch          # make ci on the merge candidate into dev
tools/merge-gate.sh check dev                     # make ci on the merge candidate into main
tools/merge-gate.sh package                       # after the merge: IPK (and Samsung widget when the Tizen CLI exists) in dist/release/<sha>/
```

`check` builds the merge the pull request would create without touching any branch, runs `make ci` on that committed tree and, on a pass, records the tree. Exit codes: 0 pass, 1 CI failed, 2 usage, 3 unknown ref or merge conflict, 4 packaging failed, 5 `verify` found no pass. `package` only builds files locally: nothing is published and no device is touched.

## Local CI

```sh
npm install
make hooks
make ci
```

`make ci` runs lint (eslint, stylelint, shellcheck, ruff, plutil, xmllint, JSON parse, actionlint), syntax (`node --check`, including `macapp/dist/retry.js`), the commit and history secret scans, target profile checks, `make build` (patches at fuzz 0, brand gate, compat gate) and the service tests (`service/test/test-*.js`, also `make test`).

Hooks and the merge gate check the committed content: the staged tree on commit, the pushed commit on push, the merge candidate in the gate. `make ci` alone checks the working tree and says so; `make ci CI_ARGS="--rev <commit>"` checks a commit. There is no size-cap checker in this repository yet.

`make hooks` marks `.githooks` executable and points `core.hooksPath` at `.githooks` when that setting is empty.

## Hooks

- Commit: fast CI on the staged tree (lint, syntax, secret scan of the staged changes). A commit on `main`, or on a detached HEAD inside `main`, is refused. `.githooks/commit-msg` removes agent attribution trailers in any letter case and refuses a subject (the first paragraph, joined) of more than 50 characters. `.githooks/prepare-commit-msg` still runs the staged gitleaks scan.
- Merge commit: into `main` only when the merge gate passed that exact tree; into any other branch, fast CI on the merged tree. A fast-forward merge creates no commit, so the push hook is the backstop.
- Push: CI on the pushed commit, with the secret scan limited to the commits the remote lacks. Full `make ci` when the target is `dev` or `main`; a push to `main` also needs the gate pass for its tree, and `main` is never deleted.
- Leftover scripts in `.git/hooks` of the same name still run after the versioned hook and receive the same arguments and, for `pre-push`, the same refs on stdin.
