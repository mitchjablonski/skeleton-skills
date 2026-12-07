# Strict anti-rollback anchor (X11, proposal)

Status: **design proposal for review, with no implementation.** This is the
X11 row of [strict-verification-matrix.md](strict-verification-matrix.md). It
writes down what every strict store doc already says is missing. For example,
[strict-authority.md](strict-authority.md) ("rollback-capable
storage/recovery additionally needs a monotonic generation outside this
record") and [strict-publication.md](strict-publication.md) ("antirollback
needs an independent monotonic trusted anchor") both say so. Nothing here
changes a store, and strict remains unverified.

## The gap

Every strict store is consistency-checked, and most of them only ever grow. But
nothing outside a store remembers how far it got, so restoring an older valid
copy is indistinguishable from never having moved on.

| Store | What makes it grow today | Integrity today | Pinned from outside |
| --- | --- | --- | --- |
| Authority record (`authority.json`) | `state.revision`; an append-only journal of up to 1024 entries | replay consistency only | only through the human record |
| Human authority record (`human-authority.json`) | append-only `commands` and `epochs`; write-once `finalOutput` | none (the epoch keys are stored in it) | `roundHistoryVersion` in a journal intent, re-checked only while that intent is pending |
| Stop receipt store (`stop-evidence.json`) | `highestGeneration + 1`; contiguous receipt and retirement sequences | unkeyed per-item digests (corruption only) | `stopEvidenceVersion` reaches the completion record; `highestGeneration` is not pinned |
| Publication journal | append-only `entries` of up to 1024; one `pending` | HMAC with `publication-key`, held **in the same directory** | nothing |
| Publication pointer (`current.json`) | `sequence` is previous + 1 | none; cross-checked against the journal | the journal |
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

**Tier A: a separate host-local domain (proposed default).** The anchor is
stored outside the WSL distribution, on the Windows side. For example, it could
be a private file under the user's local application data, reached through
`/mnt/c`.
- **Detects:** a restore of one store directory, a whole-distribution
  restore, and a VHDX copy. None of these reaches the Windows-side file.
- **Does not detect:**
  - a coordinated restore of both domains to the same moment;
  - a Windows-side restore of the anchor alone, which can only make the
    anchor *older* than the stores (see "Verification");
  - a same-uid writer.
- **Cost:** one extra write and sync on drvfs per commit. The `/mnt/c`
  durability and rename semantics need the same profile qualification that the
  [capture benchmark](strict-capture-benchmark.md) did for timings.

**Tier B: a platform monotonic counter.** This is a TPM 2.0 NV counter, or an
equivalent such as an OS-provided monotonic counter, bound into the anchor.
- **Strengths:** a counter value can't be rolled back by restoring files, so
  even a coordinated restore of both domains is detected.
- **Availability:** WSL2 has no TPM device by default. On this platform it
  would need a Windows-side helper using the host TPM through TBS, and that
  helper becomes part of the trusted host code.
- **What a same-uid process can still do:** advance the counter, which denies
  service but does not roll anything back. It cannot move the counter backwards.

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

For each store instance the anchor keeps a **head**, a pair `(length,
prefixDigest)`:
- `length` counts the store's append-only units;
- `prefixDigest` is a domain-separated SHA-256 over the canonical encoding of
  exactly those first `length` units, plus any write-once fields already set.

| Store | Units counted in `length` | Also bound into the digest |
| --- | --- | --- |
| Authority record | journal entries | `initialState`; `protocolVersion` |
| Human authority record | `commands`, `epochs` and the embedded authority journal (three counts) | `context`, `policy`, `initial`; `finalOutput` once present |
| Stop receipt store | receipts and retirements (two counts); `highestGeneration` | `context` |
| Publication journal | completed `entries` | `projectId`; the `pending` intent's request ID while one exists |
| Publication pointer | none of its own: pinned through the journal as today | |

**Prefix, not snapshot.** A store may legitimately be *ahead* of its anchor,
for instance after a crash between the store commit and the anchor update, but
never behind it and never different within the anchored prefix. Each store is
identified by kind plus its existing context: `projectId`, plus `sessionId` and
`reviewRoundId` where the store has them. One anchor serves all projects on the
host.

## Verification

When a store is opened, after its existing validation and before anything is
returned, the store's head is checked against the anchor.

| Store compared with its anchor | Result |
| --- | --- |
| Same length, same digest | accept |
| Longer, and the first `length` units hash to the anchored digest | accept, then roll the anchor forward (an interrupted commit) |
| Shorter | refuse `rollback-detected` |
| Same or longer, but the anchored prefix differs | refuse `rollback-detected` (a rewritten history, or an old copy that has since diverged) |
| No anchor entry for an existing store | refuse `anchor-missing` |
| Anchor entry but no store | refuse `store-missing` (this is not a fresh enrollment) |

**Ordering on commit.** The store commit is synced first, then the anchor
update is synced, and only then does the caller get its reply. The anchor
therefore never claims more than a durable store holds, and a crash between the
two leaves the store ahead (accept and roll forward), never behind. The anchor
lock is taken last and held only for the update. The current lock order is
publication, then authority, then version, each taken separately; the anchor
lock goes inside all of them.

**An older anchor.** In Tier A, a Windows-side restore of the anchor alone makes
it older than the stores, which then look ahead. They are accepted and the
anchor rolls forward. That is safe: the stores did not roll back. It is also the
reason Tier A cannot detect a coordinated restore of both domains to the same
moment.

**Enrollment.** Creating a store creates its anchor entry at the store's
initial head, in the same ordering. A crash between them leaves a store with
only its enrollment state and no entry. That one shape is accepted as resumable
enrollment; anything beyond the initial head without an entry refuses.

**Session replacement.** Re-enrolling a session currently overwrites the human
record (`createHumanAuthorityStore`). The old session's anchor entry is marked
retired, with its final head, before the new record is written. Restoring the
old record afterwards refuses, because its context names a retired entry.

## Recovery

A refusal leaves every store and anchor byte unchanged, like every other strict
refusal. The only way past `rollback-detected`, `anchor-missing` or
`store-missing` is an outside-host **re-anchor**. That is an operator command run
with every writer stopped. It shows the anchored head and the found head, and
needs the human to confirm in the control window, not the agent's terminal. It
records a re-anchor event:
- the old head, the new head and a timestamp;
- under Tier B, the counter value.

It never deletes the evidence of the mismatch.

Re-anchoring accepts that request IDs or generations after the restored point
may be reused, so the copy must say so plainly. `skel status`
(`lib/strict-status.mjs`, [strict-operator-guide.md](strict-operator-guide.md))
reports a refusing anchor as `authority-refusing`, never as an ended or
clean session.

## Acceptance vectors

Each runs against an offline fixture with an injected anchor location. Every
refusal leaves the store and anchor bytes unchanged.

1. An authority record restored to a shorter journal refuses `rollback-detected`.
2. A same-length authority record with a rewritten earlier entry refuses
   `rollback-detected`.
3. A crash after the store commit but before the anchor update: reopen accepts,
   rolls the anchor forward, and an exact retry returns the recorded result.
4. An old copy restored and then advanced past the anchored length refuses (the
   prefix differs).
5. A publication journal restored to an older, validly HMAC-sealed snapshot
   refuses. This closes the "whole authenticated snapshot" limit.
6. A human record restored to before `finalOutput` was recorded refuses.
7. A stop store whose `highestGeneration` was rolled back refuses, so a used
   generation is never reissued.
8. An anchor file that is missing while the stores exist refuses
   `anchor-missing`. Re-anchoring needs the operator command plus the human's
   confirmation and records the event.
9. An anchor entry whose store directory is missing refuses `store-missing`.
10. An anchor restored alone to an older state is accepted with the anchor
    rolled forward, and the stores are unchanged.
11. A store holding only its enrollment state with no entry is accepted as
    resumable enrollment. One step beyond that with no entry refuses.
12. After a session is replaced, restoring the old human record refuses
    because its entry is retired.
13. Two projects, or two sessions of one project, have independent entries.
    Rolling back one does not affect the other.
14. A corrupt, oversized or non-canonical anchor file refuses and is not
    rewritten.
15. A missing capture or output blob still refuses through the existing
    reference checks, unchanged by the anchor.

## Open decisions (Mitch)

- **D1, the threat tier.** Tier A detects restores but not a same-uid writer;
  tiers B and C go further at the cost of a trusted Windows helper or a network
  witness. *Proposed:* Tier A now, written so that a Tier B counter can be bound
  in later without changing the store heads.
- **D2, the anchor location for Tier A.** A Windows-side private file, a second
  WSL distribution, or another physical volume. *Proposed:* Windows-side, which
  survives every distribution-level restore.
- **D3, the commit cost.** One extra synced drvfs write per commit. It needs
  measuring before adoption, and it decides whether the anchor updates on every
  commit or only at checkpoints (approve, reshape, finalize, publish). Updating
  only at checkpoints would weaken vectors 1, 2 and 7 to "detected from the
  last checkpoint onwards".
- **D4, re-anchor confirmation.** Whether the control window is enough, or
  re-anchoring also needs a typed code like the human command protocol
  ([strict-human-authority.md](strict-human-authority.md)).

## Out of scope

- An implementation.
- Host compromise.
- A coordinated restore of both domains under Tier A.
- Power-loss qualification of drvfs.
- Authenticating the stores' contents against a hostile same-uid writer.
  That is D1 and needs at least Tier B plus keys held outside the stores.
- Chaining histories across sessions, which is already out of scope in
  [strict-publication.md](strict-publication.md).
