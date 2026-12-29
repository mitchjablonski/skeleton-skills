# Fill admission, stop and restart (#75)

`lib/strict-launcher-agent.py` provides three **disabled** adapters for an
already approved fill. Call `make_phases(host)` once per launcher run.
The default slots stay empty and strict remains unverified. These adapters
do not create a first enrollment, start a skeleton session or publish output.

## Admission

The adapters consume the history selection and enrollment, the authority's
startup binding, the console generation, the readiness report, the listener,
the browser scope and the directory manager's reserved workspace. The
approved pair must equal the current review and capture versions.

The launcher registers local admission closure before the agent phase
consumes the console's fresh launch challenge. The earlier readiness report
has sequence −1. Only the new response from this generation can supply
sequence 0 to `LaunchAdmission`. The gate checks reconciliation again.

The following synchronous operations belong to the trusted host.

| Operation | Required behavior |
| --- | --- |
| `materialize(context, captures, review, capture, path)` | Copy the validated stored pair into a fresh private stage and return the immutable manifest as tuples of path and mode. Never read bytes from the working project. |
| `current(context, generation)` | Return literal true only with current runtime, enrollment, window and listener evidence for this generation. Maintain writer exclusion and detect loss through spawn. |
| `start(generation, workspace)` | Start a contained worker and return its namespace handle with an owned `wrapper`. Keep all pins through exec. The caller registers the handle as a lasting child. |
| `terminate(namespace)`, `exited(namespace)` | Force physical cleanup without cooperation and independently account for the wrapper and all descendants. An unknown outcome must never count as proven exit. |

The host receives the phase deadline through `context.remaining()`. The
adapter checks the materialized tree against the capture digest, repeats
the measurement before spawn and watches peer processes without reaping
them. A single startup report cannot establish continuing liveness.

## Stop and restart

1. The launcher closes local admission before any stop callback. Keep the
   live approval intact. Durable `endSession` would revoke it.
2. `StopHandoff` calls `request_stop(namespace, started, deadline)` for a
   graceful or forced stop. `prove(namespace, deadline)` must independently
   prove member exits and an empty namespace. Only the registered
   `exited(namespace)` owner may reap the wrapper. It must record group exit
   and cache the return code before the handoff waits on the same handle.
   False means it still runs. None means its end isn't settled, for example
   while the rest of the group is ending. Both are asked again until the stop
   deadline, and then the stop is unproven. So if other code reaped the
   wrapper, the refusal takes the whole stop budget.
   A result still unknown at the deadline stops the transition. Physical stop gets two thirds
   of the remaining phase budget, leaving at least a third for retirement if
   the stop meets its deadline. An unproved stop also leaves writer settlement
   unknown, because the launcher must force teardown without draining.
3. The adapter calls the original authority's `retire(seconds)` with the
   remaining stop budget. The worker must finish any outstanding command,
   close its update pipe, check and sync the live history under lock, send
   its final reply and exit cleanly. The adapter requires exactly four fields
   in the reply. The schema is `strict-launcher-authority-retirement/v1`,
   `settled` is true, `code` is null, and `binding` matches the ten fields
   reconstructed from the selection saved at admission. The original worker
   must also have exited with status zero. This live-only contract cannot
   confirm an ended session.
4. Only then does the host's `retire(context, generation)` settle the
   remaining writers and the durable lease. Only literal true acknowledges
   success. Both retirements share one mutation and one deadline. A killed
   writer, failed close or lost answer leaves the outcome unknown and the
   evidence retained.
5. A lost control peer ends the session even after a clean stop. The launcher
   checks every owned exit and releases the first generation's
   resources. Only then can restart consume the in-process stop receipt and
   publish a one-use opaque token. The next startup runs all phases again.
   It needs the same project identity, capture directory and selected
   enrollment values, with fresh enrollment, generation and peer handles.

The launcher caller sets the restart count. Each transition needs its own proof.
This path does not use a finalization receipt or call `StopHandoff.reopen`,
which would stop and stage peers a second time. An in-memory token cannot
authorize recovery after host death.

## Evidence and limits

`test/strict-launcher-agent.test.mjs` runs the actual supervisor, challenge
pipes, admission gate, workspace measurement and stop handoff with disposable
child processes. The authority stand-in exits on pipe EOF. The test supplies
the approved file, peer behavior, namespace evidence and retirement reply.
The real copier, runtime and window observer, namespace owner, durable lease
and authority drain must be
integrated and qualified before enabling these slots. No operator session,
external service or supported runtime is established by this test.
