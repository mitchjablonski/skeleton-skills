# Trusted-host Recapture coordinator

`createRecaptureCoordinator({authorityStore,captureStore})` joins existing
synchronous store handles. It neither creates stores nor authenticates callers.
The host must supply independently captured data from its protected capture path.

`recapture(intent,capture)` accepts only V2 Recapture intents. It rebuilds the
capture, resolves the request's previous selected pair, publishes the new capture,
then submits independently constructed host facts to the authority. A successful
historical result is resolved against its own stored capture before return. It
may name a different pair from the new capture because exact retries precede
current facts. Rejected replies must have no request ID or the matching ID.

`retry(intent)` resolves the previous pair and submits null facts, without a
fresh capture or publication. A new request remains unavailable without reserving
its ID. Unavailable is never treated as a preflight permission to continue.

A failure after publication can leave an orphan blob. A failure after authority
commit can return unavailable despite a committed journal entry. Stop/reconcile
storage health and retry the same intent and ID; never infer that nothing changed.
Old blobs are retained. Missing/corrupt historical captures refuse, rather than
being rebuilt from current workspace contents. No repair, pruning or GC occurs.

The existing authority lock/revision checks arbitrate competing processes; this
adapter adds no global lock. Unchanged Recapture still journals its result and
consumes the shared cap. Store durability and namespace assumptions still apply.

This is publication ordering, not an atomic authority/blob transaction. It does
not establish complete enumeration, freeze/staging, authentication, protected
service routing, enrollment, anti-rollback or live evidence. Strict stays disabled.

## Recapture after a stop (#99 fixture)

`test/fixtures/strict-recapture-after-stop.mjs` calls the coordinator only after
the stop store has retired the exact generation. It then holds the stop lock until
the authority answers, so no new generation can register in between. The fixture
captures the stage itself, so a caller cannot pass in an earlier capture. The
host binds the stage to the generation as an open descriptor, its own or an
inherited one, before that generation starts, and the path is not resolved again. It
refuses, without publishing or changing the authority, when:

- the stop store will not retire the generation (`teardown-unproven`);
- a newer generation has registered, even one since retired (`generation`);
- another process holds the stage open (`writer-alive`);
- the request names another project, session or round (`context`);
- the stage handle is closed or bound to another generation (`stage`);
- the stage cannot be captured (`capture`).

After a lost acknowledgment the host calls the coordinator's `retry` with the same
intent. That reads no stage and publishes nothing, so it works after the stage
is gone. Calling the fixture again would read the stage a second time.

A request naming a superseded pair or revision is refused by the authority. The
new capture is already stored by then and stays as an orphan blob. After a changed
recapture the earlier pair can no longer be approved and the new pair needs its
own approval.

`test/strict-recapture-after-stop.test.mjs` uses real stores and real detached
writer processes, but no PID namespace. The member exits are read from `/proc`;
the namespace identity, wrapper exit and empty-namespace fields are stand-ins.
The stage check compares paths, and device and inode, because a process in another
mount namespace shows other paths. It still misses:

- a process the user cannot inspect, or one that opens the stage later;
- a writable mapping of a stage file whose descriptor has been closed;
- a thread with its own descriptor table, because only the process's main table is read.

The review reproduced the last two. The stop proof covers both inside the namespace,
because it requires every process there to have exited. So this check adds to the
stop proof and does not replace it. Only the opt-in fixture below uses this path with a real namespace.

## Recapture over a live stopped stage (#99)

`test/live/strict-live-recapture-probe.py` runs that fixture against a real stopped
namespace. Python owns the namespace and the stop proof, and a Node worker owns the
stores. The worker inherits the stage descriptor before the namespace starts, and
Python closes its copy. The pinned CLI then edits the stage under the same isolation
checks as the [chained run](strict-chained-run.md), leaving a detached writer. The
host kills the namespace, proves the stop and sends the proof to the worker as JSON.

The command, requirements and exit codes are those of the chained run, with this
script's name. Each case is a new session with its own namespace:

| Case | Expected and observed |
| --- | --- |
| `missing`: no proof after a real stop | `teardown-unproven`, then `recaptured` with the real proof |
| `other-generation`: the previous case's real proof, as is and relabelled as this generation | `teardown-unproven` twice, then `recaptured` |
| `uncertain`: the proof is tried while the namespace runs, and what it could not prove is sent | `teardown-unproven`, then `recaptured` after the stop |
| `approved-before`: the old capture was approved in an earlier round, then a reshape cleared that approval and opened this one | `recaptured`; neither capture can be finalized without a new approval |
| `lost-reply`: the authority commits but its reply is lost, and the stage is deleted | `unavailable`, then a new worker with no stage gets `recaptured` from `retry` |

Each refusal left every store file unchanged, and so did the retry. In every case:

- before the stop, the stage check found exactly the namespace's init and the writer;
- the new capture held the CLI's edit, and the reviewed capture was unchanged;
- finalizing the new or the old pair was refused, as was approving the old pair or a
  mix of the two. Approving the new pair was accepted, and then so was finalizing it.

While an approval still stands, the session is in the fill phase and a recapture is
refused. An offline test shows that the standing approval can't finalize the new
capture either. It takes a reshape, which clears the old approval, and a new
approval. The recapture itself clears nothing.

Observed on 2026-12-18 with Claude Code 2.1.353, Node 20.20.0, Bubblewrap 0.9.0,
Python 3.12.3 and kernel 6.6.87.2-microsoft-standard-WSL2. Three runs passed in about
5 seconds each, removed their scratch and left no process. Each reviewed capture was
`2b3a268c16be42b1a395b3759ad8a66305cea82ab3ad5d72b372c8487bbfc428` and each new one
`48de4b5bf1f08355f635263658a64c104b99edde449b202813c757b6b6cd55ff`. Ten
deliberate breaks each made the run fail.

Limits:

- The approvals and completion facts are mocks. The authority store here is not
  connected to a publication store, so "not published" is shown only as the
  authority refusing to finalize.
- The stop store checks a proof against the identity the host recorded at launch. It
  cannot tell if the host recorded the wrong one.
- Every stop was forced. The protected launcher, console and listener are not part of
  this run. Strict stays `unverified`.
