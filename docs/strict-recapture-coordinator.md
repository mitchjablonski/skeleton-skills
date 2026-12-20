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
host binds the stage to the generation as an open descriptor before that
generation starts, and the path is not resolved again. It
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
The stage check skips processes the user cannot inspect and cannot see a process
that opens the stage later. It adds to the stop proof and does not replace it.
No launcher or live worker calls this path.
