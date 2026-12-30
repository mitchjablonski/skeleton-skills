# Opt-in strict smoke runner (`sts-pue1`)

Status: **offline development check only. Strict status remains `unverified`.**

`test/strict-smoke-runner.mjs` provides a standalone, opt-in runner that checks
cross-module strict-tier contract parity and runs targeted mutation smoke checks
inside a disposable temporary copy of the repository. It is intentionally **not**
named `*.test.mjs`, so default `npm test` (`node test/run-offline.mjs`) never
runs mutations.

Fast runner unit tests and default-safe contract checks live in
`test/strict-smoke-runner.test.mjs` and run as part of default `npm test`.

## Usage

```sh
# Run all contract checks (default + opt-in) and applicable strict-tier mutants
node test/strict-smoke-runner.mjs

# Run all contract-drift checks (opt-in)
node test/strict-smoke-runner.mjs --contracts

# Run only default-safe contract checks (no source-text checks)
node test/strict-smoke-runner.mjs --default-contracts

# List configured groups and mutants
node test/strict-smoke-runner.mjs --list

# Run one group or mutant with machine-readable output
node test/strict-smoke-runner.mjs --mutants --group console --json
node test/strict-smoke-runner.mjs --mutants --mutant coexist-drop-future-ts --json
```

Linux-only launcher mutants are cleanly skipped on non-Linux hosts.

## Contract checks

Default `npm test` runs only the two default-safe checks (never tied to exact source lines):

1. `strict-isolation-allowlist-parity` — `bin/skel.mjs` and `package.json` do not reference `strict-launcher-` or `strict-pinned-exec`.
2. `strict-offline-runner-exclusion` — `test/run-offline.mjs` excludes `test/strict-smoke-runner.mjs` and includes `test/strict-smoke-runner.test.mjs`.

Opt-in runs (`--contracts` or full runner) additionally execute:

3. `strict-bootstrap-codes-parity` — imports `PHASES`, `_CODES`, `_STORE_OUTCOME_PHASES`, and `_STORE_PHASES` from `lib/strict-bootstrap-plan.py` and `_ADAPTERS`/`_DEADLINES` from `lib/strict-launcher.py` (with a regex fallback if Python is unavailable) and verifies the full `(phase, code, cleanup)` refusal matrix against `lib/strict-bootstrap-status.mjs`.
4. `strict-non-reaping-poll-guard` — neither `lib/strict-launcher-console.py` nor `lib/strict-launcher-readiness.py` calls `.poll(`.
5. `strict-mutant-target-drift` — every configured mutant target file, test file, and exact pattern match count still matches the repository (failures prompt to update `STRICT_MUTANTS`).

## Guarantees and non-claims

- **Disposable copy only:** mutations never touch the source checkout, and symlinked targets are refused without reading or writing through them.
- **Clean environment:** `DISPLAY`, `WAYLAND_DISPLAY`, `XAUTHORITY`, and `NODE_TEST_CONTEXT` are removed from child test environments.
- **Clean interruption:** copy errors and `SIGINT`/`SIGTERM` stop only the process groups started by the runner (polling whole-group exit and escalating `SIGTERM` to `SIGKILL` after the 500 ms grace period even if the group leader closes first) and remove only its own `strict-smoke-*` temp directory.
- **Baseline first:** every unique test file is run unmutated before any mutant targeting it; a failing baseline reports `baseline-failed` and an all-skipped baseline reports `baseline-skipped` (never `survived` or `killed`).
- **Assertion-only kills:** mutant runs parse `--test-reporter=tap` output and count a kill only on a complete, coherent TAP summary with zero non-assertion failures and at least one real assertion failure (`ERR_ASSERTION` / `AssertionError` without syntax or import errors), recording the failing test name(s). Mixed failures, incomplete/incoherent summaries, syntax errors, missing imports, `process.exit(3)`, signals, and timeouts report `error`.
- **Not a proof:** this runner is a small offline smoke set covering selected high-risk regressions. It does not replace live probes, exhaustive mutation testing, cross-review, or host qualification, and it grants no strict support.
