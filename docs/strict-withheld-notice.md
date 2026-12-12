# Idle-time withheld-output notice: design note

Status: evaluation only. Nothing here is built. Strict stays `unverified`.
Refs #78 (N6), [the N6 checkpoint](https://github.com/mitchjablonski/skeleton-skills/issues/78#issuecomment-7501651531)
and #426 (terminal-emulator fixture, open). #426's fixture doc has its own
[idle-time notice evaluation](https://github.com/mitchjablonski/skeleton-skills/blob/claude/n6-emulator-fixture/docs/strict-terminal-emulator-fixture.md#idle-time-notice-evaluation)
(`docs/strict-terminal-emulator-fixture.md` once #426 lands). It reaches the
same recommendation with the same quiet period and threshold. This note is
the fuller analysis; once both land, that section should link here so there is
one source of truth.

N6 acceptance asks for an idle-time notice to be evaluated separately from
the end-of-driver report. This note does that. It covers what a notice would
say, when it would fire, what it must not leak, how it meets the #426
fixture, and what tests it would need. It ends with a recommendation.

## What exists today

- The host filter (`lib/strict-pty-output.mjs`) keeps fixed-size parser
  state and never buffers a pending control string. `withheld()` returns
  `null` or `{ kind, bytes }` ([strict-pty-output.md](strict-pty-output.md#withheld-output)).
- The relay's filter child (`test/live/strict-agent-relay-filter.mjs`) answers
  two requests: a length-prefixed text request, and one zero-length request
  that finishes the parser and returns a 9-byte `{ kind, count }` record. Once
  finished, the child exits.
- At the end of each generation, the relay calls `finish()` and writes one
  `"<generation> <kind> <count>\n"` line to fd 3, a host-only pipe
  (`report_withheld` in `test/live/strict-real-seat-restart.py`).
- The launcher buffers fd 3 up to `WITHHELD_REPORT_LIMIT` (64 bytes). After
  the driver exits, it renders at most one line per generation, in order,
  in its own controls. The function is `renderWithheldReports` in
  `test/live/strict-real-seat-contained.mjs`. A malformed buffer renders
  nothing.
- During the run, the controls show the restart prompts and the question
  "Did the separate agent pane show its expected reply?". The relay checks
  the reply independently (`require_reply`). The expected reply and the final
  result decide the witness. The advisory decides nothing.

The gap is narrow. While the run is live, an unterminated OSC can swallow the
expected reply, and the operator sees only a quiet pane. The report that
explains this arrives after the driver stops.

## What a notice would say

It would be one fixed ASCII line, built by the launcher from validated
fields, and shown only in the launcher controls:

```
Agent pane output for worker 1 has been held back inside an OSC string for at least 2 seconds. The pane may be missing text. If you have not seen the expected reply, answer no.
```

- The variable fields are the generation (`1` or `2`) and the kind, which
  comes from the existing seven-value enum. There is **no byte count**. The
  end-of-driver report keeps its exact count, unchanged.
- The last sentence matters most. Without it, a notice can read as an excuse
  for a missing reply ("the reply was probably just hidden"). That nudges
  the operator toward a wrong `yes`. The notice must point toward the safe
  answer.
- It never appears in pane text. Agent output can imitate any line in the
  pane, so the line carries no authority there. Only the launcher-owned
  window gives it authority (N8). This is the rule the end-of-driver
  advisory already follows.

## When it fires

The relay owns the timer, because only the relay sees PTY reads. It checks
at most once per quiet period and fires at most once per generation:

1. **Quiet period.** The check runs only after the filter has emitted no
   character for Q = 2 s, measured from the last `push()` that returned
   text. Continuous hidden traffic doesn't reset Q, because only emitted text
   resets it. This matches the `bytes` rule in the filter.
2. **Threshold.** It fires only if the filter is pending inside a string
   (OSC, DCS, APC, PM or SOS), or inside CSI or escape with at least 64
   withheld bytes. A CSI split across reads is normal for a moment, and a
   real CSI is far shorter than 64 bytes. A pending CSI with fewer bytes
   never fires, however long it lasts.
3. **Latch.** After it fires, nothing more is sent for that generation. A
   new generation resets the latch. At most two idle notices appear per run.
4. **Placement.** The launcher holds a received notice until the controls
   are between lines. If a prompt is waiting for input, it prints the notice
   and then repeats the waiting question, so the two never interleave on one
   line.

The relay needs a new filter request to read state without finishing:
`peek`, for example a reserved length `0xFFFF` (text requests over 8192 bytes
are refused today, so the value is free). It returns the kind and one bit,
"threshold met", which the filter child evaluates: set for a pending string
of any length, or for a pending CSI or escape with at least 64 withheld
bytes. The relay needs that bit, because it can't apply a byte threshold to a
count it never sees. A count never leaves the filter child on this path. A
peek must not change parser state, must not close the instance, and must be
refused after `finish`. The relay sends it only from its idle timeout, never
between a PTY read and the matching `push()`. If the PTY becomes readable
while a peek is in flight, that read waits at most one peek round-trip,
bounded by the filter deadline.

The report pipe needs a second record kind, `"<generation> idle <kind>\n"`.
The renderer allows at most one idle record per generation, before that
generation's end record. That means up to four lines, so the renderer's
current two-line cap (`lines.length > 2` renders nothing) has to change too.
`WITHHELD_REPORT_LIMIT` must grow: two end records
take up to 52 bytes and two idle records 28 more, which overflows 64. With
the current limit the launcher would drop the whole buffer, including the
end reports. A limit of 128 fits both. The launcher would also have to read
fd 3 while the run is live. Today it only buffers fd 3 and renders after exit.

## Leaks and side channels

**The withheld bytes.** They can't leak through the notice. The filter keeps
no copy of a pending string, so neither this notice nor any later "show me
what was hidden" feature could reveal the content. The design should keep it
that way and never add such a buffer. The idle record carries an enum index
and a generation, both validated by the host. It carries no agent bytes.

**The count.** It is an agent-chosen integer of up to 53 bits, shown in the
trusted window. The end report already allows this once per generation. The
idle notice should not widen it, so it shows no count. This removes the
chance that an agent makes the controls display a number that resembles a
code, a version or an instruction.

**Agent to operator, through timing.** The agent decides when sequences
open, so it decides whether and roughly when a notice fires. With the latch
and the fixed text, that is at most one event per generation. Each event
carries a 3-bit kind and coarse timing. The agent already has a much wider
channel to the operator, the plain-text pane itself, so the notice adds no
useful bandwidth. The real risk is authority. A notice timed to land beside
a prompt could steer the answer. The placement rule and the "answer no"
sentence address this, and the worst case of a well-timed notice is a
refusal, which is the safe direction.

**Operator to agent.** The agent can't observe the controls window. A peek
starts only when the PTY is idle, and a read that becomes ready during it
waits at most one bounded round-trip. The agent can't see a delay that small
without filling the PTY buffer. Even if it could, it learns nothing it didn't
already know: it chose its own output.

**Interleaved text defeats it.** Emitted text resets both Q and the
withheld count. An agent can hide the expected reply inside closed strings
while emitting a visible byte more often than every Q (OSC ... BEL, `.`,
OSC ... BEL, ...). The notice then never fires while the reply is swallowed.
This is a coverage gap, not a leak, and no quiet-period design closes it: the
notice only covers an agent that goes quiet inside a sequence. It is one more
reason not to build it.

**False assurance.** No notice doesn't mean a complete transcript. Bytes
dropped as plain text (CR, tabs, non-ASCII) aren't counted, and a stray C1
introducer near EOF may end the run before Q elapses. The existing guidance
stands: a missing notice leaves completeness unverified. The operator guide
would need to say this about the idle notice too.

## The terminal-emulator fixture (#426)

#426 renders, one window at a time in a private Xvfb with xterm:

- the relay pane;
- the raw pane;
- an unfiltered positive control;
- an `advisory` window that passes the real `finish()` result through the
  real `report_withheld` and `renderWithheldReports`.

An idle notice affects it in three ways:

- **Rendering.** If the notice stays plain ASCII, it is one more line in the
  `advisory` window. The existing checks apply unchanged: the screen dump
  matches the expected text, the title, icon, clipboard and urgency are
  unchanged, and the xterm log is printable ASCII only. Per-emulator N6
  acceptance gains one line to read, and nothing emulator-specific.
- **Never in a pane.** The hostile stream would need a pause inside an OSC
  longer than Q, so the relay actually fires. The pane windows must still
  show no notice text, and the advisory window must show it exactly once.
- **Timing and placement.** These are out of the fixture's reach. It renders
  the advisory after the fact, in its own window, and doesn't drive the
  controls loop. Placement next to a waiting prompt needs either a new
  fixture window that runs the controls loop against a scripted driver, or
  the human-observed #79 WSLg run. Quiet-period and latch timing belong in
  unit tests with an injected clock, not in an X fixture.

## Tests and mutants it would need

Unit tests, in `npm test`, with no display:

| Area | Test | Mutant it must kill |
|---|---|---|
| Filter `peek` | Peek mid-OSC returns the kind and keeps state: text after it still filters as before | peek resets parser state |
| | Peek doesn't close the instance; peek after `finish` is refused | peek finishes the parser |
| | Peek returns no count field | peek returns the count |
| | The threshold bit is set for a pending OSC of 1 byte, and for a pending CSI of 64 bytes but not 63 | bit computed in the relay from the kind alone / threshold `>` instead of `>=` / threshold applied to strings too |
| Relay idle logic (injected clock) | Fires once after Q with a pending OSC | no quiet period (fires on the first empty push) |
| | Doesn't fire for a split CSI completed within Q, or for a pending CSI under 64 bytes | no threshold |
| | With an OSC pending, hidden bytes keep arriving (each push returns no text) at intervals under Q for longer than Q; it must still fire | quiet period reset by any push |
| | Doesn't fire if text was emitted within Q | emitted text doesn't reset Q |
| | A string under 64 bytes, pending for Q, still fires | threshold applied to strings too |
| | Fires at most once per generation; generation 2 can fire again | no latch / latch not reset |
| | No peek between a PTY read and its `push()` | peek on the read path |
| Report pipe and renderer | Accepts one idle record per generation, before its end record; rejects two, or one after the end record | ordering not checked |
| | Renders all four lines (two idle, two end) | two-line cap left in place |
| | Two idle plus two maximum-length end records fit the buffer and all render | `WITHHELD_REPORT_LIMIT` left at 64 |
| | A malformed idle record suppresses the whole buffer, as today | partial rendering |
| | The idle line never contains a digit beyond the generation | count leaks into the idle line |
| Placement | A notice that arrives during a waiting prompt is printed after a newline, followed by the repeated question | notice interleaved with the prompt |
| Copy | The line ends with the "answer no" sentence | sentence dropped |

Live, opt-in: extend the #426 fixture as described above, with a positive
control showing that the unfiltered path would put the stream's own text on
screen, and a run where the hostile stream pauses inside a CSI under 64 bytes
and must produce no notice. Then add one human-observed run per supported
emulator, as N6 already requires.

## Recommendation

**Don't build it now.** Keep the end-of-driver advisory as the only withheld
report and close this N6 item as evaluated.

- **It doesn't change the witness.** The expected reply, the relay's own
  reply check and the final result decide it. The incomplete-transcript
  guidance already covers a missing reply.
- **Its best moment is its worst placement.** It helps most while the
  operator is answering "Did the separate agent pane show its expected
  reply?". That is exactly when a mid-run line risks interleaving with the
  prompt, or reading as an excuse for a missing reply.
- **It grows the trusted surface for a small gain.** It needs a new
  filter request, a new report record kind, a larger report buffer and line cap, a live
  fd 3 reader, and an agent-triggerable event in the launcher controls.
  Each needs its own tests and mutants (the table above has 18 rows).
- **It has a hole an agent can steer around.** Interleaving a visible byte
  more often than every Q keeps it silent while a reply is swallowed.

A cheaper step covers most of the benefit. Add one sentence to the existing
question: "If the pane went quiet without the expected reply, answer no. The
report after the run says whether output was withheld." This is a copy
change in the live harness, with no new protocol.

**Revisit if** the human-observed #79 WSLg run, or later N6 acceptance runs,
show operators waiting a long time or answering wrongly because output was
swallowed silently. If it is built then, use the design above:

- kind only, no count, fixed wording ending in "answer no";
- Q = 2 s, with the string-or-64-byte threshold;
- latched once per generation;
- `peek` on the filter child returning the kind and a threshold bit, and an
  `idle` record on fd 3 with the buffer raised to 128 bytes and the
  renderer's line cap raised to four;
- printed only between lines in the controls, repeating any waiting question.
