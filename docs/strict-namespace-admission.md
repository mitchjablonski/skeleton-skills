# Stored capture admission with namespace teardown

Run from the repository root on Linux or WSL2. Supply independently selected
pins for the Node executable and system Bubblewrap.

```sh
/usr/bin/python3 -I test/live/strict-namespace-admission-probe.py \
  --node /home/mitch/.nvm/versions/node/v20.20.0/bin/node \
  --node-sha256 d01614ef369e36eee9ab8d86fbfa93ddf44931010add45e5262a63e3ddda784e \
  --bwrap-sha256 e318903862396f96de3df57264e0158682b952fd3fb53ac23d876413e7b30f71
```

The fixture reuses the [stored capture admission gate](strict-capture-admission.md)
and the [lifecycle probe](strict-lifecycle-fault.md). It admits only the
selected enrollment and exact capture from the store. The fixed worker reads
the staged files inside a private PID namespace from a read-only mount and
reports their digests. The launcher compares those digests with the approved
fixture bytes, with different bytes in the live workspace.

The launcher stops the exact namespace via its verified init pidfd. It
requires exit readiness for the init, worker, fixed group child, separate-session
descendant and outer wrapper, an empty live namespace census, and a reaped
wrapper within one deadline. Only then can the launcher mint a stop receipt.
The receipt belongs to the previous owned namespace and predates the report
request to the still-running console. A successful restart uses a new namespace
and a fresh stage from the stored capture. Both stages are checked from inside
their namespaces, and the prior stage is changed before the second start.

The fixture uses the packaged `lib/strict-supervisor-handoff.py` gate.
It registers the supervisor's exact namespace and wrapper handles, then
issues a receipt only after the independent proof and wrapper reaping have
both finished within the shared deadline. Restart consumes that receipt
once. A failed proof remains ineligible for restart even if a later cleanup
succeeds. A caller's confirmation deadline can shorten the configured bound.
The gate is scoped to one supervisor and leaves signal delivery,
process discovery, scratch retention and cleanup to that supervisor.

The fixture refuses a partial group stop, a genuine receipt from another
namespace, and a matching state report requested before the stop. Each
refusal leaves the next stage absent and durable bytes unchanged. On cleanup
the launcher verifies the namespace stop before removing scratch. Failure
retains scratch.

Pass `--runtime-receipt /path/to/selected-receipt.json` to exercise selected
runtime admission. Supply a canonical receipt from trusted configuration
before running the fixture. The [pinned receipt recorder](strict-runtime-receipt.md#record-the-protected-fixture-candidate-216)
can collect a candidate for comparison. This mode expects `node-channel-control`, with
Node as the client and `test/live/strict-launcher-binding-worker.mjs` as its
entrypoint. The launcher collects a fresh pinned receipt before staging any
fixture workers and again immediately before each namespace start. A
refusal starts no namespace for that attempt. Unproven observation cleanup
retains scratch. The invocation above exercises namespace teardown with the
explicit binary pins alone.

Add `--protected-launcher` to exercise all enrollment, readiness and restart
checks together. Supply both the selected receipt and an independently
chosen `--terminal-worker-sha256` for `test/live/strict-terminal-host-worker.mjs`.
The launcher checks the terminal entrypoint as well as the live receipt
before starting fixture workers and before each namespace start. The packaged
`lib/strict-protected-generation.py` adapter creates the authority/console
socket pair and separate initial, launch and restart report pipes. Only the
owned console inherits the report writers. The authority must open the selected
durable enrollment, and the launcher checks the generation and owned peers
before materializing the stored capture. The protected fixture checks a
wrong-context store with equal public state, an old report from a replaced
generation, and loss of each peer after a valid report. Each check verifies
that no materialization worker or namespace starts and durable bytes stay
unchanged. A separate case loses the console during namespace startup and
requires full teardown and wrapper reaping before admission returns.

### Prior writes at launch and restart

The host must supply a synchronous `reconcile_history(enrollment)` check.
It runs before opening the authority or console, including when a new
supervisor has lost the old one's memory. It runs again after the report
matches, before materializing a capture on first admission or restart.
Only literal `True` confirms that earlier writes are settled for this
enrollment. A refusal or interruption during admission invalidates that
gate. A consumed stop proof stays consumed even if staging refuses.

The check must consult independent, current host evidence and exclude
concurrent writers while the result is used. A visible receipt alone
cannot resolve a storage error or an outstanding admission, capture or
retirement write. The disposable launcher models unresolved history
separately from the running supervisor. Production still needs a bounded
adapter with durable pins and rollback checks. Neither the callback nor
the fixture grants approval or establishes shutdown.

### Fresh generation on reopen

The protected suite also runs `fresh-generation-reopen`. This exercises
the host `StopHandoff.reopen` path independently of the same-console
restart cases. The supervisor binds the owned fill to its generation,
admission gate and live peers when choosing restart. Finalization enrollment
and this restart binding are mutually exclusive. A fault stop never grants
a replacement.

The supervisor closes admission before requesting a planned stop, verifies
the namespace and reaps the wrapper. It closes the old report pipes and
requires host retirement of the listener scope, terminal and writers.
It checks the authority, console and listener process handles separately.
Reply EOF alone cannot establish exit. An uncertain write requires outside
reconciliation even when every process exited. The supervisor consumes its
own one-use stop receipt before calling the replacement adapter. Failure at
any point ends the attempt, including failure inside that adapter.

The adapter must recheck prerequisites, open existing history with
`operation='reopen'`, and return a fresh generation with new authority
and console handles. Decision mode starts at H3. An earlier plain typed
approval, report or stage cannot be reused. The trusted caller owns
cleanup of partial startup, including any processes launched before an
exception.

The fixture reopens its fixed stored selection, replaces the PTY and
listener, launches into a different namespace and checks the approved
bytes despite changes to the old stage. It has no in-flight decisions or
independent writers. Production F5 storage, writer reconciliation, a
fresh desktop window and the witnessed run remain outstanding.

### Protected finalization

Add `--protected-finalization` to the pinned `--protected-launcher` invocation
to run the local graceful and forced finalization cases. These cases use the
protected console and listener without opening an operator browser window.
Before starting the owned namespace, the launcher registers its exact
generation in the private stop store beside the protected history. The stage
directory descriptor stays with the host. Finalization closes the live local
admission gate and durably revokes authority admissions. The supervisor proves
teardown and reaps the wrapper before the host captures the stopped stage.
Only the host capture worker receives the stage descriptor.

Before opening the receipt writer, the supervisor calls the trusted host's
`retain_request(enrollment, request)` with the owned enrollment and the
same immutable bytes the writer will receive. Only literal `True` acknowledges
durable custody. Start tracking uncertainty before that call. Keep it until
the writer confirms the receipt, even if starting the writer fails. A lost
custody acknowledgment stops the send. A request with no receipt still
needs reconciliation. Neither case allows another attempt.

The supervisor separately tracks an outstanding receipt write from immediately before
the first send until the writer exits successfully and its exact reply
matches the generation and final capture. A missing or invalid reply leaves
the write in doubt even after the namespace stops. The same supervisor
then refuses restart and consumes any valid stop proof presented for it.
A later receipt for another namespace cannot clear the doubt. The supervisor
also tracks uncertain admission closure, capture retention and retirement.
These checks are local to the running process.

For a replacement supervisor with **only a lost stop receipt reply**,
`bind_stop_reconciliation` builds the `reconcile_history` callback for
staging and admission. Bind it to the new enrollment object, the complete
host mount plan, the current verified Node path and a `LostStopReply`
containing the prior enrollment, stop store instance ID and original
request digest. The prior directory must match that plan and round.
The checker sends the plan and pins over a private socket to a one-shot
Node child, with the stop writer's existing size and time limits. It
requires exactly `history-checked`, EOF and successful exit. It never
sends another stop request or changes the old supervisor's ledger.

Hold writer exclusion throughout use. The host's bounded
`current(candidate, lost)` must independently confirm those pins still
belong to this enrollment, verified shutdown, healthy storage, no rollback
and no other unsettled operations. It must return literal `True` before
and after each comparison. Any refusal or interruption disables this
callback. Calling the checker from inside an evidence check also refuses
both calls and disables the callback. Preserve that uncertainty outside
the process too. Never rebuild
it to clear a failed check, assume an empty ledger after a crash, or use
it for a storage error. A matching revoked round does not itself admit a
fill. Here the mount plan and stop pins refer to the **prior revoked
session**. The new enrollment needs its own live history selection and
mount check. The host must independently bind the two sessions. The
independent durable provider and production wiring remain open.

On the host, [check an uncertain stop receipt](strict-filesystem-boundary.md#checking-an-uncertain-stop-receipt)
against the enrolled sibling store, revoked authority and retained final
capture. The instance ID and latest receipt must match in one verified
snapshot. Even an exact match cannot prove durability after an earlier
storage error, settle a separate operation, prove
current shutdown or authorize another launch. The disposable namespace
fixture saves and syncs a copy in disposable host scratch beside the stop
directory. It has no independent enrollment pins. The real launcher must
still connect the [F5 custody adapter](strict-filesystem-boundary.md#retaining-the-original-stop-request-before-sending),
protect those pins and reconcile unknown writes across a crash.

The host reopens the acknowledged stop receipt and installs the captured
output as an immutable version. After the finalizer records authority, the
worker begins publication, reopens the journal and recovers the exact pending
intent. A second reopen resolves the same completed selection. The worker
compares the selected fixture file with the retained
capture. A borrowed fill or duplicate finalization refuses. The receipt grants
no restart.

The six-second report deadline covers one publication. The offline
[`check-finalization-retries` test](../test/strict-host-finalization.test.mjs)
uses the same worker on separate, fresh stores. It also checks refusal before
final-output authority exists, reads the final capture through a fresh authority
handle and repeats both the authority record and completed publication request.
The live worker never retries a timed-out operation.

The runs report `protectedFinalizationChecked: true` and
`strictState: unverified`. Human-observed WSLg runtime qualification remains
open.

The console uses its own foreground PTY in the protected mode. The launcher
checks its session, terminal identity and inherited command socket before
admission. The terminal parser serves a fixture `status` command while the
separate readiness pipes carry the state observations. The first report
can establish console readiness only. After checking the listener and any
required window, the supervisor sends a fresh 32-byte random challenge to
that console on a one-use pipe. The console waits for the complete request
and EOF, calls `state()`, and returns the challenge in lowercase hex with
that state. The host checks the reply, generation, expected state and live
peers before materialization. A mismatched challenge or early terminal
hangup refuses even when the initial state matched. This depends on the
trusted, pinned console actually querying the authority.

In this fixture the same terminal, authority and listener persist through
a healthy restart. After proving the stop and reaping the wrapper, the
supervisor requires a new challenge and observation on the independent
restart pipes. The production reopen and new generation remain separate
work. Regenerate both worker pins and the fixture receipt when changing
these workers. Lost or
malformed refresh and a terminal hangup on either side of refresh refuse
the replacement without staging bytes or changing durable history.

Planned restart cases exercise a cooperative shutdown and bounded forced
escalation of the fixed staged worker. The graceful request, escalation,
independent namespace proof and wrapper reap share one deadline. A proof
attempt after that deadline cannot authorize another namespace. Faults and
peer loss continue to use the immediate owned stop.

While an admitted namespace is running, the protected fixture watches the
exact console and authority pidfds for that fill. Its live control leaves
both peers and the namespace running and then completes a healthy restart.
An exit already recorded on an owned child triggers the stop without
reopening its numeric PID.
Closing the owned terminal or stopping the owned authority triggers an
immediate namespace stop. The launcher invalidates admission, proves no
namespace members remain and reaps the wrapper within the fault deadline.
The fault stop issues no restart receipt. The run refuses further staging
and restart, and the surviving peer, listener and durable history remain
intact. This measures peer exit and physical stop. Authority request stalls
and revocation are separate cases.

The protected fixture starts the read-only decision listener as a separate
owned process after console readiness. The worker checks its selected view
against the immutable capture store and consumes the one-use observation
for its private startup read before reporting its port on an inherited
pipe. The launcher confirms the loopback response and requires the
listener at initial admission and planned restart. Readiness binds the
exact enrolled generation and capture pair,
and replacing that generation disposes its listener. The launcher checks
again before each namespace start. A mismatched stored view, malformed
report, stale listener or listener already dead at admission refuses before
materialization. A successful HTTP read under a superseding navigation also
refuses because it cannot satisfy the selected observation. Loss during
startup prevents namespace admission and requires full teardown if a
namespace already exists. The startup tab is revoked before the report.
The fixture exports no navigation link or decision capability.
Closing an already admitted listener does not authorize another start.

The headless protected restart case also checks X16 against that same
selected-capture listener. A separate Bubblewrap worker with a private network
namespace gets `ECONNREFUSED` on the fixture's loopback port and sees no descriptors
beyond standard I/O. The controls independently share the network namespace
or pass a fixture descriptor. They verify that the listener is reachable
with the network gate removed and that the descriptor scan detects the
deliberate pass. Host readiness is checked before and after these probes.
This worker is a stand-in for the admitted agent namespace. The fixture uses
no browser script, live-review forward or real desktop socket.

The listener runs under a dedicated Linux child subreaper. The launcher
requests stop by closing the private lifeline pipe. The scope also watches
for the exact listener's exit and reaps its owned descendants before
reporting its own exit. The crash case starts a detached child that ignores
SIGTERM, kills the listener, and verifies the scope reaped the child before
admission can proceed. The launcher leaves scratch for inspection if the
scope cannot prove teardown. The scope itself must remain alive to do this
work.

## Protected browser window

Add `--chrome-sha256 <hex>` to the protected-launcher invocation to run
the window and restart cases. The digest is for the selected Chrome ELF.
The fixture requires Xvfb and the system X11 helper tools. Its browser
profile, X cookie and display ownership marker use a fresh private
directory on the verified `/dev/shm` tmpfs.

The listener checks the stored selection and revokes the startup tab
before minting a separate navigation for the pinned, sandboxed browser.
It reports the port only after the authenticated private display maps the
window and the listener observes a completed read for that exact selected
capture and navigation. The launcher checks the same owned browser, X
window and enrolled capture over an inherited private socket at admission
and restart. A healthy same-generation restart preserves the window and
the selected-view proof. A replacement generation disposes the old scope
and must obtain its own proof.

The worker keeps one seat binding from before listener startup through the
readiness report and restart checks. If the seat is already unreadable, it
refuses before opening the listener or minting a navigation. The fixture
checks that this refusal creates no display slot and removes the owned
profile. It also checks loss before readiness and a changed seat before
restart. The result reports `seatBindingEvidence: "synthetic"`. Human
qualification uses the [real-seat checklist](strict-human-desktop.md).

The cases cover refusal for a stale generation, a stored view mismatch, a
wrong browser pin, and a mapped window without the selected navigation
observation. They verify that loss of the listener, browser or display
blocks restart before staging any replacement. The scope waits for
descendants to exit and be reaped before the launcher checks the display
slot and removes the profile. The slot check requires the lock, the
filesystem socket and the abstract socket `@/tmp/.X11-unix/X<n>` to be gone.
The abstract socket is read from `/proc/self/net/unix`; the scope starts
Xvfb in the probe's own network namespace. Nothing connects to any socket.
An unreadable table fails closed. On WSL, `/tmp/.X11-unix` is read-only, so
Xvfb listens only on the abstract socket. The success output records
`x11SocketDirectory`. Unproven cleanup retains the scratch
directory.

This check applies at admission and restart. Active-fill teardown remains
covered separately by the authority and console fault cases. Window
evidence combines the selected listener read with mapped X window and
process identity. Browser argument visibility is limited by the owned
fixture namespace, and qualification of the actual human desktop remains
open.

An unexpected readiness refusal in a window case reports the fixture
case, the initial or replacement phase, and a fixed reason. Startup
reasons distinguish the worker, display, browser checks, and selected-view
proof from an incomplete report. Once the port has been reported, the
launcher distinguishes the private window check from the HTTP listener
health check. These labels carry no navigation data. After an empty
report, diagnostics allow the existing scope cleanup interval to collect
the worker exit status. Admission deadlines and evidence are unchanged.

For a headless listener readiness timeout, the fixture reports the case,
initial or replacement phase, elapsed read time and budget in milliseconds,
bytes read and whether the reader saw EOF before timing out. It records the
owned listener scope's age and exit status before cleanup. A null status
means the scope had no observed exit at that point. It says nothing about
which child was slow. No report contents are included. The timeout still
fails the run and retains scratch.

For the initial console state read, the private fixture report distinguishes
`console-state-client-timeout` (the client timer fired),
`console-state-channel-closed` (the channel closed without a valid reply)
and `console-state-authority-unavailable` (a valid unavailable reply).
Locally refused reads keep the generic `console-state-unavailable` label
when the channel was already closed, a request was in flight or the
call limit was reached. Failed decisions carry no state-read label.
The timer can fire while a reply waits to be read. It does not identify
which process was slow. These labels never change a decision, the public
channel result, or the timeout. No raw error or terminal input is reported.

During a later terminal status check, the complete fixed state-unavailable
line refuses immediately with `terminal-state-unavailable`. The byte count
alone cannot identify that reply. A partial line still has the original
deadline. Neither outcome retries the command.

If the finalization worker misses its report deadline, the probe reports
`finalization-report-timeout` with the worker role, elapsed time since
setup, exit status at observation, read duration and budget, byte count
and whether EOF was observed. It keeps the scratch directory and fails.
Malformed reports and unproven cleanup remain errors. No receipt contents
are included in the timeout report.

During managed publication, a timeout can also include
`publicationStageEnteredMs`. Each value is milliseconds since the Node worker
started, measured when it entered that stage. The stages in order are
`completion`, `output`, `record`, `begin`, `recover`, `resolve`, `readback` and
`report`. The host samples a separate nonblocking pipe once on timeout.
Missing, partial or inconsistent samples leave this field absent. The last
entry cannot prove that a write completed. No stage extends the report
deadline or authorizes a retry.

The protected fixture also watches the owned control-console pidfd while
it reads the terminal. A console that exits with the fixture watchdog
status reports `terminal-watchdog-expired`; an owned console still running
at the read deadline reports `terminal-response-timeout`. An unexpected
terminal refusal records its phase, console age, and exit status without
terminal contents. A read deadline also reports the elapsed wait
(`terminalReadMs`), original budget (`terminalBudgetMs`) and number of
bytes received (`terminalBytesRead`). Zero bytes indicates silence during
this read. A late wake-up alone does not identify which process stalled.
Both outcomes fail the run and retain scratch for
inspection after owned cleanup.

This fixture uses explicitly pinned binaries and a fixed, owned workload.
It leaves strict disabled and unverified. Actual desktop qualification,
protected code issuance and production launcher ownership remain open.
