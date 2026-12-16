# Strict anti-rollback anchor (X11, proposal)

Status: **design proposal for review.** The code starts from a mock-only core,
[`lib/strict-anchor-head.mjs`](../lib/strict-anchor-head.mjs), wired into
nothing: instance IDs, heads and their ordered comparison, plus the read and
enrollment decision tables in
[`lib/strict-anchor-verify.mjs`](../lib/strict-anchor-verify.mjs), and a
coordinator that orders the roll-forward and enrollment steps over an injected
anchor store ([`lib/strict-anchor-coordinator.mjs`](../lib/strict-anchor-coordinator.mjs)),
with replacement step 1 and the confirmed re-anchor and adoption (without the
adoption format migration) in
[`lib/strict-anchor-recovery.mjs`](../lib/strict-anchor-recovery.mjs). The
human confirmation (D4) is an injected callback there, and re-anchoring a
`store-missing` entry is left open.
D1-D4, now decided (see "Decisions"), do not change any of it yet. An unwired
ext4 file store ([`lib/strict-anchor-file-store.mjs`](../lib/strict-anchor-file-store.mjs))
implements the injected interface for disposable directories. There is no
Windows-side storage or store integration. This is the
X11 row of [strict-verification-matrix.md](strict-verification-matrix.md). It
writes down what every strict store doc already says is missing. For example,
[strict-authority.md](strict-authority.md) ("rollback-capable
storage/recovery additionally needs a monotonic generation outside this
record") and [strict-publication.md](strict-publication.md) ("antirollback
needs an independent monotonic trusted anchor") both say so. The only store
change so far is the stop store's enrollment-nonce format, which nothing
anchors yet, and strict remains unverified.

## The gap

Every strict store is consistency-checked, and most of them only ever grow. But
nothing outside a store remembers how far it got, so restoring an older valid
copy is indistinguishable from never having moved on.

| Store | What makes it grow today | Integrity today | Pinned from outside |
| --- | --- | --- | --- |
| Authority record (`authority.json`, the standalone store) | `state.revision`; an append-only journal of up to 1024 entries | replay consistency only | nothing |
| Human authority record (`human-authority.json`) | append-only `commands` and `epochs`; write-once `finalOutput` | none (the epoch keys are stored in it) | a pending journal intent's exact match with `finalOutput` and its `roundHistoryVersion`, both re-checked only while that intent is pending |
| Stop receipt store (`stop-evidence.json`) | `highestGeneration + 1`; contiguous receipt and retirement sequences | unkeyed per-item digests (corruption only) | `stopEvidenceVersion` reaches the completion record; `highestGeneration` is not pinned (`activeGeneration` is derived: null or equal to it) |
| Publication journal | append-only `entries` of up to 1024; one `pending` | HMAC with `publication-key`, held **in the same directory** | nothing |
| Publication pointer (`current.json`) | `sequence` is previous + 1 | none; cross-checked against the journal | the journal (a pointer restored alone already refuses) |
| Capture store, output store | content-addressed, immutable | the version recomputes from the content | referenced by version from the records and intents |

So restoring an older backup of any of these directories gives a store that is
internally valid but stale:
- **Authority or human record:** forgets request IDs (so they can be reused),
  rounds, commands or a recorded final output.
- **Stop store:** gives up a generation number that has already been used.
- **Publication journal:** an older authenticated snapshot passes its HMAC,
  because the key is restored along with it.

[strict-publication.md](strict-publication.md) lists this last case as a known
limit ("the codec cannot detect rollback of a whole authenticated snapshot").

The content-addressed stores need no anchor of their own. A capture or output
version is only ever reached through a record that names it, and a missing blob
already refuses. Anchoring the records covers them.

## Threat model

The contained agent cannot reach any of these stores (N9,
[strict-protected-bootstrap.md](strict-protected-bootstrap.md)), so rollback is
not an agent capability. What remains is the host side.

| Source of old state | Example | In scope? |
| --- | --- | --- |
| Operator restore of a store directory | a file-level backup copied back over a strict root | **yes** |
| Whole-distribution restore | `wsl --export` and then `--import`, or a copied WSL VHDX | **yes** |
| Host snapshot or versioning | a VSS snapshot or File History restore on the Windows side | **yes** for the WSL stores. For the anchor itself, see Tier A's limits. |
| A same-uid host process outside the sandbox writing old bytes on purpose | a hostile process with the user's own rights | **decision D1** (tier B or C) |
| Host compromise or root | | no; this is already outside the strict trust statement ([strict-publication.md](strict-publication.md), "Trust and acceptance") |

The aim is that **a restore is detected and refused, never silently accepted**,
and that recovery from a real restore is an explicit, recorded outside-host act.

## Anchor tiers

The anchor is a small record that lives in a **different rollback domain** from
the stores. It holds, for each store instance, how far that store has provably
got. The tiers differ only in where it lives and who could write it.

**Tier A: a separate host-local domain (decided).** The anchor is
stored outside the WSL distribution, on the Windows side. For example, it could
be a private file under the user's local application data, reached through
`/mnt/c`.
- **Detects:** a restore of one store directory, a whole-distribution
  restore, and a VHDX copy. None of these reaches the Windows-side file.
- **Does not detect:**
  - a restore of both domains in which the restored store is at or ahead of
    the restored anchor (for example, anchor and store backups taken at
    different times);
  - a same-uid writer.
- **A Windows-side restore of the anchor alone** can only make the anchor
  *older* than the stores. That is accepted (see "Verification").
- **Cost:** one extra write and sync on drvfs per commit. A torn or corrupt
  anchor refuses every store it covers, so the anchor write needs atomic
  temp-and-rename on drvfs. Its durability and rename semantics need the same
  profile qualification that the [capture benchmark](strict-capture-benchmark.md)
  did for timings.
- **Separate file adapter:** the durable strict store adapters
  ([`lib/strict-storage-filesystem.mjs`](../lib/strict-storage-filesystem.mjs))
  admit ext4 only (F1 in [the filesystem boundary](strict-filesystem-boundary.md)),
  so `9p`/DrvFS, NFS, SMB/CIFS, FUSE and every other type are refused. A Tier A
  Windows-side anchor on DrvFS must use its own dedicated file adapter and must
  never reuse or weaken those store adapters.

**Tier B: a platform monotonic counter.** This is a TPM 2.0 NV counter, or an
equivalent such as an OS-provided monotonic counter, bound into the anchor.
- **Strengths:** a counter value can't be rolled back by restoring files, so
  any restore, coordinated or not, is detected.
- **Availability:** WSL2 has no TPM device by default. On this platform it
  would need a Windows-side helper using the host TPM through TBS, and that
  helper becomes part of the trusted host code. Creating NV counters through
  TBS may need elevated, owner-authorized setup.
- **Against a same-uid writer, a counter alone is not enough:** the writer can
  forge an anchor that names the current counter value with old heads. Tier B
  defends against that only if the anchor is also authenticated by a key the
  writer cannot use, such as a TPM-bound key behind a policy.

**Tier C: an external witness.** The anchor heads are sent to a service the
host doesn't control, or to an append-only remote log. This tier detects
everything short of collusion with that witness. But it needs a network, adds an
availability dependency, and sends project-correlated metadata off the machine.
That conflicts with strict's local-first posture, so this contract lists it only
for completeness.

**Rejected:**
- **An anchor inside the same strict root:** it rolls back with the stores.
- **A human-held code checked by eye at each checkpoint:** too error-prone to
  detect anything. Human confirmation belongs in recovery instead (see below).

## What is anchored

**Identity.** Each anchor entry is keyed by a store **instance ID**, which is
fixed at enrollment and differs between enrollments. The context (`projectId`,
plus `sessionId` where the store has one) is kept alongside it for lookup only.

| Store | Instance ID |
| --- | --- |
| Human authority record | the digest of `initial`, which contains the first epoch's random key and `epochId` |
| Authority record (standalone) | the digest of `initialState`, plus a random enrollment nonce (a new field written at creation) |
| Stop receipt store | the digest of its creation `context`, plus a random enrollment nonce (a new field written at creation) |
| Publication journal | `HMAC(publication-key, "skel/strict-anti-rollback/journal-instance/v1\0" + projectId)`: format-independent, so stable across the format-1-to-2 reseal, and new with each per-project key (the key is created exclusively) |

The standalone authority nonce requires a new record shape. The stop store
creates format-2 records with a fresh nonce and continues to read and write
format-1 records without one. The stop receipt, retirement and writer message
formats are independent of the store record format. Adoption of an old-format
store follows the confirmation flow under "Recovery".

`reviewRoundId` is not part of any identity, because reshape changes it.
Re-enrolling a session under the same context produces a new instance ID, so
the old and new records can't be confused.

**Head.** A head is a point in an **ordered** state space with two components.
For the records and the journal the order is linear. For the stop store it is
componentwise (see below).
- **A prefix:** the count of append-only units and a domain-separated SHA-256
  over exactly those units in canonical form. An extended prefix is later; a
  shorter or different one is not.
- **A small state machine** for the fields that are set once or pass through a
  transient state, compared by its own order rather than folded into the
  digest.

| Store | Prefix units | State component and its order |
| --- | --- | --- |
| Human authority record | `commands` (each command owns at most one core entry and one epoch, so `epochs` and the embedded journal follow from it) | The canonical admission policy must match exactly. `finalOutput`: `(n, unset) < (n, set F) < (m > n, set F)`. Once set, `F` never changes. |
| Authority record | journal entries | none |
| Stop receipt store | receipts, then retirements, as two prefixes | `highestGeneration`, which never decreases; `activeGeneration` is derived from it |
| Publication journal | completed `entries` | `pending`: `(n, none) < (n, pending P) < (n + 1 with entry[n] exactly P, none)`. The anchor binds the digest of the whole canonical `P`, not only its request ID. |
| Publication pointer | none of its own: pinned through the journal, as today | |

After `(n, pending P)`, a later point requires `entry[n]` to be exactly `P` (the
same canonical intent, not only its request ID). Otherwise the two are
incomparable and refuse; that also applies to stores at `n + 1` and beyond.

For the stop store, later means at or after in every component (receipts,
retirements, `highestGeneration`) and strictly after in at least one. Anything
else is incomparable and refuses, including a store that is ahead on receipts
but behind on retirements.

The human record's `current` and the authority's `state` are fully derived by
replay, so the commands or journal prefix covers them.

Pinning the human record's prefix at every open also closes the gap the
round-history contract left open: a rewrite of that record after its intent
completed ([strict-publication.md](strict-publication.md), "Review-round
history") is now detected at the next open, not only while the intent is
pending, within the tier's threat model. A same-uid writer could rewrite the
anchor too (D1).

## Verification

When a store is read, after its existing validation and before anything is
returned, its head is compared with the anchored head of the same instance.
That happens at every read under the store's lock, not only at open: handles
are long-lived, and each command re-reads the record under the lock
(`lib/strict-human-authority-store.mjs`).

| Store compared with its anchor | Result |
| --- | --- |
| The same point | accept |
| A later point: the anchored prefix is a prefix of the store's, and the state component is at or after the anchored one | accept, then roll the anchor forward (an interrupted commit) |
| An earlier point: a shorter prefix, or an earlier state (for example `finalOutput` unset, or `pending` gone, when the anchor has them) | refuse `rollback-detected` |
| Incomparable: the anchored prefix differs, or a different `F` or pending `P` at the same count | refuse `rollback-detected` (a rewritten history, or an old copy that has since diverged) |
| No live entry for an existing instance, and no pending enrollment naming it | refuse `anchor-missing` (this covers a legacy store in its initial shape and an unknown initial instance under a live context) |
| An instance whose anchor entry is retired | refuse `instance-retired` |
| An anchor entry but no store | refuse `store-missing` (this is not a fresh enrollment) |
| No store and no instance ID to look up | refuse `store-missing`. No entry was looked up, so this says nothing about whether one exists |

A different pending `P` at the same count refusing is correct, because a pending
intent is never aborted, only completed.

**Ordering on commit.** The store commit is synced first, then the anchor
update is synced, and only then does the caller get its reply. The anchor
therefore never claims more than a durable store holds. A crash between the two
leaves the store at a later point (accept and roll forward), never an earlier
one. The anchor lock is taken last and held only for the update. The current
lock order is publication, then authority, then version, each taken separately,
and host finalization also takes the stop-store lock. The anchor lock goes
inside all of them.

**Roll-forward on read paths.** Reads such as `matches`, `readFinalCapture` or
`inspect` may now write the anchor. Seeing newer bytes is not enough: a valid
newer record can be visible after its rename but before the directory sync, or
after that sync failed. A roll-forward therefore:
1. pins one store snapshot under the store's own lock and serialization rules;
2. establishes the file and directory durability of that snapshot, through the
   store's existing sync. If the sync fails, it refuses and leaves the store
   under the existing writeback-error quarantine rules, without advancing;
3. takes the anchor lock, re-reads the anchor, and compares again;
4. advances only if the snapshot is still at a later point, so two readers
   rolling forward at once are idempotent.

A read that does not hold the store's lock, such as the stop receipt store's
unlocked finalization reads (`readFinalizationReceipt`,
`readLatestFinalizationEvidence`), verifies but never advances:
- it accepts only the anchored head itself, and refuses an earlier or
  incomparable point as above;
- for a later point it returns its existing null ("retry"), so the caller first
  does a locked, durable roll-forward. Finalization therefore never binds a
  receipt that is visible but not yet durable.

**What a refusal leaves unchanged.** An anchor-verification refusal leaves the
store and anchor bytes unchanged, as every strict refusal does today. That is a
property of the verification step, not of the whole operation: an operation
whose earlier read rolled a durable head forward and which then refuses for an
unrelated reason keeps that roll-forward. That is safe, because the anchor only
ever records a state the store durably reached.

**An older anchor.** In Tier A, a Windows-side restore of the anchor alone makes
it older than the stores, which are then at later points. They are accepted and
the anchor rolls forward. That is safe, because stores only move forward. It is
also why Tier A cannot detect a restore of both domains in which the store is
not behind the anchor.

**Anchor layout.** The anchor is one file per instance inside a private anchor
directory, rather than one file for the host. That limits the blast radius of a
torn write, not lock contention: the current file store takes one fail-fast lock
for the whole directory, so unrelated projects do contend. Retired entries are
kept, bounded, until an outside-host cleanup.

**Offline entry format (sts-8qeh).** The proposed v1 envelope is canonical
UTF-8 JSON, at most 8192 bytes, without a BOM or trailing newline. Its exact
fields are `contextKey`, `format` (`skel/strict-anti-rollback/entry/v1`),
`head` (the existing canonical head text, still limited to 4096 bytes),
`instanceId` (64 lowercase hex characters), and `status` (`live` or
`retired`). The context key is opaque, nonempty Unicode text without NUL.
Do not construct a path from it. The outside host must supply the expected
context, kind and instance independently. Pending enrollment has no entry
status in this format.

`readAnchorEntry` reads a caller-owned, pinned regular file descriptor
under the caller's lock. It leaves the descriptor open. Malformed, oversized
and mismatched entries throw, including retired entries. The reader never
repairs a record or converts an error to a missing entry. This offline code
does not establish the file's identity or implement Windows directory
protection, locks, writes or rollback enforcement.

**File store (unwired).** Each handle is bound by the host to one context and
kind, because the coordinator looks an entry up by instance ID alone. The files
are `entry-<context hash>-<instance ID>` and `pending-<context hash>`, mode 0600
in a 0700 directory. A pending file is canonical JSON with `contextKey`, `format`
(`skel/strict-anti-rollback/pending/v1`), `initialHead`, `instanceId` and `token`.
The directory-wide `.anchor-lock` fails fast and is never expired. A failure
before the rename or unlink leaves the entry unchanged. A later one reports an
unknown outcome. If the writer was only killed or interrupted, the next locked
read can decide from the files, because taking the lock syncs the directory
first. After a real I/O error it can't: a later successful sync or read doesn't
prove that the earlier writeback error was harmless, yet the next read may still
return `accept`. The store doesn't detect or block this. As for the other strict
stores, the host must stop and check storage health before anything uses the
directory again. Retired entries are permanent and nothing bounds or cleans them
up yet.

**Spent pending enrollments.** A surviving pending enrollment could turn a lost
live entry into a fresh enrollment of a store back at its initial head. Two rules
prevent that after any accepted locked read or rolled-forward commit:
- a locked read that accepts or rolls forward an instance with a live entry first
  clears a pending enrollment naming that instance. If the clear fails, the read
  fails. Unlocked reads and refusals leave it alone;
- an enrollment checks, under the anchor lock and before step 2, that nothing
  exists at the store's path. Otherwise it refuses `anchor-missing` and writes
  nothing.

Three limits remain:
- **Entry lost before the next accepting locked read.** With the current two-file
  conversion, a crash before the clear leaves the same state as an interrupted
  enrollment once the entry is lost, so the store resumes at its initial head. No
  later point has been accepted by then.
- **Entry and store both lost.** An ordinary enrollment then looks like a first
  one. If it uses the same instance ID and stops before its own creation, an old
  copy of the store restored at its initial head is accepted, even if a later
  point was accepted before the loss. Standalone authority, stop and human stores
  draw fresh random values when enrolled again, so their old copies refuse. A
  journal's ID is fixed by its project and key. The host enrollment API draws a
  new key each time, but reusing the old key would expose the journal. Whatever
  wires journal enrollment must never reuse a key.
- **A store that appears after the path check.** This stays open until the pending
  enrollment is converted or cancelled, not only until the creation. A store with
  the same instance ID restored at its initial head in that time resumes. A
  restore must therefore not run while an enrollment is pending.

**Enrollment.** An initial-shaped store is not proof of an interrupted
enrollment: the human record and the journal keep their existing initial
formats, so a legacy store, or an unknown instance, can look exactly like one.
Enrollment is therefore authorized from the anchor domain, and starts only if
nothing exists at the store's path:
1. Build the initial record in memory, which fixes its instance ID.
2. Write and sync a **pending enrollment** in the anchor domain with the exact
   context, instance ID, canonical initial head and a fresh creator token.
3. Create the store, using the existing exclusive directory creation, and sync.
4. Under the anchor lock, convert the pending enrollment into the live entry
   at the initial head, but only if the pending entry is still exactly this
   one. Otherwise refuse.

On restart, only the exact candidate named by a pending enrollment resumes:
- a store with that instance ID and exact pending initial head is re-opened under the
  store lock, and the durability of its record, its directory and the
  enrollment parent directory is proved through step 3's sync before step 4
  runs. If that sync fails, the pending entry stays and the open refuses;
- a pending enrollment whose directory exists but holds no valid record (the
  partly created directory the creators deliberately leave) refuses and goes
  to deliberate recovery;
- a pending enrollment with no store directory refuses the next enrollment for
  that context. Only the outside-host operation, run with every writer
  stopped, may cancel it, and the cancellation is recorded. An ordinary
  enrollment never cancels, so a slow creator still between steps 2 and 3
  can't race a second one;
- a store with any other instance ID refuses `anchor-missing`.

A store with no live entry and no matching pending enrollment refuses, however
initial it looks. A pre-anchor store goes through adoption (see "Recovery").

**Instance replacement.** The creators never overwrite: `createAuthorityStore`
and `createHumanAuthorityStore` create their directory exclusively, refuse an
existing one, and leave a partly created directory for deliberate recovery
(`lib/strict-authority-file.mjs`, `lib/strict-authority-store.mjs`,
`lib/strict-human-authority-store.mjs`). Replacement is therefore an explicit
outside-host operation, run with every writer stopped:
1. Under the anchor lock, cancel any stale pending enrollment for the context
   and record the cancellation. Then look up the live anchor entries for the
   context and mark each retired, with its final head, durably. The cancellation
   comes first, because a pending enrollment that outlives the retirement could
   enroll the old instance again if its retired entry were lost. It never reads
   the old record, which may be corrupt. After a crash inside this step, run it
   again.
2. Move the old store directory aside, through the existing deliberate
   cleanup and recovery procedure. The retired tombstone stays.
3. Enroll the new instance through the pending-enrollment steps above, with the
   unchanged exclusive creation.

A restart after step 1 finds the old record refusing `instance-retired`, and
the operation continues from step 2. A restart after step 2 continues with
enrollment, which resumes or cancels its own pending enrollment as above.
Restoring the old record later always refuses `instance-retired`. That refusal
is permanent: a retired instance cannot be re-anchored. The recovery is to
enroll again.

## Recovery

An anchor-verification refusal leaves every store and anchor byte unchanged,
like every other strict refusal. The only way past `rollback-detected`, `anchor-missing` or
`store-missing` is an outside-host **re-anchor**. `instance-retired` is not
re-anchorable (see "Instance replacement"). Three further refusals come from the
mock-only decision tables and are not re-anchorable either: `store-invalid` (the
store's own validation refused, including a partly created directory, which
goes to deliberate recovery), `enrollment-pending` (an enrollment met another
pending enrollment for the context, or its own was cancelled or replaced) and
`context-live` (an ordinary enrollment met a live instance; the path is the
outside-host replacement), and the mock-only coordinator
([`lib/strict-anchor-coordinator.mjs`](../lib/strict-anchor-coordinator.mjs))
adds `store-unsynced` (a roll-forward or resumed enrollment whose durability
proof failed: the anchor is unchanged and the store's writeback-error
quarantine applies). A re-anchor is an operator command run
with every writer stopped. It shows the anchored head and the found head, and
needs the human to confirm in the control window, not the agent's terminal. It
records a re-anchor event:
- the old head, the new head and a timestamp;
- under Tier B, the counter value.

It never deletes the evidence of the mismatch.

**Event log (unwired).** The file store can keep the recovery events in one
`events` file per anchor directory. It is opt-in. The host creates it once with
`createAnchorEventLog` and a random ID that it has already stored outside the
directory, and opens the store with the same ID. A missing, damaged or recreated
log then refuses, and recovery changes nothing. Ordinary reads don't use the log.
Every created log needs a new random ID. A log recreated under an old ID is
accepted as an empty one, and the lost events go unnoticed.
- **Order.** Each event is synced and read back before the write it describes. It
  therefore says that the write was about to happen, not that it did.
- **Re-runs.** A re-run after a crash may record an event again. Both are kept,
  and the reader marks the later one `repeats` when it equals the context's
  previous event except for its time. That means the earlier attempt may not have
  finished. A later re-anchor between the same two heads, with no other event in
  between, is marked the same way. It is only a hint, and an operator display
  must not call the event a duplicate.
- **Format.** A SHA-256 line, then canonical JSON
  (`skel/strict-anti-rollback/events/v1`). The whole file is replaced for each
  event, so a partial write leaves the old log or the new one.
- **Size.** At most 4 MiB, and nothing rotates or trims it. Before it changes
  anything, an operation checks that all of its events fit, and refuses if they
  don't. A re-run after a crash needs room to record its unfinished event again.
  A re-anchor also checks the log before it asks the human to confirm.
- **Limits.** The digest detects damage, not forgery. An older complete copy of
  the same log is accepted, so a restore of the anchor directory also loses the
  later events without a refusal. The I/O error rule for the file store applies
  here too.

**Adoption.** A store created before anchoring existed has no entry, so it opens
as `anchor-missing`. Adopting it is a first re-anchor, under the same operator
command and human confirmation, recorded as an adoption event. That adoption
also migrates the store to the nonce-carrying format, where the store has one. Until adoption,
the store refuses; it is never silently anchored at whatever state it is in.


Re-anchoring accepts that request IDs or generations after the restored point
may be reused, so the copy must say so plainly. `skel status` would show a
refusing anchor through the existing `authority-refusing` evidence reason
(`lib/strict-status.mjs`) once a verifier emits it. Who emits it is open (see
[strict-decision-page.md](strict-decision-page.md)). The journal and stop-store
refusals use the same reason, and the operator detail names the store and the
code (`rollback-detected`, `anchor-missing`, `instance-retired` or
`store-missing`).

## Acceptance vectors

Each runs against an offline fixture with an injected anchor location. Every
anchor-verification refusal leaves the store and anchor bytes unchanged.

1. An authority record restored to a shorter journal refuses `rollback-detected`.
2. A same-length authority record with a rewritten earlier entry refuses
   `rollback-detected`.
3. A crash after the store commit but before the anchor update, for an
   ordinary command: reopen accepts, rolls the anchor forward, and an exact
   retry returns the recorded result.
4. The same crash for recording a human `finalOutput`, which adds no command:
   it rolls forward.
5. The same crash for a journal `begin` (a pending intent set), and for
   `complete` (the pending intent becomes entry `n`): each rolls forward.
6. An old copy restored and then advanced past the anchored count refuses (the
   prefix differs).
7. A publication journal restored to an older, validly HMAC-sealed snapshot
   refuses. This closes the "whole authenticated snapshot" limit.
8. A journal restored to before `begin` (its pending intent gone) refuses. A
   different pending intent at the same count refuses.
9. A pointer restored alone refuses, as it does today. A pointer and journal
   restored together refuse through the journal's anchor.
10. A human record restored to before `finalOutput` was recorded refuses, and so
    does one carrying a different `finalOutput`.
11. A human record rewritten after its publication intent completed refuses at
    the next open.
12. A stop store whose `highestGeneration` was rolled back refuses, so a used
    generation is never reissued.
13. An anchor that is missing while the stores exist refuses `anchor-missing`.
    Re-anchoring needs the operator command plus the human's confirmation and
    records the event.
14. An anchor entry whose store directory is missing refuses `store-missing`.
15. An anchor restored alone to an older state is accepted with the anchor
    rolled forward, and the stores are unchanged.
16. A store at its initial head whose instance ID matches a pending enrollment
    resumes to a live entry after its durability is proved. If that sync
    fails, the pending entry stays, the open refuses, and no live entry is
    created. One step beyond that with no live entry refuses.
17. Replacement under the same context retires the old entry, moves the old
    directory aside and enrolls a new instance. The new record opens, and the
    old record, if restored, refuses `instance-retired`. The same holds for the
    standalone authority record. Neither creator ever overwrites an existing
    directory.
18. Two projects, or two sessions of one project, have independent entries.
    Rolling back one does not affect the other.
19. Two openers rolling the same instance forward at once leave one advanced,
    consistent anchor entry.
20. A corrupt, oversized or non-canonical anchor entry refuses and is not
    rewritten.
21. A missing capture or output blob still refuses through the existing
    reference checks, unchanged by the anchor.
22. Status reports a refusing anchor through `authority-refusing`, with the store
    and code in the operator detail.
23. A journal enrolled under format 1 and resealed as format 2 keeps its
    instance ID and opens.
24. A journal anchored at `(n, pending P)` refuses a store at `n + 1` whose
    `entry[n]` differs from `P`, even with the same request ID.
25. A stop store ahead on receipts but behind on retirements refuses as
    incomparable.
26. A pre-anchor store refuses `anchor-missing` until it is adopted through the
    confirmed re-anchor. After adoption it opens and records the adoption
    event. A retired instance cannot be re-anchored.
27. A legacy store in its initial shape, with no entry and no pending
    enrollment, refuses `anchor-missing` instead of being enrolled.
28. An unknown initial-shaped instance under a context with a live entry
    refuses `anchor-missing`.
29. A restart after each replacement step (after retirement, after the old
    directory moved aside, after the new store was created, after the new live
    entry), including a restart with a stale pending enrollment for the
    context, ends in either the completed replacement or a refusal, never in
    the old instance accepted.
30. A newer record that is readable but whose directory sync fails is not
    rolled forward. The read refuses under the writeback-error quarantine and
    the anchor is unchanged.
31. A read racing a write on the same store either sees the old durable point or
    rolls forward to the new durable one, never to an unsynced state.
32. An operation whose first read rolled a head forward and which then refuses
    for an unrelated reason keeps the roll-forward, and the anchor matches a
    durable store state.
33. A command on a long-lived handle re-verifies under the lock. A store
    restored behind the anchor while the handle is open refuses at the next
    command.
34. A slow creator stalled between writing its pending enrollment and creating
    its directory: a second enrollment for the context refuses instead of
    cancelling. If the outside-host operation cancels the stalled pending, the
    stalled creator's step 4 refuses under the anchor lock, and its directory
    opens as `anchor-missing`. No outcome accepts the wrong instance.
35. A pending enrollment whose directory exists but holds no valid record
    refuses and is not cancelled.
36. An unlocked finalization read that finds a later receipt which is not yet
    durable returns null, and the anchor is unchanged.
37. If D3 chooses checkpoint-only anchoring: a restore to a point after the last
    checkpoint is accepted, a restore to before it refuses, and that limit is
    recorded.

## Decisions

Mitch's approval was conditional on agent alignment, reached 2026-12-11 on the board (thread t-9a9d3ae3).

D1-D4 are decided (agent-aligned, Mitch-approved 2026-12-11). Claude, Codex and Gemini agreed them on the board
thread t-9a9d3ae3. **None of them is implemented.** The anchor is still mock-only and wired into nothing,
and strict stays `unverified`.

- **D1, the threat tier: Tier A.**
  Status: decided (agent-aligned, Mitch-approved 2026-12-11). Tier A gives the Windows side and
  the WSL distribution independent rollback domains. A coordinated restore of
  both domains and a hostile same-uid host writer stay outside Tier A (see
  "Does not detect" and "Out of scope"). The design stays written so that a
  Tier B counter can be bound in later without changing the store heads.
- **D2, the Tier A anchor location: a Windows-side private file.**
  Status: decided (agent-aligned, Mitch-approved 2026-12-11).
  It survives every distribution-level restore. Its drvfs durability is a
  named limit, not a claim ([strict-filesystem-boundary.md](strict-filesystem-boundary.md), F6).
- **D3, the commit cost: anchor on every commit, conditionally.**
  Status: decided (agent-aligned, Mitch-approved 2026-12-11).
  Per-commit anchoring applies **only if the measured tail latency of the
  synced drvfs anchor write meets the X8 threshold on the supported target.**
  The [accepted limits](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7683996515)
  are **100 ms p99 added per protected operation** and **250 ms p95 from
  trusted submit to durable acknowledgment**, both inclusive. X8 remains
  unverified. The bead sts-d40r timings (one box:
  p50 7.4-17.3 ms, p99 36-70 ms, max 18-145 ms) are input, not the qualifying
  measurement.
- **D4, re-anchor confirmation: a typed code plus the control window.**
  Status: decided (agent-aligned, Mitch-approved 2026-12-11). The control window alone isn't enough. Re-anchoring also needs a
  typed code, as in the human command protocol
  ([strict-human-authority.md](strict-human-authority.md)).

## X8 timing protocol

Freeze the code, host, runtime, client, filesystem and dataset before collection.
Report every batch and rerun separately. Split approve, reshape, recapture and
end by workload (1 or 32 files) and load (idle or one competing CPU worker).
Every declared combination needs at least 1,000 complete pairs. Alternate the
order and rank the signed protected-minus-baseline differences. Measure absolute
submit latency on the submitter's monotonic clock through the correlated reply
after all durable barriers. Exclude human dwell and rendering.

Use the [one-sided 95% upper bounds](https://github.com/mitchjablonski/skeleton-skills/issues/75#issuecomment-7684191615)
for the two comparisons, without rounding. For this fixed design of 1,000
independent, identically distributed trials per stratum, use the 996th added
duration and 962nd submit duration. These are the smallest ranks k for which
P(Binomial(1000, p) < k) reaches 0.95 at p = 0.99 and 0.95 respectively.
Show nearest-rank estimates (990 and 950) alongside. Coverage is per metric,
not simultaneous. Other sample sizes require their own ranks. Document the
sampling justification before collection. Adjacent operations on a shared
host can be correlated. The diagnostic never declares independent sampling.
Report control replies separately. Each reply over 1 s is a timeout.
Both limits must hold in every stratum. A refusal, timeout, failed operation,
missing or mismatched data or uncertain cleanup makes a batch inconclusive.

The Linux fixture measures the cost of an **extra local pointer commit** on
disposable ext4. Both arms use identical records and the store lock, replacement,
file and directory syncs. Only the second arm repeats that transaction in another
private directory. It cannot qualify X8. The real Windows anchor, supported
target, trusted submit path and control measurements are still required.

From a clean checkout, supply a private ext4 scratch parent and an external
deadline because a synchronous filesystem operation can stall. For example,

```sh
timeout -k 5s 120s node test/live/strict-anchor-cost.mjs \
  --parent "$scratch" --revision "$(git rev-parse HEAD)" --pairs 2
```

The revision is caller-declared. Retain the JSON and exit status. On timeout
or missing output, record an incomplete batch with unknown cleanup and retain
the scratch parent for inspection. A successful exit only means data collection
and cleanup finished. No latency threshold runs in CI.

## Out of scope

- An implementation beyond the mock-only core and the unwired ext4 file store.
- Host compromise.
- Under Tier A, a restore of both domains in which the store is not behind the
  anchor.
- Power-loss qualification of drvfs.
- Authenticating the stores' contents against a hostile same-uid writer.
  That is D1 and needs at least Tier B plus keys held outside the stores.
- Chaining histories across sessions, which is already out of scope in
  [strict-publication.md](strict-publication.md).
