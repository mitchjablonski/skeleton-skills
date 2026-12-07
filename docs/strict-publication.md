# Strict publication specification (#99)

Status: managed versions selected as the first output contract on December 1,
2026. The initial implementation is an offline recovery planner for the
disabled prototype. Ordinary-checkout export remains a separate future contract.
This specification extends [V2 authority](strict-protocol-v2.md) and
[private captures](strict-capture-store.md); neither already implements publication.

## Two output contracts

**Managed version publication.** The outside host owns a private managed root,
immutable version directories and a single `current` reference on a verified local
Linux filesystem. Import is explicit and leaves the original checkout untouched.
Each run receives a bounded ordinary copy in a disposable writable stage; no
hardlinks into immutable storage. A version manifest binds exact included paths,
raw bytes, supported modes and coverage-policy identity. Its canonical digest is
`outputVersion`; the host verifies content before installing that immutable ID.
Strict state lives outside the project. The first profile omits `.git`, supplies
dependencies separately read-only, and refuses unsupported files, links, mounts
or metadata rather than copying unreviewed exclusions into output.

The output manifest projects a validated final capture to sorted paths, raw file
digests, byte lengths and Unix modes under the fixed enumeration policy. The
canonical manifest hash identifies the output. The verifier enumerates and
recaptures a host-pinned immutable tree against that identity. It refuses
excluded content, unexpected entries such as empty directories, and files with
unsupported modes. Files must allow owner read. Special bits and group or other
writes are disallowed. The host owns all entries and every directory uses mode
`0700`. Git metadata is refused regardless of case, including regular Git
pointer files. Regular files named `node_modules` or `.skeleton` are ordinary
content. The layout is derived from file paths.

The candidate host output store copies the final capture into an exclusive private stage,
syncs its files and directories, and re-verifies the entire tree. It renames the
stage to the exact version identity under a cooperating version-store lock. The
store syncs the containing directory before acknowledging installation. Existing
versions are re-verified and kept byte-for-byte, and an abandoned stage is
retained for outside-host inspection. Host isolation and cooperating writers keep
the installed tree immutable. File modes alone allow owner writes, and a later
store read detects changes. Concurrent store operations can refuse on contention.
A failed write can leave the outcome unknown. The host must reconcile storage
faults outside the session before permitting a retry. The protected publication
adapter uses this store to verify installed versions by their exact identity.

The verifier is scoped to qualified, case-sensitive Linux filesystems. The
manifest provides no Windows filename alias or checkout portability guarantee.

Publication selects that installed version through one atomic host-controlled
replacement of `current`, followed by parent-directory sync. The pointer contains
project identity, publication ID, sequence and outputVersion. Consumers resolve
through the host, validate the binding and pin one version for their entire read;
repeated path lookups through a moving pointer are not a consistent snapshot.
Clients needing a fixed directory reopen between publications. No independent
authority field can override the recovered pointer selection.
The managed root and raw pointer are not a consumer read interface. The host
serializes selection resolution with publication and blocks new resolutions while
an intent is pending, including after pointer replacement. It exposes the new
selection only after parent sync and durable completion. Readers already pinned
to a previously completed immutable version may finish against that version.

**Ordinary-checkout export.** The host produces an explicit patch/archive or an
explicitly requested merge into an identified checkout, with recorded base and
exact output identities. A patch/archive receipt means artifact creation, not
application. Applying an export requires a fresh base/conflict check and exclusion
of concurrent checkout writers. Ordinary multi-file copying is not atomic;
partial application must be reported and recovered under the export contract.
Git commits or branch updates do not atomically replace a dirty working tree.
Export cannot claim managed publication semantics merely because its source was
immutable. The product decision must specify artifact-only versus checkout
application, conflict handling and recovery before implementing this alternative.

## Preconditions and identities

Before capture, stop accepting requests, revoke/drain run transports, terminate
the whole dedicated process namespace using a stable process handle, and verify
all contained writers have died. Waiting for the CLI or shell alone is insufficient.
Close host write descriptors and finish all import/test workers. Exclude outside
editors, escaped processes, outside MCP writers, passed write descriptors,
unhandled async I/O, interop and unsupported filesystems. Unknown writer lifetime
refuses the checkpoint. Human review occurs only after this verified quiescence.
Copy the stopped stage into private storage and independently capture/validate
that copy. Subsequent tests run against disposable clones, never that candidate.

The approved skeleton remains `(approvedVersion, approvedCaptureVersion)`.
Finalize must check its shape, all permitted step-body transitions and completion
against that retained approved capture. Today the authority only compares the
host-supplied completion digest; the mock record below shows how a host would
derive it. Final filled bytes require a distinct
`finalCaptureVersion`; they must never overwrite or masquerade as the approved
capture. A proposed host publication record binds project/session/round,
approved pair, finalCaptureVersion, outputVersion, coverage policy, verified
completion/check evidence, publication/request ID, predecessor publication and
sequence. These are proposed publication fields, not additions already supported
by V2 envelopes. A finalized V2 reply alone does not assert publication.

The selected-fence verifier rebuilds both retained captures and compares file
membership, modes, whole-file bytes, and fenced-file exterior bytes. It requires
one unique selected fence to change and preserves every other fence body. Its
result binds both capture IDs to the selected path, fence ID and exact before and
after body hashes. Finalize still needs independent completion and writer teardown
evidence.

The host can rebuild the final capture and check that no retained fence body
contains `SKEL_TODO`, following the existing completion predicate. Whole-file
context, marker titles and exterior text do not contribute to this check.

### Host completion record (mock-only design)

`lib/strict-completion-record.mjs` sketches the smallest outside-host flow that
produces the `completionEvidenceVersion` a protected intent names. It isn't
wired into any runtime. The host passes it:

- the intent's request ID;
- the retained captures from the approved capture to the final one;
- one host-trusted fill selection per step;
- the fixed coverage policy;
- a stop-evidence reader.

The record re-derives everything else:

- **Every step:** the selected-fence verifier must accept it, so each step
  changes exactly one selected fence body and nothing else.
- **Permitted fills:** only fences still pending (holding `SKEL_TODO`) in the
  approved capture may be selected. A body the human approved as written is
  never rewritten. A pending fence may be filled over several steps.
- **Policy modes:** under the fixed policy, a file is fenced exactly when it
  has a marker candidate. Every capture's modes must match that rule.
  Otherwise a whole-mode file holding a pending fence would escape the
  body-only placeholder check.
- **Completion:** the final capture must pass the placeholder check above.
- **Output identity:** the `outputVersion` the final capture installs as.
- **The approved pair:** taken from the first capture.

The intermediate captures and the fill selections are trusted host inputs.
The steps prove that the approved-to-final change touches only bodies of
fences pending at approval. They don't prove that the fills happened in that
order, because any such change could be split into one-fence steps.

The record binds stop evidence but doesn't prove it. The reader is called with
the final capture's ID, and only after every capture check has passed. It must
return exactly `{ finalCaptureVersion, stopEvidenceVersion }` naming that
capture. A bare boolean, an extra field, an accessor or a different capture
refuses. That only checks the reader names the capture it was asked about: the
stop digest itself isn't derived from the capture. The host must obtain that
evidence independently. The supervisor must
observe that every contained writer of the exact project, session, round and
generation that owned the captured stage had died before the final capture was
taken. Where that evidence is kept durably is still open.

Work is bounded. The steps are counted before any capture is rebuilt, up to 64
steps. Captures are rebuilt one at a time against a chain-wide budget of 32 MiB
and 524,288 display lines, so a hostile chain stops at most one capture past
it. Each transition rebuilds its pair again, so total rebuild work stays within
about three times the budget. A caller can tighten these limits but never raise
them.

`completionEvidenceVersion` is a domain-separated SHA-256 of the record's
canonical body, including the request ID and the stop evidence. That digest
isn't keyed. It detects an edited record but authenticates nothing. The record
must therefore come from host-private storage, and a consumer that needs proof
re-derives it from the retained captures. `finalOutputEvidence` returns the
exact ten fields that `openHumanFinalOutputAuthority` now compares on first
issuance. The request ID is one of them, so evidence produced for another
request refuses even when every capture and output field matches. An exact
retry after a durable receipt doesn't consult the evidence source again.

An offline test re-derives a record from the private capture store and feeds it
through the final-output authority into protected publication. These refuse and
leave the authority file byte-identical:

- a record over different stop evidence;
- a record produced for another request;
- a request with no record.

The exact record finalizes, retries without evidence, begins and selects the
installed version.

### Host finalize caller

`lib/strict-host-finalization.mjs` composes the stop-receipt store, the
completion record and the final-output authority into one outside-host entry
point, `openStrictHostFinalization(options)`. The opt-in protected launcher
fixture exercises it after real namespace teardown. Production adoption
remains open.

- **Trusted inputs.** The outside host supplies the project, session and
  round, the exact generation, the capture chain and fill order, and the
  coverage policy. They are copied once, so later mutation by the caller has no
  effect.
- **`completion(requestId)`** reads the finalization receipt for that exact
  generation and capture, then derives the completion record from the retained
  captures. The retained captures are loaded one at a time against the same
  chain-wide budget as the completion record (`STRICT_COMPLETION_LIMITS`, or a
  tighter `limits` option), so an over-budget chain refuses
  (`COMPLETION_BUDGET`) at most one capture past the budget, before later
  captures load. This matters because derivation runs under the authority lock
  on first issuance. The stop store is read only after every capture check passes. A
  missing or unreadable store, a missing receipt, a still-active or superseded
  generation, or another context refuses (`COMPLETION_STOP`). The host puts the record's
  `completionEvidenceVersion` into the publication intent and retains it.
- **`record(intent)`** calls the authority. On first issuance the authority's
  evidence reader re-derives the record for the intent's own request, under the
  authority lock. Any mismatch refuses and leaves the authority unchanged. The
  project and session are bound by the authority itself: it is opened with the
  host's project and session, refuses a file for another context, and requires
  the intent's session to match. The round, generation and capture versions
  are bound through the evidence comparison and the stop store's context.
- **Exact retry.** Once the final output is recorded, an identical intent is
  answered from the authority's durable record without calling the reader. The
  stop store isn't opened, so a retry works after a later generation registers,
  or with the stop store unavailable. A differing intent refuses.

`test/strict-host-finalization.test.mjs` covers first issuance and retry, the
missing, stale and mismatched refusals with the authority bytes unchanged, a
newer generation stopping on the same capture bytes, and the exact option
shapes. It also covers composition with the offline stop-receipt child
(`lib/strict-stop-receipt-child.mjs`, #344): a receipt the child records under
its enrollment is exactly the one first issuance binds. A receipt for another
capture or a conflicting resend records nothing, and once the next generation
registers only the exact retry succeeds. The ordinary suite uses an in-process
stream. With `SKEL_TEST_PYTHON_FINALIZATION=1` on Linux with Bubblewrap and
pidfds, the same test file also exercises graceful and forced teardown,
retains the stopped stage, and sends the original Python request bytes to a
separate Node writer through a private fixture pipe. The host checks the
reply, reopens the durable receipt, and finalizes against the same digest.

The host supervisor library also exposes `StopHandoff.record_finalization`.
The caller attaches the verified generation's enrollment when registering its
owned namespace and wrapper. The supervisor reserves that generation's stop
before closing admissions. If the close refuses or raises, the supervisor
force-stops the owned namespace and checks teardown without issuing a restart
receipt. If closure succeeds, it uses the pinned teardown observation and the
retained stage capture to construct one writer request. It opens a fresh
private socket afterward and sends trusted enrollment separately to the fixed
Node child.
The parent bounds the reply and process lifetime and accepts success only on
an exact capture and generation acknowledgement. A missing or rejected reply
can leave the write outcome unknown. The supervisor grants no restart and does
not try another stop or write. The opt-in test exercises this library path for
both stop modes and checks the receipt through the protected finalizer. It
installs the retained capture as a managed output, proves publication refuses
before the authority records the intent, and then reopens the authenticated
journal to recover the selected pointer and verify the completed retry.

The protected fixture opens the staging directory on the host and retains the
descriptor for capture. Bubblewrap binds the stage by path during launch, so
the host owns and controls that path from the initial open through the mount.

Still open:

- adoption by a protected launcher that owns runtime enrollment and pinned
  namespace identities, plus qualification on the supported runtime
  (sts-dqcs);
- integration of the finalization and managed selection entry points into the
  supported production host;

### Review-round history

Status: contract merged in #348 (bead `sts-s4ag`); implementation is bead
`sts-uwve`, in slices. Slice 1, the pure derivation, is
`lib/strict-round-history.mjs` (`deriveRoundHistoryFromAuthority`, which
takes an already-parsed core record and the record's own project and session,
and imports nothing from the human authority). It is tested in
`test/strict-round-history.test.mjs` for vectors 2-6, 10 and the derivation
half of 11, plus the one-round case, a known-answer digest, a finalized core
record and a v1 record. The journal format (format 2) landed in #353. Slice
3 binds the digest: `bindHumanFinalOutput` issues only
`skel-private-human-record-v3`, whose `finalOutput.roundHistoryVersion` must
equal `deriveRoundHistoryFromAuthority` over the same parsed record; a
`skel-private-human-record-v2` record still replays under the legacy reader and
accepts only its exact recorded legacy intent. At first issuance only,
`openHumanFinalOutputAuthority` resolves every earlier round's approved
capture, oldest first, under `STRICT_COMPLETION_LIMITS`' aggregate byte and
line budget (an optional `historyLimits` may only tighten it).
`test/strict-round-history-binding.test.mjs` and the protected-publication
tests cover vectors 1, 2, 7, 8, 9, 14 and 15, and the protected-publication
tests cover 12 (truncation) and 13 (pending format-1 recovery against a v2
record); `test/strict-round-history-binding.test.mjs` also covers vector 8's
pending recovery half (store, journal and pointer recovery after deleting an
earlier capture) and vector 13's mixed-session extension (store-level downgrade
refusal before any legacy entry, fresh digest refusal on a v2 session without
mutation, and a second two-round v3 session publishing into the resealed
format-2 journal). `test/strict-round-history.test.mjs` also covers the binding
half of 11: a 1024-command log filled by `endSession` binds without appending a
command, and a log full before `endSession` cannot be bound. Every acceptance
vector now has a test. Strict remains unverified.

**What was bound before this contract.** Reshape clears approval and rotates to a never-used
`reviewRoundId` (docs/strict-authority.md). The private human-authority record
keeps every round, append-only and replayable: `epochs[]` (one per round),
`commands[]` (each with request ID, observed round and versions, evidence and
result), and the core journal (committed, recaptured and rejected entries), whose reshape
intents name the outgoing approved pair (`lib/strict-human-authority.mjs`,
`lib/strict-authority.mjs`). On the publication side, `finalOutput`, the
evidence binding in `openHumanFinalOutputAuthority`, the completion record, the
stop store (one store per round) and the publication journal intent bind only
the last round; the pointer and the output manifest bind no round at all. No
publication-side check read the earlier rounds. With slice 3, `finalOutput`
and the journal intent carry `roundHistoryVersion` over every round, and first
issuance resolves the earlier rounds' approved captures; the evidence binding,
completion record, stop store, pointer and output manifest are unchanged.

**Gap.** A verifier of a published version cannot tell how many rounds took
place, which pairs were approved and then reshaped away, which requests did it,
or that the final round was really the successor of those rounds rather than a
fresh record. The history exists only inside one private file.

**Invariant the history relies on.** Every round in a finalized history was
approved exactly once:

- approve is accepted only in `skeleton` and moves to `fill`; reshape is
  accepted only in `fill`, names the current approved pair, and moves to
  `skeleton` in a never-used round (`strictIntentConflict` in
  `lib/strict-protocol.mjs`; `decide` in `lib/strict-authority.mjs`). So no
  round is approved twice and every reshaped round was approved;
- binding a final output requires `fill` (`bindHumanFinalOutput`), so the last
  round is approved too;
- the human authority is protocol v2 only, so every approval names a capture;
- recapture changes a round's reviewable version before approval, so the
  history records the approved pair, not the first reviewable version.

**Proposed derivation.** Defined only on a record that
`parseHumanAuthorityRecord` accepts. From committed core entries only
(`result.kind === "committed"`; rejected entries and core-free commands such
as `endSession` and mismatch rejections are ignored):

```
roundHistory = [
  { reviewRoundId,
    approved: { approvedVersion, approvedCaptureVersion, requestId },
    closedBy: null | requestId }   // the reshape request; null only for the last round
  ...                              // oldest first, every round, no gaps
]
roundHistoryVersion = sha256("skel/strict-round-history/v1\0" +
  canonical JSON of { projectId, sessionId, roundHistory })
```

`epochId` is left out: a publication-side verifier can't check it, and the
key epoch stays private.

**Where it is bound.**

- **The publication intent** gains `roundHistoryVersion`. `bindHumanFinalOutput`
  stores that intent as `finalOutput`, so the field is in `finalOutput` with no
  separate slot. The bind's one new check is that it equals the derivation.
  The last entry already matches the intent's `reviewRoundId` and approved pair,
  because the existing bind checks require them to equal the current state.
- **Not the evidence binding.** The evidence reader's object is projected from
  the completion record (`finalOutputEvidence`), so naming the digest there
  would only echo host input. The authority's own derivation is the check.
- **Not the completion record.** The record is built from host input, so a
  history digest inside it would only echo what the host passed in. The intent
  and the authority already bind the record through
  `completionEvidenceVersion`.
- **Digest only.** A worst-case history (at most 512 rounds, bounded by
  `authorityCap` and `commandCap` − 1; see vector 11) would not fit the 4 MiB publication journal at up to 1024
  intents. The full history stays on the authority side (see "Private" below).

**Re-derivation and retry.** `parseHumanAuthorityRecord` rebuilds the record
without `finalOutput` and calls `bindHumanFinalOutput` again. So every parse
of a v3 record (including exact retry and publication's `verifyIntent`)
re-derives the history and compares the digest. A v2 record re-binds under v2
rules, with no derivation, because it has no digest to compare. The v3 derivation is pure and in-memory, and it is the
consistency check wanted. The derivation reads the same parsed snapshot that
the bind checks, inside the authority's own lock, so no caller supplies the
digest and the authority is not reopened.

**Earlier-round captures.**

- **First issuance only:** the I/O part, resolving earlier rounds' approved
  captures in the capture store, happens only at first issuance of the final
  output. Exact retry of a recorded output, `begin` on a pending intent and
  pending recovery re-derive the digest from the record alone. As today, they
  resolve only the current approved and final captures, so recovery never needs
  earlier rounds' bytes, and missing earlier bytes never cost the journal or
  pointer.
- **Budget:** earlier captures are opened oldest first, one at a time, against
  an aggregate budget of the completion record's byte and line limits
  (`STRICT_COMPLETION_LIMITS`) and at most 512 rounds. Once the budget is
  exceeded, first issuance refuses before opening the next capture. As in
  the completion record, at most one capture is read past the budget, and a
  single capture can be up to the capture store's per-capture limit.
- **Missing capture:** a missing or invalid earlier capture also refuses first
  issuance, the same way a missing current capture does today: resolution
  throws, `check` returns null, and `record` returns `false`, before the
  evidence reader is called.
- **Pin lifetime:** the host must retain every approved capture of the session
  until first issuance of its final output. After that, publication and
  final-output retry no longer need earlier rounds' bytes. Exact retries of
  earlier human commands and the authority history lookup still resolve them,
  and return `unavailable` once they are gone. The capture store has no
  cleanup today, so this is a host retention rule, not new code.
- **Private:** the history and the earlier bytes stay private to the protected
  host. The digest lets the host verify consistency. A published reader would
  need an explicit, authorized way to obtain history evidence, which is out of
  scope here.

**Formats.**

- **Human record:** a v3 human record format, whose `finalOutput` carries the
  digest. A history-required publication refuses a v2 record, which has no
  digest. An absent digest is never read as single-round ancestry, because a
  v2 record can contain many rounds and that would bind a false history. An
  exact retry of an output already recorded in a v2 record stays governed by
  v2: it returns that recorded outcome, with no history claim. The v3 parser
  therefore keeps parsing v2 records, so a format-1 journal intent still
  pending against a v2 record can be recovered rather than stranded.
- **Publication journal:** `readStrictPublicationIntent` has a fixed field
  list, and replay re-reads every entry, so adding the field is a journal
  format and domain bump (`skel/strict-publication-journal/v2`). The journal is
  per project and spans sessions, and its format and MAC domain apply to the
  whole sealed record, not to each entry. So a v2 journal record may hold both
  intent shapes: format-1 entries already sealed stay as legacy entries that
  claim no history, and new intents carry the digest. The first v2 write
  reseals the legacy entries under the v2 domain. Starting a fresh journal is
  rejected, because it would drop request-ID replay for earlier sessions.
  Implemented in `lib/strict-publication-journal.mjs` (bead `sts-uwve`), ahead
  of the human-record slice because both read intents through
  `readStrictPublicationIntent`. That reader admits the history shape only with
  `{ history: "allowed" }`, which format-2 replay and `begin` pass. The human
  authority passes it for new issuance (v3) and keeps the default for a
  legacy v2 record, so a history intent against a v2 record refuses.

**What this does not add.** Nothing marks a project as history-required: the
journal still accepts legacy intents, so whoever can write the authority file
before first issuance can hand-write a v2 record whose legacy intent publishes
with no history claim (a case of the rewrite limit below). The private record
is still consistency-checked, not authenticated: a coherently rewritten or truncated history can't be
detected (docs/strict-authority.md). One concrete path is
`createHumanAuthorityStore` after the old session directory is removed (the
creator itself refuses an existing directory), so re-enrolling a session gives
a fresh one-round history. Sealing the digest into
the HMAC-sealed journal pins the history as of publication, but
`verifyIntent` re-checks the authority only while that intent is pending: at
`begin` for a created or pending intent, and in recovery. A completed entry is
returned without re-checking. So a rewrite of the authority file is detected
only while the intent is pending, and never after completion, unless a
completed-entry audit is added (open question below). Anti-rollback of the
authority file is separate work. Chaining histories across sessions of one
project is out of scope; each session's history stands alone.

**Acceptance vectors** (each against an offline fixture; refusals leave the
authority, journal and pointer bytes unchanged):

1. One round (approve, fill, finalize): one entry with `closedBy: null`. The
   digest is in `finalOutput` (the intent) and the journal, and publication
   verifies.
2. Two rounds (approve, reshape, approve, finalize): two entries, the first
   naming the first approved pair and closed by the reshape request ID.
3. Recapture before approval, in an earlier round and in the last round: the
   entry records the approved pair.
4. Rejected core entries (a stale approve, a reshape naming a used round) and
   mismatch rejections are excluded. The digest equals the one for the same
   history without them.
5. Approve while in `fill` is refused, so no round has two approvals.
6. A forged record that reuses a round ID, reorders `epochs[]` or drops a
   reshape command fails parsing before derivation runs.
7. An intent whose `roundHistoryVersion` differs from the derivation (for
   example one computed without the first round), or whose `reviewRoundId` or
   approved pair disagrees with the last entry, refuses first issuance.
8. An earlier round's approved capture missing from the capture store, or an
   earlier round large enough to exceed the aggregate budget, refuses first
   issuance before any later capture is opened. Separately, after a
   successful first issuance, deleting an earlier capture leaves exact retry
   and pending recovery working.
9. Exact retry after the record gained only core-free commands (`endSession`,
   `session-ended` rejections) succeeds with the same digest. A retried intent
   with a differing digest refuses.
10. Cross-session: two sessions of one project with identical round IDs give
    different digests, and session B's intent carrying A's digest refuses.
11. At the cap (`commandCap` = `authorityCap` = 1024): 512 rounds is 1023
    committed core entries, with no rejected, recapture or mismatch commands.
    With `endSession`, the command log is full at 1024. The history derives
    deterministically, and binding succeeds because it appends no command. A
    record whose command log fills before `endSession` can never be bound.
12. Truncation after the intent is sealed: with the intent pending, `begin` and
    recovery refuse. With it completed, the retry is returned unchanged; this
    vector documents the gap stated above.
13. A project journal holding format-1 entries from an earlier session, then a
    new intent: the first write produces a v2 journal record that reseals the
    legacy entries, they replay with no history claim, and the new intent
    carries and verifies its digest. A pending format-1 intent backed by a v2
    human record is still recovered.
14. Downgrade: a format-2 journal intent carrying a digest, checked against a
    v2 human record, refuses (the recorded `finalOutput` has no digest, so the
    exact-equality check fails). This must hold because the human record
    itself is unauthenticated.
15. Legacy records: a new history-required publication from a v2 record
    refuses. An exact retry of an output already recorded in a v2 record
    returns its recorded outcome without a history claim.

**Open questions for review.**

- Should a completed-entry audit re-check sealed history digests against the
  authority (for example in recovery or status), or is pending-only detection
  enough for this lab?
- Should `epochId` be included in the private history, for a future
  authorized history view that shows key rotation?

## Commit and recovery contract

A single outside host serializes publication for each project. Retained request
IDs bind the entire publication intent; identical retries return the recovered
outcome and differing reuse refuses. The host first durably installs and verifies
the final capture and immutable version. It then durably journals an authenticated
intent naming the expected old pointer and exact new pointer, atomically replaces
`current`, syncs its parent, and durably records completion before returning a
success receipt. Authority finalization and pointer replacement are separate
operations: recovery reconciles both, and never interprets one as proof of the
other. A pending operation exposes neither a new selection nor a successful
publication receipt; the resolution barrier remains held through completion or
refusal and across recovery.

| Crash/failure boundary | Required recovery |
|---|---|
| Before candidate/capture durability | No publication; quarantine incomplete objects; recapture only through a new verified operation. |
| Durable objects, no intent | Unselected orphan; never infer approval or select it automatically. |
| Durable intent, pointer still old | Validate intent, predecessor, all referenced objects and authority facts; if valid, complete the exact authorized replacement, parent sync and completion record. Missing or invalid facts refuse; recovery does not choose whether to publish a valid intent. |
| Replacement occurred, parent sync uncertain | Block selection resolution, inspect the persisted pointer after restart and validate the intent, predecessor, objects and authority facts. For exact old/new states with valid evidence, complete the exact authorized replacement if needed, parent sync and completion record. Otherwise refuse. No success inferred from an interrupted syscall. |
| New pointer durable, completion absent | Block selection resolution, validate exact intent/new pointer, referenced objects and authority facts, and append durable recovered completion before exposing the selection; preserve the same publication/request identity. Missing or invalid evidence refuses. |
| Completion durable, response lost | Exact retry returns retained success; never publish twice. |
| Missing/corrupt object, unexpected pointer or conflicting journal | Refuse reads/publication requiring that state; require explicit outside-host investigation. Never rebuild authority from live files. |
| Export interrupted mid-application | Report partial checkout application; use recorded base/output and explicit export recovery, never a managed success receipt. |

Recovery runs before admitting any reader resolution or new publication. A valid
pending intent must deterministically complete its exact authorized selection;
missing, invalid or conflicting evidence refuses resolution and publication
requiring that state. Recovery cannot expose a pending selection, substitute a
different output or treat the old pointer as cancellation of a valid intent.
No automatic rollback, temporary-file promotion or garbage collection is implied.
Retention must preserve every object needed by pending intents, selected versions,
receipts and recovery; reclamation needs a separate reviewed policy.

The recovery planner compares the current pointer to the journal's last durable
completion and the pending intent's exact predecessor and next pointers. The
first sequence is 1 and each publication advances it by one. With no pending
intent, the current pointer must match the durable completion. With an intent,
an exact predecessor requires pointer replacement, and an exact next pointer
requires completion without a second replacement. Both pending cases still
require syncing and recording completion before readers can resolve a selection.
The host must authenticate the journal, validate the referenced objects and
authority, and perform the writes. Unit tests cover the planner's decisions.

The host coordinator runs selection and recovery through the same synchronous
storage transaction. A reader receives a selection only from settled state with
a verified version or independently confirmed absence. Recovery verifies the pending intent, checks the new pointer
after replacement, syncs the pointer, and records durable completion before
allowing selection. Offline tests simulate a failure during sync, a failure
before completion, and a lost completion reply. The production storage adapter
still needs to enforce the shared lock and establish durability before it reports
a completion to the coordinator.

The transaction calls its callback once, synchronously, and throws if it cannot
complete the requested work or safely release its lock. The adapter reports each
successful write step with `true`. Intent verification checks the complete
authenticated record for the planned successor, including the predecessor,
referenced objects and authority facts. An interrupted transaction makes no
success claim. Recovery derives the outcome from what is durable at reopen,
including when a transaction has rolled back.

The Linux pointer file uses a fixed `current.json` filename in the host-owned
publication directory. Its reader treats only an absent entry in a verified
directory as absence. These checks detect misconfiguration in a host-owned
namespace. A bounded read verifies the project before returning the pointer.
Replacement syncs the temporary file before rename. Recovery checks the
installed pointer and syncs the file and directories before recording completion.
Tests exercise that ordering and reopen after an injected sync failure. A real
writeback error requires stopping writes and checking storage health outside the
session before resuming. A later successful sync alone cannot establish that
the earlier writeback succeeded. Recovery ignores leftover temporary files,
which require outside-host inspection.

The journal codec authenticates a versioned canonical snapshot with a dedicated
project key. There is one pending intent and a retained history of completed
intents. Each intent binds the request, session and round, approval pair, final
capture, coverage policy, completion evidence and exact pointer transition.
Replay checks project identity, unique request and publication IDs, and the
contiguous predecessor chain. A matching request returns its retained outcome
or existing pending target. Reusing an ID with different evidence refuses.
A pending intent can only be completed by rolling forward.
The limits are 1,024 retained intents and a 4 MiB encoded snapshot, with no
eviction. An empty authenticated snapshot is created at enrollment only.
A missing journal in an enrolled publication store requires recovery.
New intent and completion
bytes are prospective until an outside-host transaction persists them. That
transaction must still verify referenced objects and authority state and
enforce the shared lock. The codec cannot detect rollback of a whole
authenticated snapshot.

The Linux store now holds the journal and pointer operations under the same
publication lock. Enrollment creates an authenticated empty journal and syncs
it before releasing the lock. The store replaces the bounded journal file
using a synced temporary file, atomic rename and directory sync. Each transaction
reads and authenticates the journal under the lock. Missing or corrupt journals
and leftover locks refuse. The store never removes a lock left by another
invocation. An interrupted enrollment can leave an incomplete directory that
requires outside-host inspection before any retry. An `unavailable` result after
an uncertain write leaves the outcome unknown. Reopen and retry the exact request
to establish the retained outcome after the host resolves any storage fault.
An intent must be stored before recovery can replace the pointer, and completion
must be stored after an exact pointer sync. The host independently verifies
intents and output versions. The fixture can supply a synthetic key.

The outside-host enrollment API generates a dedicated random project key under
the publication lock. It creates `publication-key` exclusively with mode `0600`
inside the verified `0700` project directory. It syncs the key, its directory,
and the parent before creating the empty journal.
Reopen and later transactions check existing custody under the same lock.
Missing, unsafe or mismatched keys refuse without generating replacements, and
partial enrollment requires outside-host recovery. Losing the key makes the
journal unreadable. Backup and rotation remain open. The API accepts no supplied
key.

The protected publication adapter requires a durable final-output receipt in
the selected session's human authority record before accepting a new intent
or recovering a pending one. It opens that record through a host-owned
enrollment lookup with the exact project and session. Existing authority
records reopen as before. Writing a receipt upgrades the private record format
and retains its replayable decision history.

The host records one exact intent after decision admissions are revoked in the
approved fill. The authority verifies the project, session, round and approved
pair, then checks both stored captures. The final capture has a distinct digest
and the approved shape. The host must independently observe quiescence and
verify the final output, coverage policy and completion before recording their
exact identities. Decision revocation supplies no process-stop evidence. During
admission and recovery, the adapter reads the protected final capture and derives
its expected output identity under the fixed coverage policy. The retained
receipt must name that identity, and the successor and any predecessor must
reopen as verified installed versions. Keep the predecessor available until
recovery has durably completed, including when the pointer already selects the
successor. Settled selection and completed retries
also verify the installed version before returning it. Neither the journal nor
the operator command channel can issue a receipt. Project orchestration must
serialize finalization and publication.

If a pending publication loses its session authority record or the matching
receipt after rollback, recovery and new project reads refuse until the host
reconciles the original evidence. A false result after a durable authority
update can leave the outcome unknown. The exact retry checks the retained
receipt before returning success.

The fixture uses the actual installed version store and supplies independent
completion evidence. A launcher producer for that evidence, filesystem
qualification and end-to-end runtime evidence remain open.

## Status and recovery copy (proposal)

`lib/strict-publication-status.mjs` turns one store outcome into what the
launcher's control window shows, plus a wait-only notice for the agent's
terminal. It is wired into nothing. Opening or enrolling a store throws today.
A host would map those failures to the fixed reasons below, and would inspect
the store where one error means several things. For example, an existing
directory can be a full enrollment, a partial one or an empty one, and
`mkdir` reports `EEXIST` for all three.

| Operation and outcome | State | What the person is told |
| --- | --- | --- |
| resolve/recover: empty selection | `empty` | nothing recorded yet; publish when ready |
| resolve/recover: selection | `published` | the version as of this check; read through the host |
| resolve: unavailable | `unavailable` | busy, unfinished, failed check or disagreement; retry; if storage may have failed, check it outside first, then recover |
| recover: unavailable | `recovery-incomplete` | may have partly progressed; check storage outside the session before retrying if it may be a storage error (see writeback rule above) |
| begin: pending | `pending` | new reads are refused until recovery finishes it |
| begin: completed (exact retry) | `already-published` | nothing to do; a later publication may since have replaced it |
| begin: unavailable | `outcome-unknown` | retry the exact request ID; if it keeps failing it may be refused for good; recovery may finish an earlier request instead |
| open: lock held | `open-lock-held` | retry; a crash-left lock needs outside inspection, never deletion here |
| enroll: lock taken mid-enrollment | `enroll-lock-held` | the directory now exists; open it to see its status |
| open: not found | `open-not-found` | check whether it was ever enrolled; enroll only if never |
| open: key missing | `open-key-missing` | permanent loss; don't enroll again |
| open: key invalid | `open-key-invalid` | size, links, owner/mode or change while reading; keep for inspection |
| open/enroll: unsafe directory | `*-directory-unsafe` | fix ownership/mode outside; an already-created store refuses re-enrollment |
| open: journal missing | `open-journal-missing` | don't enroll again |
| open: journal fails authentication | `open-journal-unauthenticated` | treat as untrusted |
| open: records conflict | `open-records-conflict` | keep for inspection |
| open/enroll: not Linux | `*-unsupported-platform` | use a supported Linux host |
| enroll: directory exists | `enroll-store-exists` | open it to see its status; anything more is outside-host |
| open/enroll: other failure, or a malformed outcome | `*-unreadable`, `unreadable` | keep for inspection |

The result's `current` field is set only from a verified selection. A begin
outcome's version (pending, or an exact historical retry) is reported as
`target`, never as `current`. The project ID is checked up front, and the
outcome must be a plain record with exactly its kind's own data properties. It
is copied once, so an accessor can't change between checks. Anything else shows
as unreadable.

Every state carries a note that strict remains unverified. The copy never
claims containment, review, delivery or durability. No unavailable or unknown
outcome is reported as absent. No instruction tells the person to re-enroll an
existing store, delete the key or the lock, edit `current.json` or the journal,
or restore a backup (there is none). Removing a store is left to an outside-host
procedure, and no paths are shown. Pointers are checked with
`parseStrictPublicationPointer` for the exact project; anything else shows as
unreadable. `test/strict-publication-status.test.mjs` pins the exact copy of
every state; that snapshot is the main guard. Rule checks over each
instruction clause are a backstop for the rules above.

## Trust and acceptance

Host code, ancestors, stores, journal and pointer remain unreachable from the
agent boundary, including through descriptors and sockets. Same-UID chmod alone
is not isolation. Authentication of the protected human channel is required;
valid envelopes, terminal nonces and capture hashes are not human authentication.
Host compromise/root and rollback of the entire host backup remain outside the
provided protection. A local authenticated journal detects tampering only within
its trust assumptions; antirollback needs an independent monotonic trusted anchor.
Crash/fsync evidence applies only to the measured kernel/filesystem/storage
profile, not universal power-loss durability. Review evidence does not prove a
human read the bytes.

Acceptance before any publication claim requires a reproducible fixture run:

- Verify whole-namespace teardown against daemonized grandchildren, tool servers,
  long-running writers and PID reuse; missing evidence refuses capture.
- Approve exact persisted skeleton bytes through the protected channel; restart
  fresh for fill; reject exterior/member/mode drift and unauthorized body edits.
- Capture exact final bytes separately, verify completion, isolate test writes,
  and demonstrate that the immutable version cannot change through agent aliases.
- Inject every crash boundary above, including lost replies; verify deterministic
  request replay, refusal of corrupt/missing objects and consistent pinned reads.
- Pause after pointer replacement and before parent sync/completion; verify new
  reader resolutions remain blocked, previously pinned readers retain their old
  version, and restart completes valid intents before admitting any resolution.
- For managed selection, prove old-or-new atomic pointer visibility and durable
  recovery on the selected profile. For export, demonstrate base conflicts and
  partial-application reporting under the explicitly chosen export contract.

A deterministic mock-provider vertical slice is useful evidence, not real-user
activation. Production additionally requires actual client/profile adversarial
checks, protected human-channel deployment and broker credential/network/spend
limits. Those production gates remain open.
