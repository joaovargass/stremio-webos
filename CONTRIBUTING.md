# Contributing

Local CI only. GitHub Actions is not used for checks.

## Branches

- `main` is stable. It receives work from `dev` only after `make ci` passes.
- `dev` is the integration branch.
- Short-lived `feat/*`, `fix/*`, `chore/*` and `docs/*` branches start from `dev`.
- Do not commit on `main`.

## Local CI

```sh
npm install
make hooks
make ci
```

`make ci` runs lint (eslint, stylelint, shellcheck, ruff when installed, plutil, xmllint, JSON parse, actionlint), syntax (`node --check`, including `macapp/dist/retry.js`), the staged and history secret scans, target profile checks, and `make build` (patches at fuzz 0, brand gate, compat gate). There is no size-cap checker in this repository yet.

`make hooks` marks `.githooks` executable and points `core.hooksPath` at `.githooks` when that setting is empty.

## Hooks

- Commit: fast CI (lint, syntax, staged secret scan). The existing `.githooks/commit-msg` still enforces a subject of at most 50 characters. `.githooks/prepare-commit-msg` still runs the staged gitleaks scan.
- Push to `dev` or `main`: full `make ci`.
- Leftover scripts in `.git/hooks` of the same name still run after the versioned hook.
