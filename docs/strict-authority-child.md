# Authority-child adapter fixture (#186)

## Prepare a new host enrollment (#75)

After explicit first-enrollment approval and capture storage, the trusted host
can call `preparePinnedHumanAuthorityStore(directory, enrollment, dependencies)`.
It validates the initial capture and prepares the original record in memory
without creating an authority directory. Keep the returned object private.

1. Store its `authorityInstanceId` independently with the selected project and
   session in a durable **enrolling** record. Require exclusive ownership and
   a successful sync before continuing.
2. Call `install()` once. It rechecks capture availability, creates the store
   and returns a pinned four-method command handle after lock release.
3. Only a successful install and host verification can advance the enrollment.
   A throw, lost reply or interrupted setup leaves it unresolved. Retain the
   evidence for reconciliation. Never retry by preparing another key.

This API does not persist the host record, check the operator's approval or
activate a launcher slot. The instance pin identifies the original epoch and
key. It does not establish the current policy or the latest revision.

## Reopen an existing selection (#75)

The host can call `reopenSelectedHistory(plan, selection)` during the
history phase. Pin the project, session, review round, revision, review
version, capture version, phase and `authorityInstanceId` independently.
Retain `humanRecordInstanceId(record)` at trusted enrollment. Never derive
the expected value from the candidate at reopen. It identifies the original
enrollment even after a reshape changes the current epoch. It cannot detect
rollback within that enrollment or protect a lost or rewritten host pin.
Only a live `skeleton`
with no approved pair or a live `fill` with its matching approved pair is
eligible. The check replays the authority and verifies the stored capture
under lock. It returns the server enrollment only after the mount approval
check and lock release succeed. No missing history is created.

At authority startup, `serveSelectedAuthority(endpoint, plan, selection,
observeUnderLock)` repeats that check. It derives both directories from
the verified layout and attaches the four-method server only on success.
An attachment verified in `skeleton` accepts state, recapture and approval.
It refuses `endSession` and reshape with `invalid-transition` before calling
the store. This restriction survives approval on the same channel, even if
the terminal sends another command before shutdown. Only a new attachment
to a verified fill gets the ordinary fill operations.
The handle it returns has `uncertain()`. With a writer, it is true once the
authority answered any command `unavailable`, and it stays true. Without a
writer nothing is tracked, so it is always true.
The server checks the instance again at open and on every locked read.
Keep other writers excluded throughout startup. The observer must be
synchronous and must independently establish that the observed workspace
is quiescent. Reopening and reading state do not call it. A rejected
startup closes the endpoint. The handle exposes `close` and a frozen
`binding` from the attachment check. Only the binding may be forwarded
to the listener. It contains the protocol version, project, session,
review round, phase, review and capture versions, both approved versions
and revision. The host keeps the enrollment pin and paths private.

This snapshot describes startup only. Match it to a fresh report from the
same console generation before starting a listener. A later commit needs a
fresh binding on a separate, protected one-way channel. An old page cannot
continue issuing decisions while an update is missing.

### Approval entry for a selected skeleton (unattached)

The outside authority can call
`readPinnedApproval(directory, expectedContext, { captureStore }, instanceId, expectedBinding)`
with the exact startup binding. It verifies the instance, all ten binding
fields, live admissions, both attempt limits, room in both journals and the
stored capture under the authority lock. Only after sync and lock release can
it return the frozen page entry containing `code`, `revision`, `reviewVersion`
and `captureVersion`. A refusal returns null. Reading does not observe the
project, consume an attempt or change the record.

This is a storage operation only. The authority must withhold the entry while
any outcome is unknown, including after an earlier lost reply. A successful
read cannot clear that condition. Keep the entry off the command channel,
reports, logs and navigation URLs. Only the protected decision page may
display it, beside the matching capture after the human declares no unsent
notes. The launcher does not deliver the entry yet.

### Listener updates

The optional fifth argument is a trusted host writer with synchronous
`publish(binding)` and `close()` methods. Every live commit publishes a frozen
projection of that commit after lock release and before the console reply.
An unchanged binding can repeat. An exact replay has no new commit.
Only literal `true` means the writer accepted the update. It does not mean
that a page has displayed it.

Revocation, unavailability or failed delivery permanently stops updates and
blocks further decisions on this attachment. State and end-session calls
remain available. The console still gets the actual committed result.
The writer owns bounded nonblocking delivery, descriptor closure and
reporting a failed close to the supervisor for physical teardown. It must
never reenter the server. The host must close any invalid writer it supplies.
Production pipe wiring and code issuance remain separate.

These host adapters do not establish peer identity or settle a lost write.
The supervisor still owns prior-write reconciliation, runtime and descriptor
checks, deadlines, fresh console readiness, lifecycle and teardown. The
launcher remains disabled.

## Serving and recovery

The disabled adapter uses existing capture and authority stores in two separate
child modes. The launcher selects the expected project and session, supplies
the pre-enrolled authority and capture directories, and owns the inherited
descriptors. The fixture creates these inputs under disposable private scratch.

- **Serving.** `serveHumanAuthorityChild` opens the capture store and the
  selected authority for the expected context before attaching the existing
  four-method command server to the inherited endpoint. Failed open closes the
  endpoint and refuses. An absent store stays absent. The console owns its
  channel sequence. The launcher uses the designated console's report and
  owned process handles to decide admission.
- **Recovery.** The supervisor owns the stop proof and the decision to attempt
  one recovery for the fault. `recoverHumanAuthorityChild` consumes a distinct,
  binary input. It accepts one compact JSON object with `operation` and `args`,
  up to 1,024 bytes through EOF within one second. The fixture launcher sends the
  exact retained request over a dedicated inherited socket. The child replies
  once over a separate inherited pipe. Retained command arguments travel
  through the input descriptor and stay out of argv, the environment and logs.
  The adapter opens the history reader for the selected enrollment. It returns
  the result already recorded for the exact normalized command identity, or
  unavailable, then closes its input. Recovery uses a transient holder lock
  and durability checks. It leaves authority record and capture bytes intact
  and has no command server or start gate.

The [launcher binding probe](strict-launcher-binding-fixture.md) exercises
both modes with real inherited descriptors. Recovery can return a previously
committed approval after admissions were revoked. Absent, mismatched,
wrong-context, or locked history refuses. The launcher also checks incomplete,
malformed and oversized input, a second request, and descriptor separation.
The fixture compares durable authority and capture bytes and checks that
recovery starts no marker child.

The adapter consumes already-enrolled paths and an already-owned endpoint.
Serving readiness checks the reported capture identity. The serving adapter
opens the capture directory and leaves validation of the requested capture
bytes to the command and supported-runtime start gates that consume them.
Supported-runtime directory validation, process supervision and proof of
physical stop, bound readiness during a real restart, and durable retention of
an in-flight request remain separate integration work. Strict remains disabled
and unverified.
