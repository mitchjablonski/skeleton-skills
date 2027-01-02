# Fill admission, stop and restart (#75)

`lib/strict-launcher-agent.py` provides three **disabled** adapters for an
already approved fill. Call `make_phases(host)` once per launcher run.
The default slots stay empty and strict remains unverified. These adapters
do not create a first enrollment, start a skeleton session or publish output.

## Admission

### Checking the waiting namespace

Before releasing a client, `lib/strict-launcher-init.py` can inspect the
waiting init with `waiting_init(pid, pidfd)`. The host must keep the gate
closed and own the same open pidfd throughout. Refuse on `None`. The
chained mock run uses this check. No launcher slot is connected to it.

The check requires a live handle for the reported PID before and after
sampling, one nested PID namespace with that process as PID 1, one more
seccomp filter than the host, an empty environment or just `PWD=/work`,
and exactly descriptors 0, 1 and 2 on the null device. The returned
evidence contains the number of additional filters, the environment
verdict and the three descriptor labels. No environment values or names
of unexpected open files are reported.

The same module offers `worker_identity(init, pid, pidfd)` for the next
barrier. The launcher must identify the trusted waiting stub, keep its
client gate closed and retain both pidfds. The observer checks for a live
direct child of the pinned PID 1 in the same PID namespace. It returns
the host PID, start tick and nested PID. Refuse on `None` or a changed
identity. This check alone cannot establish which program is waiting or
authorize a release. The gated adapter calls it during pinning and again before release. No production slot is enabled.

This is one observation of a waiting process. The count cannot identify
the installed filter. The host still has to pin the program it supplies,
verify ancestry, mounts and isolation, keep the client gated and account
for the entire namespace through exit.

`lib/strict-launcher-mounts.py` separately checks the kernel mount list
against the [chained run layout](strict-chained-run.md). The host provides
the eight trusted bind sources. Destinations and access modes are fixed.
The function `waiting_mounts(pid, pidfd, binds)` returns the checked table
or `None`. It checks the live pidfd on each side of the comparison. The
caller must keep the gate closed, retain ownership of each source and
prevent changes throughout admission. A snapshot cannot do that for it.

The kernel mount list covers the mounts visible under the waiting process's
root. It cannot establish which other files a process can reach through open
descriptors. On a host with shared `/dev`, Bubblewrap's six device binds
(`null`, `zero`, `full`, `random`, `urandom` and `tty`) can receive host mount
changes. The comparison expects slave propagation on those six binds in
that case. The host must maintain the checked layout through use.

### Copying the approved capture

`lib/strict-launcher-capture-copy.py` provides `make_materialize(node)`,
the host's `materialize`. No launcher slot uses it yet. It runs the fixed
worker `lib/strict-launcher-capture-copy.mjs` with an empty environment and
the phase's remaining time. The worker reads only the enrolled capture store.
The stored copy must match the approved capture version, and its shape must
match the review version.

The worker creates the stage itself, so an existing name refuses. Folders
are 0700. Files are new, keep their stored mode and are written without
following links. Set-id and sticky modes refuse. Every created folder and
file stays open until the end, and the worker then checks that the stage
holds exactly what it wrote. It measures the copy again before it replies
with the manifest, taken from the stored copy. Any refusal, including the
deadline, returns None and leaves what was written. Never reuse that stage.
`WorkspaceStage.bind_capture` measures the bytes again for admission.

Interruptions are held from the worker's start until it is reaped: for the
phase's remaining time, and up to 2 seconds more after a SIGKILL. A worker
that outlasts even that stays in the `helpers` list, which the agent phase owns
before the copy. So a refused stage may still have a writer, and if teardown can't
prove its exit either, cleanup is `unproven` and nothing is released. Like the
capture store, this does not defend against another process of the same user
racing on the paths.

### Capturing the stopped stage

`lib/strict-launcher-final-capture.py` provides `make_final_capture(node)`,
the host's part of `retain_capture` for a finalizing stop. No slot uses it.
It runs only with the stop owner's literal True from `exited(namespace)`,
and it gets the stage only as the directory descriptor pinned before the
agent started. The fixed worker `lib/strict-launcher-final-capture.mjs`
inherits that descriptor by number and never opens the stage's path.

The manifest is the approved capture's own path and mode list, read from
the store. An added, removed or renamed file, an excluded folder such as
`.git`, a link, a special file, a hard link, a changed file mode or a file
whose markers changed its kind refuses with a fixed `FINAL_...` code.
Nothing the agent wrote is reported. The worker then stores the capture
with the capture store's own `put` and reads it back.

It writes a marker line just before the store write. A timeout, kill or
odd reply after that marker is an unknown outcome, never a failure that
says nothing was saved. Without the marker, nothing reached the store.
A worker that hasn't ended 2 seconds after SIGKILL is unknown too, and so
is one whose pipe something else still holds open 2 seconds after that.
The first one stays in the caller's `helpers` list, which the launcher
owns: if teardown can't prove its exit either, cleanup is `unproven`.

A kill during the store write can leave that version with two links. The
store then refuses every read and write of it, so trying again fails the
same way until an operator removes the leftover temporary file.
The worker checks files, not folders: an empty folder that the agent added
isn't noticed. Publishing must not assume that the folders were checked.
Only a captured version may go back to `record_finalization`, which
expects the digest. Anything else leaves that callback unacknowledged.

### Handing off to the agent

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
| `materialize(context, captures, review, capture, path, helpers=...)` | Copy the validated stored pair into a fresh private stage and return the immutable manifest as tuples of path and mode. Never read bytes from the working project. Keep any worker in `helpers` from its start until its exit is proven. |
| `current(context, generation)` | Return literal true only with current runtime, enrollment, window and listener evidence for this generation. Maintain writer exclusion and detect loss through spawn. |
| `start(generation, workspace)` | Spawn a wrapper with the client blocked and immediately return `GatedNamespace(wrapper, gate)`. Keep all pins through exec. If spawn raises, the host must close the gate and account for any child it created. |
| `verify(context, namespace)` | After wrapper registration, pin the waiting init in `namespace.init`. Identify the trusted waiting stub and require `namespace.pin_worker(pid, pidfd)` to return true. Verify ancestry, isolation, filters, mounts and descriptors under the phase deadline. Return literal true only with all checks intact. |
| `stop_store(context)` | Return this launch's own `StopStore` from `lib/strict-launcher-stop-store.py`, opened with the host's pin of the enrolled stop store. |
| `terminate(namespace)`, `exited(namespace)` | Force physical cleanup without cooperation and independently account for the wrapper and all descendants. An unknown outcome must never count as proven exit. |

The launcher registers the wrapper before it waits for evidence. Until
the wrapper start tick and init are pinned, `wrapper_started` and `init`
can be `None`. The stop owner must handle partial startup and must refuse
to certify exit if it cannot account for the namespace.

The host keeps the worker pidfd open through stop, and its stop owner closes
it after exit accounting. The namespace borrows it and exposes the immutable `worker`
pin for the stop owner. An unsuccessful start can leave either pin absent.
A restart uses a new namespace and must establish both pins again.

The host receives the phase deadline through `context.remaining()`. After
verification the adapter rechecks the lease, current window and runtime,
workspace digest, wrapper and worker identities and peer liveness. It then
registers this launch's stop receipt generation, while the client is still
gated, and makes every one of those checks again right before the release.
From before the registration on, the outcome counts as uncertain. There is
one permitted `gate.release()` call. Right before it, the namespace checks the
worker against the same init once more. Even if this last check refuses, the
launcher retains evidence. An interruption
or any answer except literal true prevents restart and retains evidence.
Only a proven stop can settle a possible release. The launcher calls
`gate.close()` even after a failed check. Closing an unreleased gate must
deny execution. Close must return literal true for cleanup to be proven.

### Registering the receipt generation

`register()` claims the generation after the stored highest one in a single
step under the stop store's lock. If any generation is active it refuses and
writes nothing, even if that is the number it would have used: only the launch
that registered a generation may use it. `registerGeneration(n)` would accept
such a record, so the launcher never calls it. A launch refused before
registration leaves no gap. Each launch asks once and never repeats a lost reply.
It waits for as long as the phase has left, and sends nothing if that is over.
A helper that was killed but is not gone, for example in a disk sync, stays owned
by the launcher. If teardown can't prove its exit, cleanup is `unproven` and
nothing is released.

From then on, anything but a release reports `store-outcome-unknown`, and the
launcher stops the gated sandbox without releasing it. Generation n may then
stay active, and every later launch refuses. So does an unproven stop, or one
with missing evidence or a lost tombstone reply. An operator must first verify
that everything stopped and reconcile the history and the stop store, as
after any unknown outcome. Then the host may retire n as `recovery-retired` with
`openStrictStopReceiptRetirement`, whose reader must itself prove the exit.
No tool does this yet, and no part of the launcher does it alone.
Nothing creates the stop store or its pin at enrollment yet either.

## Stop and restart

1. The launcher closes local admission before any stop callback. Keep the
   live approval intact. Durable `endSession` would revoke it.
2. `StopHandoff` calls `request_stop(namespace, started, deadline)` for a
   graceful or forced stop. `prove_finalization(namespace, deadline, proof,
   member)` must independently prove member exits and an empty namespace, and
   return the handoff's `FinalizationProof` naming the init and the client. Only the registered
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
   confirm an ended session. The finalizing stop below has its own.
4. Then the stop store records the generation's `checkpoint-restart`
   tombstone, from the same proof and only in the pinned store. It is not a receipt,
   names no capture and publishes nothing. Without it nothing can restart.
   Only then does the host's `retire(context, generation)` settle the
   remaining writers. The history release closes the durable lease. Only literal true acknowledges
   success. All three steps share one mutation and one deadline. A killed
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

### The finalizing stop

`stop` finalizes only when both are true: the console reported the person's
confirmed `end` on this generation's own pipe, and the original authority, while
retiring, finds the same selection revoked under its locks. The launcher calls
`retire(seconds, ended=True)` for that. Its reply has the schema
`strict-launcher-ended-authority/v1`, and neither kind of retirement settles the
other's case. Nothing that only one side says is enough, and a report that isn't
the exact frame refuses. Then, under one mutation and deadline:

1. the authority's retirement proves the revocation and its own exit, for which it
   has at most a third of the time left in the phase (10 of the 30 seconds);
2. the agent is stopped whatever the answer, within two thirds of what is left then, and the init, the client and the wrapper proven gone;
3. `host.final_capture(context, exit_proven, stage_fd, captures, approved, helpers=...)`,
   from `make_final_capture(node)`, stores the stopped stage. The launcher owns its worker
   until the exit is proven, as it does the stop store's helpers;
4. the stop store keeps the exact receipt request, and the receipt is written for
   the generation registered before release.

The agent keeps running during step 1. Without a confirmed revocation in that time
it is killed at once and steps 3 and 4 don't run.

Nothing is retried. Any failure or missing client proof still forces the stop,
records nothing more and reports `store-outcome-unknown`. The generation then
stays active, or has a request with no confirmed receipt, until an operator
reconciles it. A client that ends on SIGTERM with a nonzero status is one such case.

Nothing restarts afterwards. The history release can close the lease only for a
live session, so for now it stays open after a finalizing stop, and the launcher
reports `store-outcome-unknown` even though the receipt is recorded. Publishing from
the receipt is a separate step that doesn't exist here. If it uses intermediate
captures computed from the approved and final ones, those are a derivation in a
fixed order, never a history anyone observed.

### The stop owner

`lib/strict-launcher-agent-stop.py` provides `AgentStopOwner`. No launcher
slot uses it yet. The host's `start` must call `own(namespace, generation,
workspace)` before it returns the handle, with interruptions held. The init
pin is `InitPin(pid, pidfd, started, pid_namespace, since)`, set by `verify`.
`verify` must build it from `owner.InitPin`: each load of the file has its
own class, and a pin of another class is refused. Codex may still change its shape.
The client's pin is `namespace.worker`, with the fields `pid`, `pidfd`,
`started` and `namespace_pid`. Only `namespace.pin_worker` sets it, before the
client can do any work. Once pinned, both pidfds belong to the stop owner.
Nobody else may close them. A pidfd that `pin_worker` refused stays the host's.

- `exited` is the only reaper. It answers False while the wrapper runs. It
  answers None while the init's pidfd hasn't reported exit or the pid
  namespace still has members. Without a pin, or after other code reaped the
  wrapper, it always answers None. Only once the namespace is empty does it
  reap the wrapper and latch True. Interruptions are held across reap and latch.
- `terminate` sends SIGKILL to the init through its pidfd and to the
  unreaped wrapper. It never reaps. Before the pin, only the wrapper can be
  reached and the stop stays unproven. Once exit is latched it does nothing,
  because after `retire` the pidfd number may belong to something else. If
  the init signal fails, it still signals the wrapper, then reports the error.
- `request_stop` sends SIGTERM through the client's pidfd, or through the
  init's without a client pin. It answers
  "graceful" only if exit is proven within the grace period, otherwise it
  forces the stop through the init and answers "forced". A PID 1 without a
  handler ignores SIGTERM, so without a client pin forced is the usual answer.
- `prove` waits for the init's exit and an empty namespace by the deadline.
  It never reaps.
- `prove_finalization(namespace, deadline, proof, member)` needs everything
  `prove` needs, the client's pin and its own exit, and the wrapper's start
  tick. It returns the handoff's `FinalizationProof` with the members `init`
  and `worker`, or None. Without a client pin it is always None, so the stop
  settles nothing. Like `prove`, it never reaps, so after it too the host must
  see `exited` return True before anything waits on the wrapper: any other
  reaper leaves `exited` at None for good. A client that ends on SIGTERM with a
  nonzero status is a graceful stop that the receipt format refuses, so that
  stop can't be finalized. A tombstone accepts it.
- `retire(context, generation)` needs the latched exit. It closes the pinned
  pidfds and releases the stage pins, once. It does not close the lease: only
  the history release does, after every exit is proven. After it,
  `request_stop` and `prove` refuse.
- `discard(namespace)` closes the same pidfds for a launch that failed before
  `retire`. `verify` must register it with `context.own_stream` before it pins,
  so that the launcher calls it after every exit is proven. Whichever of the two
  runs first closes them. The other closes nothing. If a close failed, every
  later `discard` answers False.
- `current` is literal true only when each trusted observer (runtime, review
  window, listener) answers literal true.

`test/strict-launcher-agent-stop.test.mjs` uses plain child processes and a
stand-in census. `test/live/strict-launcher-agent-stop-check.py --run` uses
real Bubblewrap, on CI or the build box only.

## Evidence and limits

`test/strict-launcher-agent.test.mjs` runs the actual supervisor, challenge
pipes, admission gate, workspace measurement and stop handoff with disposable
child processes. A child waits on a pipe before writing an execution marker
and running its command. The authority stand-in exits on pipe EOF. The test supplies
the approved file, peer behavior, namespace evidence and retirement reply.
The real copier, runtime and window observer, namespace owner, durable lease
and authority drain must be
integrated and qualified before enabling these slots. No operator session,
external service or supported runtime is established by this test.
