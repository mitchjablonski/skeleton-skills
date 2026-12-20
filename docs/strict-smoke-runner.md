# Opt-in strict smoke runner (`sts-pue1`)

Status: **offline development check only. Strict status remains `unverified`.**

`test/strict-smoke-runner.mjs` provides a standalone, opt-in runner that checks
cross-module strict-tier contract parity and runs targeted mutation smoke checks
inside a disposable temporary copy of the repository. It is intentionally **not**
named `*.test.mjs`, so default `npm test` (`node test/run-offline.mjs`) never
runs mutations.

Fast contract and runner unit tests live in `test/strict-smoke-runner.test.mjs`
and run as part of default `npm test`.

## Usage

```sh
# Run all contract checks and applicable strict-tier mutants (in a temp copy)
node test/strict-smoke-runner.mjs

# Run only contract-drift checks
node test/strict-smoke-runner.mjs --contracts

# List configured groups and mutants
node test/strict-smoke-runner.mjs --list

# Run one group or mutant with machine-readable output
node test/strict-smoke-runner.mjs --mutants --group console --json
node test/strict-smoke-runner.mjs --mutants --mutant coexist-drop-future-ts --json
```

Linux-only launcher mutants are cleanly skipped on non-Linux hosts.

## Contract checks (run in default `npm test` via `strict-smoke-runner.test.mjs`)

1. `strict-bootstrap-codes-parity` — `lib/strict-bootstrap-plan.py` `PHASES`, `_CODES`, and `_STORE_PHASES` match `lib/strict-launcher.py` `_ADAPTERS`/`_DEADLINES` and render cleanly through `lib/strict-bootstrap-status.mjs`.
2. `strict-launcher-slots-unattached` — `preflight` and `directories` remain wired to default-refusing adapters; every other slot in `_ADAPTERS` remains `None`.
3. `strict-non-reaping-poll-guard` — neither `lib/strict-launcher-console.py` nor `lib/strict-launcher-readiness.py` calls `.poll(`.
4. `strict-isolation-allowlist-parity` — `bin/skel.mjs` and `package.json` do not reference `strict-launcher-` or `strict-pinned-exec`, and `lib/strict-status.mjs` retains `unverified`.
5. `strict-offline-runner-exclusion` — `test/run-offline.mjs` excludes `test/strict-smoke-runner.mjs` and includes `test/strict-smoke-runner.test.mjs`.
6. `strict-mutant-target-drift` — every configured mutant target file, test file, and exact pattern match count still matches the repository.

## Guarantees and non-claims

- **Disposable copy only:** mutations never touch the source checkout.
- **Baseline first:** every unique test file is run unmutated before any mutant targeting it; a failing baseline reports `baseline-failed` rather than a false kill.
- **Not a proof:** this runner is a small offline smoke set covering selected high-risk regressions. It does not replace live probes, exhaustive mutation testing, cross-review, or host qualification, and it grants no strict support.
