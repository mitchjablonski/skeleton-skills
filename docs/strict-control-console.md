# Control-window console logic (#77, H3 proposal)

Status: **disabled prototype.** `lib/strict-control-console.mjs`
is the text layer of the launcher control window from
[strict-human-channel.md](strict-human-channel.md). It turns one typed line
into fixed-copy output lines, against an injected authority.

`lib/strict-control-session.mjs` combines the parser and console for one
generation. Both the live test worker and the unattached launcher console use
it. A new session generates random request IDs by default. The fixture keeps
its own fixed test ID.

The launcher console fixes its command set from its initial authority state
before opening terminal input. A skeleton gets only approval, recapture,
retry, status and help. Close the terminal to leave without approving. A
changed recapture requires running the approval step again to see the new
review. Recapture cannot reset the attempt limit. The operator must handle
lockout outside this run. A later state change never enables `end` or
`reshape` on that same console. The authority must enforce this restriction
independently before the launcher is attached.

Terminal commands and launch observations share one private channel.
The host supplies a 32-byte challenge after EOF and owns the synchronous
report and terminal writers. Each observation reads fresh state in order.
The session refuses a batch of submitted lines and refuses a decision
submitted while another command is pending. At most 16 operations can be
outstanding. Overflow or a failed writer stops the session. Hangup discards
queued work and suppresses late writes. An already sent decision can still
commit. None of these checks proves when the operator typed buffered input.

What it doesn't own (#75/#76, Codex):

- the control process;
- its PTY and raw mode, and isolation from `TIOCSTI`;
- the round key and code derivation and verification;
- the attempt caps;
- the journal.

Strict stays disabled.

## Authority interface (proposal)

This is the interface of a **new private authority adapter** bound to one
project and session. It is not the raw V2 `submit`: the V2 Intent rejects an
extra `code` field. The adapter needs its own command ledger with a canonical
normalized code, private immutable project/session context, a journal-first
same-ID lookup and serialized verify plus exact-state CAS. Recapture must work
on a host-owned quiescent capture. A retry is never rebuilt from the current
state. All of that belongs to Codex (#76).

Every reply echoes the request's `requestId`. A reply without it, or with
another id, is malformed and the outcome is unknown. Replies are read as own
data properties only, so a getter or a proxy trap is also malformed.

```js
verifyAndCommit({ action, code, requestId }) ->
  { kind: "committed", requestId, action, revision, reviewVersion, captureVersion, at }   // at: UTC ISO
  { kind: "mismatch", requestId, revision, reviewVersion, captureVersion, attemptsLeft }
  { kind: "locked", requestId, unlock: "recapture" | "new-session" }
  { kind: "refused", requestId, reason: "capture-failed" } // approve only
  { kind: "rejected", requestId, code }                  // STRICT_REJECTIONS
  { kind: "journal-full", requestId }                    // R4: no new requests
  { kind: "record-unreadable", requestId }               // R3: outcome unknown, retry won't help
  { kind: "unavailable", requestId }                     // or a throw: outcome unknown
recapture({ requestId }) ->
  { kind: "recaptured", requestId, changed, revision, reviewVersion, captureVersion }
  { kind: "refused", requestId, reason: "fill-phase" | "locked" | "capture-failed" }
  (plus rejected / journal-full / record-unreadable / unavailable as above)
endSession({ requestId }) -> { kind: "admissions-revoked", requestId, at }   // closes new decisions only
state() -> { phase, revision, reviewVersion, captureVersion, admissions? }   // admissions: "live" | "revoked"
```

**Capture failure.** A pinned skeleton can return `capture-failed` if reading
the project throws before capture publication. The authority must first check
for replay and validate the stored capture. It then has to sync the record and
release the lock successfully. A fresh refusal leaves the request unrecorded
and the selection unchanged. Check the files before trying again. A refusal on
a resend leaves the earlier outcome unknown. Storage errors and lost replies
also remain unknown.

**Order of checks.** The authority looks up an exact same-ID retry in its
journal **before** checking the lock, the attempt cap, the current code or
the revision. So a resend gets its original answer, and a `mismatch` or
`locked` reply to a resend should never happen. If one does arrive, the
console keeps the request and says the outcome is still unknown.

**Request ids.** The launcher's `newRequestId` must return a unique id from a
CSPRNG. The console doesn't detect reuse. If the factory throws or returns an
invalid id, nothing is sent, and a pending retry is never abandoned. The
replacement id is generated before `recapture` or `end` clears the kept
request.

## Rules (enforced by `test/strict-control-console.test.mjs`)

- **One request in flight.** While one is pending, every command except
  `status` and `help` is refused, so replies can't race.
- **Input.**
  - One line of printable ASCII, at most 200 characters.
  - Line breaks, ESC, C1, DEL and non-ASCII characters refuse the whole line.
  - A refused line also cancels any pending yes/no question.
  - The launcher strips bracketed-paste markers before calling.
  - Codes are Crockford-normalized.
- **Commands.**
  - `approve <code>` and `reshape <code>` send at once with a fresh id.
  - `retry`, `recapture` and `end` each need `yes` on its own line. Anything
    else cancels, and extra words after these commands are refused.
  - `status` and `help`.
- **Kept requests.** A throw, `unavailable`, `record-unreadable`, or a
  malformed or mismatched reply keeps the request with its id and code.
  - While a request is kept, a new code is refused. `retry` resends the same
    id and code.
  - On a resend, some answers can't settle the original:
    - `unauthorized-channel`, `session-ended` and `request-reused`;
    - `mismatch`, `locked` and `journal-full`.

    These keep the request, with the copy "outcome is still unknown".
  - A resend that again gets no usable answer (a throw or `unavailable`)
    keeps the request too. Its copy says retrying may not help while the
    storage is locked, as when a held authority lock refuses every request.
    It offers one more `retry`, because a resend can also miss transiently,
    or stopping the session and reporting it. It says never to type the code
    again (sts-qe9v). The first-send copy also says not to type the code
    again.
  - `stale-review`, `revision-conflict` and `invalid-transition` are checked
    after the journal lookup. So even on a resend they mean the request was
    never recorded, and they clear it.
  - Only a commit, a definitive first-send refusal, `recapture` or `end`
    clears a kept request. `recapture` and `end` warn first.
- **First-send refusals.** They say "this request made no change". Decision
  copy and recapture copy are separate.
- **Mismatch.** The copy is generic. It shows the current prefixes, the
  revision and the attempts left. It never echoes the code and has no history
  oracle.
- **End.** `end` asks the authority to close new decision admission. The
  reply, `admissions-revoked`, closes decisions only: it doesn't stop the
  agent or prove any process exited. The launcher's own stop does that, and
  no console line says the session or its processes ended.
  - **When the launcher stops the agent.** The launcher console passes `onEnd` to
    `createControlSession`, which sets `stopsAgent` here. The session calls `onEnd` once, after
    `admissions-revoked`, and the launcher then stops the agent. In this mode both `end`
    questions say that the agent will be stopped. The answer says only that the launcher was
    asked to. Without `onEnd`, the first question says that `end` doesn't stop the agent.
  - Once `end` is confirmed, the console refuses every command except `end`,
    `status` and `help` until `admissions-revoked` arrives. It stays that way
    while the outcome is unknown, and each further `end` resends the same
    request (same id), so the journal returns the original answer.
  - A `journal-full` reply to `end` is definitive. The console says to stop
    the session from the launcher, instead of asking for `end` again.
  - After revocation, only `status` and `help` work. `status` shows
    `admissions: revoked`.
- **Prompts.** Any other command cancels a pending yes/no question,
  including `status`, `help` and a refused line.
- **Resend mismatch and lock.** Under journal-first lookup, these would
  prove nothing was recorded. The console keeps the request anyway, so a
  misordered authority can't make it lose an unknown outcome. Each further
  retry may spend an attempt.
- **Output.**
  - Output is only fixed copy, validated 12-hex prefixes, integers and a
    validated UTC timestamp. The echo comes from the committed reply.
  - Raw input and authority-supplied text never appear in it.
