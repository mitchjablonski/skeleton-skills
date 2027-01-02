# Strict launcher-phase operator checklist (#75)

Status: **design and fixture-backed operator checklist, not a runtime or support verdict (`strictState: unverified`).** No production `#75` launcher ships in this release; nothing here establishes support, adoption, or containment. The [verification matrix](strict-verification-matrix.md) remains the sole release claim gate, default mode and `bin/skel.mjs` are unchanged, and human-watched B1/B2 runs in the [operator session checklist](strict-operator-session-checklist.md) remain deferred until the production `#75` launcher exists.

Bootstrap phase order, refusal rules, and host-only fallback copy come from `lib/strict-bootstrap-plan.py`, `lib/strict-bootstrap-status.mjs`, and `lib/strict-supervisor-report.mjs` (tested offline in `test/strict-bootstrap-fault.test.mjs` and `test/strict-supervisor-report.test.mjs`). Runtime receipt selection lives in `lib/strict-runtime-policy.py`, namespace stop receipts live in `lib/strict-supervisor-handoff.py`, lock/record storage rules live in `lib/strict-authority-file.mjs`, real-seat state paths live in `test/live/strict-real-seat-paths.mjs`, read-only state inspection lives in `test/live/strict-state-inspect.mjs`, and the disabled bootstrap contract lives in [strict-protected-bootstrap.md](strict-protected-bootstrap.md).

## 1. Launcher phases in order

This describes the `#75` bootstrap contract. The opt-in entry point `lib/strict-launcher.py` follows this order and attaches default-refusing `preflight` and `directories` slots while all other slots are empty, so it refuses at `preflight`; no production launcher runs it yet. Every step either completes in order or refuses the whole launch/restart without falling back to default mode.

| Phase | Host copy phrase | Store mutation | Operator check and fail-closed invariant |
| --- | --- | --- | --- |
| `preflight` | `checking launch requirements` | no | Fresh host observation matches launcher-owned `strict-runtime-receipt/v1` (`lib/strict-runtime-policy.py`); missing prerequisites or mismatch refuses without fallback; cleanup is only `not-started` or `unproven`. |
| `directories` | `preparing private working space` | no | Private durable history (`0700`, ext4, never mounted in agent), fresh per-launch scratch (collision refused), and bounded fresh tmpfs `/home/agent` (decided, not implemented in any production launcher; no host home); cleanup allows `not-started`, `stopped`, `retained`, or `unproven`. |
| `history` | `checking private history` | yes | Reopen or enroll durable history; leftover `.authority-lock` or unreadable store refuses (never recovered automatically). `store-outcome-unknown` allowed. |
| `authority` | `starting the decision service` | yes | Start durable authority over unnamed host socketpair, unreachable from the agent. `store-outcome-unknown` allowed. |
| `console` | `starting the private terminal` | no | Start console on the terminal tab showing the SKELETON STRICT CONTROL banner, unreachable from the agent. |
| `readiness` | `checking the decision channel` | no | Initial console readiness and `state()` reply over control-to-authority link required before listener or agent starts. |
| `listener` | `starting the review service` | no | Start loopback decision listener in host network namespace with per-tab tokens. |
| `browser` | `checking the review window` | no | Open decision page in fresh launcher-owned browser profile (debugging off); never fall back to pasting a URL into a normal browser. |
| `agent` | `starting the agent` | yes | Fresh console challenge after listener and window checks just before launch; start only after all prior phases pass, with isolated PID/mount/user/net/IPC/UTS namespaces, private devpts, `--new-session`, `--die-with-parent`, and filtered PTY; failed first launch invalidates admission. The one durable write registers the stop receipt generation while the client is still gated. `store-outcome-unknown` allowed. |
| `stop` | `stopping the session` | yes | Physical namespace teardown, independent member exit proof, and wrapper reap; any unconfirmed stop write (`stop_outcome_unknown()` in `lib/strict-supervisor-handoff.py` — stop receipt, admission closure, capture retention, or retirement) keeps outcome unknown because namespace stop proof alone does not settle store writes. `stop_refusal()` always reports `unproven` even for `store-outcome-unknown` (`stop` with `retained` is schema-valid, though that supervisor never emits it, so expect `unproven`). |
| `restart` | `preparing a new session` | yes | Requires single-use stop proof, retired old peers, settled stop writes (`stop_outcome_unknown()` blocks restart while any stop write is unconfirmed), fresh tmpfs `/home/agent`, and a fresh generation before reopen. `store-outcome-unknown` allowed. |

## 2. Refusal codes and host-only copy

When a launch or lifecycle step refuses, the host renders only the fixed lines from `lib/strict-bootstrap-status.mjs` and `lib/strict-supervisor-report.mjs`.

| Code | Bootstrap reason (`lib/strict-bootstrap-status.mjs`) | Supervisor headline (`lib/strict-supervisor-report.mjs`) | Allowed phases | Operator action |
| --- | --- | --- | --- | --- |
| `prerequisite-unavailable` | `A required resource is unavailable.` | `Strict launch refused: a required prerequisite is unavailable.` | all 11 phases | Resolve the reported cleanup state first, check host prerequisites outside the session before retrying, and never fall back to default mode. |
| `evidence-invalid` | `The launcher could not verify the required evidence.` | `Strict launch refused: launch evidence could not be verified.` | all 11 phases | Resolve the reported cleanup state first, inspect receipt pins, readiness, or enrollment state on the host, and treat the refused launch as unverified. |
| `step-failed` | `The step failed.` | `Strict launch stopped: a launcher step failed.` | all 11 phases | Inspect cleanup state below and host logs before starting a fresh launch. |
| `deadline-exceeded` | `The step timed out.` | `Strict launch stopped: a launcher step exceeded its deadline.` | all 11 phases | Treat timed-out teardown or child waits as possibly still running until verified stopped. |
| `store-outcome-unknown` | `A write may have completed.` | `Strict launch stopped: storage outcome could not be confirmed.` | `history`, `authority`, `readiness`, `listener`, `browser`, `agent`, `stop`, `restart` | Verify shutdown first, then follow the host recovery guidance below before any reopen or restart. |

## 3. Cleanup states, fallback, and read-only inspection

Every bootstrap refusal carries the fixed status disclaimer:

> `Strict status remains unverified: this report is the launcher's account of its own steps, not proof that the boundary held.`

| Condition | Allowed phases | Host-only copy (`lib/strict-bootstrap-status.mjs` / `lib/strict-bootstrap-plan.py`) | Operator handling |
| --- | --- | --- | --- |
| `not-started` | `preflight`, `directories` | `The launcher had not acquired any session resources.` | Allowed only on `preflight` and `directories`; no session scratch or children remain to inspect. |
| `stopped` | `directories`–`agent`, `restart` | `The launcher verified shutdown and removed its temporary files.` | Allowed on and after `directories` through `restart` (never `preflight` or `stop`); durable history stays untouched on the host. |
| `retained` | `directories`–`agent`, `stop` (`store-outcome-unknown` only), `restart` | `The launcher verified shutdown and kept its temporary files for inspection.` | Never valid on `preflight`; valid on `stop` only with `store-outcome-unknown`. `node test/live/strict-state-inspect.mjs <exact-path>` covers only exact `/tmp/skel-wslg-state-XXXXXXXX` or `/var/tmp/skel-wslg-state-XXXXXXXX` real-seat fixture directories (`test/live/strict-real-seat-paths.mjs`); it cannot inspect generic `#75` scratch or a `history-v1`/`stop-v1` store (`path-shape`, exit 2). Preserve other retained paths privately and escalate to host recovery; never rename or move a directory to satisfy that check. After a storage I/O error, a later readable record or successful sync does not prove an earlier write landed; check host storage health first. |
| `unproven` | all 11 phases | `A process may still be running. Treat files it could reach as untrusted. Use the launcher's stop and verify shutdown before proceeding.` | Default boundary-in-doubt state; stop session processes and verify exit before any inspection or retry. |
| `stop` + `unproven` | `stop` | `A process may still be running. Treat files it could reach as untrusted. Use host controls outside the session to stop its processes and verify shutdown before proceeding.` | Mandatory whenever a `stop` refusal leaves cleanup unproven; launcher-local stop cannot certify namespace exit. |
| `unreadable` | any phase (unverified) | `Launcher status could not be read.` | Paired with the `unproven` sentence and unverified disclaimer; `strictState: unverified` stays unverified, treat processes as possibly still running. |
| Host fallback (`render_host_fallback`) | any phase | `Launcher status unavailable during <phase>. Strict status remains unverified.` / `A process may still be running. Treat files it could reach as untrusted.` / `Use host controls outside the session to stop its processes and verify shutdown before proceeding.` | Omit ` during <phase>` if phase is unknown. For store phases (`history`, `authority`, `readiness`, `listener`, `browser`, `agent`, `stop`, `restart`) or unknown phase, append: `A write may have completed. Only after shutdown is verified, reconcile private history on the host. Do not edit records or remove locks by hand.` |

When `code` is `store-outcome-unknown`, `renderBootstrapRefusal` also prints:

> `Only after shutdown is verified, use the host recovery procedure to reconcile private history. Do not edit records or remove locks by hand.`

When read-only state inspection (`test/live/strict-state-inspect.mjs`) reports `lock: "abandoned"`, `lib/strict-supervisor-report.mjs` adds:

> `An abandoned authority lock means its holder process was not observed live; it does not prove other session processes stopped.`

## 4. Hard operator rules

- **No fallback (X18):** never switch a project to default mode because a strict launch or lifecycle step refused.
- **No manual lock or record edits:** `Do not edit records or remove locks by hand.` Never delete or edit `.authority-lock`, `holder.json`, `.authority-*.tmp`, or durable history files by hand, even after verified shutdown or an abandoned lock; use the host recovery procedure.
- **Never re-enter a decision code:** after any refusal or unknown outcome, do not retype an earlier `approve CODE`.
- **Never bypass the protected channel:** never paste a decision listener URL into a normal browser and never run host recovery inside an agent session.
- **Keep claims honest:** never cite fixture output, a runtime receipt, or this checklist as release or runtime containment evidence (`strictState: unverified`).

Supervisor reports may use `store-outcome-unknown` during readiness, listener, browser, or agent after interactive input may have opened. Cleanup must be retained or unproven, never stopped. Readiness, listener, and browser acquire no direct store mutation rights; adapter replies remain restricted to history, authority, agent, stop, and restart. Verify shutdown and preserve private files, then reconcile host storage before reopening.
