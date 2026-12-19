# Idle-time withheld-output notice: design note

Status: design and implementation note for #78 N6 (sts-l1pm / sts-ptnb). Mitch chose option D on
2026-12-13, with the exact withheld byte count
([#78 comment](https://github.com/mitchjablonski/skeleton-skills/issues/78#issuecomment-7684094309)).
Implemented in the fixture path (PRs #545, #563, and #546); manual check in real terminal emulators remains open under N6. Strict remains `unverified`. Nothing here is
support evidence; the [verification matrix](strict-verification-matrix.md)
stays the only claim gate.

## The gap

The PTY filter ([strict-pty-output.md](strict-pty-output.md#withheld-output))
hides everything after an unfinished control sequence, and the agent pane
can't show that anything is missing. Today the operator learns about it only
after the driver stops. The relay calls `RelayTextFilter.finish()` once per
worker generation, the driver sends `<generation> <kind> <count>` on the
host-only report pipe, and `renderWithheldReports()` in
`test/live/strict-real-seat-contained.mjs` prints this in the control tab
after the driver exits:

> Agent pane output may be incomplete for worker N. The filter ended inside
> KIND with N withheld bytes.

That arrives after the operator has already answered "Did the separate agent
pane show its expected reply?" for both generations.

### The real prompt order

For each generation, `runNamespace()` in
`test/live/strict-real-seat-contained.mjs` prints the pane command ("In a
separate WSL tab run: …") and calls `confirmAgent()` straight away. That is a
terminal prompt that waits for the operator's typed answer: `confirmAtTerminal()` in
`test/live/strict-real-seat-rehearsal.mjs`, wired in
`test/live/strict-real-seat-launcher.mjs`. The operator then starts the pane.
Meanwhile the driver (`test/live/strict-real-seat-restart.py`, `ask()`) keeps
polling the relay while it waits for the launcher's answer. So the agent's
reply, and any stall, arrive while the question is already pending. A design
that prints the notice "before the question" would almost never have anything
to print. #78 asks for an idle-time
notice to be evaluated separately from this end-of-driver report
([comment 7501651531](https://github.com/mitchjablonski/skeleton-skills/issues/78#issuecomment-7501651531)).

## When to notice

Output counts as withheld while idle when both of these hold:

- the filter's `withheld()` state is non-null after the last push;
- no PTY bytes have arrived for that generation for an idle window, for
  example 2 seconds.

The idle window matters. A pending CSI is normal for a moment when a sequence
is split across reads. A split sequence clears once its terminator arrives,
so one completed within the idle window never produces a notice. Ordinary
text doesn't end it: a CSI ends only on a final byte 0x40-0x7E, an escape
sequence only on a final byte 0x30-0x7E, and an OSC, DCS, APC, PM or SOS
string only on its terminator (`lib/strict-pty-output.mjs`). Until then the
filter consumes digits, spaces and punctuation without emitting them.

The agent controls this state completely. It can cause a notice, avoid one,
or clear the state just before it would fire. So a notice is a hint for the
operator to look closer, and its absence proves nothing. Like the
end-of-driver report, it can never change a prompt's answer, a refusal or the
run result.

## What the operator sees, and where

- **Where:** only in the control tab, the launcher's own terminal (the tab
  showing `SKELETON STRICT CONTROL`), written by the launcher from a validated
  host-only record. It never goes in the agent pane, where agent output could
  imitate it. It never goes on the decision page, the window title, an OSC
  sequence or the clipboard.
- **Copy:** fixed launcher text with only a validated generation, kind and
  integer substituted, matching the existing report: `"The agent pane may be hiding output for worker N: the filter was inside KIND (N withheld bytes) when output paused. Check the pane, then answer again."` (omitting `(N withheld bytes)` when `count === 0`). Under option D this follows a 50 ms quiet-stdin check after the operator's first `yes` (see Implemented follow-up).
- **Rate:** at most one idle notice snapshot per generation (emitted once when the 2 s idle timer fires while `withheld()` is non-null), plus the existing
  end-of-driver report. A sequence that later finishes doesn't retract the
  notice. Repeated idle periods don't print again.

## What must never be shown

- Any withheld or filtered byte, any pane text, or anything else the agent
  sent. Only the kind (one of seven fixed names) and a decimal count pass,
  validated as `renderWithheldReports()` does today.
- Approval codes, the phrase, the attach command, or any captured content
  (candidate files, manifests, capture or shape hashes beyond what the console
  already prints).
- Internal refusal or failure codes from the filter or relay (for example
  `relay-filter-*`). A failed observation produces no notice at all, as
  `finish()` does today.
- Paths, socket names, process IDs or any other host detail.

## Options

Every option except A shares the same detection: the relay asks the host
filter for its `withheld()` state after each push and starts an idle timer,
then sends at most one idle record per generation. The options differ in when
and how the launcher shows it, given the prompt order above.

| Option | What it does | For | Against |
| --- | --- | --- | --- |
| A. Keep the end-of-driver report only | No change. The checklist already tells the operator to record an incomplete witness from that report. | No new code, protocol or copy, and nothing new for the agent to drive. | The notice comes after the reply has been confirmed, so it can't inform that answer. The doc keeps "reporting while idle remains open". |
| B. Print the notice at once, with prompt-aware output | The launcher prints the notice as soon as the record arrives, while the reply question is pending. It clears the prompt line, writes the notice, then redraws the question and anything the operator has typed. | The earliest signal: the operator sees it while looking at the pane, before answering. | It reverses a deliberate rule. `confirmAtTerminal()` (`test/live/strict-real-seat-rehearsal.mjs`) never echoes input or puts stdin in raw mode, so cooked terminal echo stays under the operator's control. In cooked mode the launcher never sees a partly typed line, and the terminal echoes keystrokes itself, so it can't redraw "what the operator typed". B therefore needs raw or no-echo input with the launcher doing its own echo. A write that races the operator's keystrokes must not lose or duplicate input, and each real terminal emulator has to render the redraw correctly, which adds to the open N6 manual check. |
| C. Hold the question until the reply is delivered | The driver tells the launcher when the relay has delivered this generation's reply (the relay already tracks `reply_delivered` and `witnessed_reply()`). The launcher shows "Waiting for the agent pane's reply…" and asks the question only then, after any idle notice. | No mid-prompt writes. The notice and the question appear together. | A new host-only "reply delivered" signal and a waiting state with its own copy and timeout. The agent controls when the question appears, and a reply that never arrives means no question at all, so the timeout and its copy carry the failure path. A stall that starts after the reply but before the idle window ends is still missed, because the question appears before the notice can fire. The relay's own reply check would gate the operator's independent confirmation. |
| D. Re-ask after the operator answers | The question stays where it is. When the operator answers yes, the launcher checks for an idle record for this generation before telling the driver. If one arrived, it prints the notice and asks the same question again. A no on either question refuses the witness, as today. | No mid-prompt writes and no change to when the question appears. The launcher prints between prompts, as it already does. The re-ask is the only new prompt state. | The notice comes after a first yes, so the operator answers twice when it fires, and may answer the second time by reflex. The agent can trigger the extra question, at most once per generation. A stall that starts after the answer is still covered only by the end report. The re-ask also runs into the driver's deadlines. In `test/live/strict-real-seat-restart.py`, `ask(b"1", timeout=130)` and `ask(b"2", timeout=250)` bound how long the driver waits for the launcher's answer, and each launcher prompt allows 120 s. In step 1, one prompt plus a re-ask can take 240 s against 130 s. Step 2 already has two prompts (the retained-review confirmation and the reply question in `test/live/strict-real-seat-contained.mjs`), so a re-ask makes the worst case 360 s against 250 s. Running out ends the driver, and the run fails as `contained-restart-refused`. |
| E. Notice in the agent pane or terminal title | The relay writes a marker into the pane, or sets the title. | Visible where the operator is looking. | Rejected: agent output can imitate it, which [strict-pty-output.md](strict-pty-output.md#withheld-output) already forbids. |
| F. Notice on the decision page | The browser shows the state. | One place for review state. | Rejected: it puts an agent-driven signal on the decision surface and adds a channel from the agent side to the page. |

## Recommendation

Choose **D** and keep the end-of-driver report unchanged.

- It works with the prompt order that main has. The notice can't appear
  before the first answer, but it appears before the launcher acts on that
  answer, which is the decision it bears on.
- It needs no line redraw (B) and no new waiting state, timeout or
  reply-delivered signal (C). The only new prompt state is one fixed re-ask.
- The costs are honest ones: a second question when a notice fires, a risk
  that the operator confirms it by reflex, and an agent that can force that
  second question once per generation. Stalls after the answer stay with the
  end report. The re-ask must also fit the driver's deadline (see the next
  point).
- The re-ask gets only the time left before the driver's deadline, less a
  margin, and the deadlines stay as they are. Raising them would lengthen how
  long a worker may wait unattended for every run, to serve a case the agent
  can trigger. If too little time is left, the launcher doesn't re-ask: it
  prints the notice and refuses the witness, which fails closed as a "no"
  does today.
- The checklist rule doesn't change: the expected reply and the final result
  decide the witness. A missing notice leaves completeness unverified.

B gives the earliest signal, but only by reversing the rule that the
control prompt never echoes input or uses raw mode, and the redraw would have
to be reliable in each real terminal emulator. It is a larger change than D
and adds to the manual check.

Implemented follow-up (option D with exact withheld count):

1. **Worker protocol** (`test/live/strict-agent-relay-filter.mjs`): every
   `push()` text frame writes both its filtered payload and a piggybacked 9-byte
   `>BQ` withheld-state trailer (`withheld()` after that push) without ending
   the parser. A zero-length frame still finishes the parser and ends the worker.
2. **Python client** (`test/live/strict-agent-relay-filter.py`): `push()` reads
   and validates the filtered text plus the piggybacked 9-byte `>BQ` state on
   each frame and exposes the latest `(kind, count)` or `None` via `withheld()`
   without reaping the child. `finish()` returns `(kind, count)` or `None`,
   then reaps the child.
3. **Relay** (`test/live/strict-interactive-claude-relay.py`): tracks the
   2 s idle timer (`IDLE_NOTICE_SECONDS = 2.0`) after the last PTY bytes while
   `withheld()` is non-null, firing `report_idle` at most once per generation.
4. **Report records** (`test/live/strict-real-seat-restart.py` and
   `test/live/strict-real-seat-contained.mjs`): `idle <gen> <kind> <count>`
   records share host-only fd 3 alongside the final `<gen> <kind> <count>`
   withheld records (`WITHHELD_REPORT_LIMIT = 128` bytes), validated by
   `parseWithheldLines()`.
5. **Launcher** (`test/live/strict-real-seat-contained.mjs` and
   `requireQuietTerminal()` / `confirmAtTerminal()` in `test/live/strict-real-seat-rehearsal.mjs`):
   after the operator's first `yes`, combines a 50 ms quiet-stdin check
   (`REASK_QUIET_MS = 50`) before printing the idle notice or re-asking (any
   queued complete line or arriving byte refuses immediately on any pending
   input without re-asking; the quiet check consumes the byte it reads) with a distinct confirmation word
   (`REASK_CONFIRM_WORD = "confirm"`, prompting `"Type confirm to continue."`)
   so cooked-TTY partial `yes` + bare Enter and reflexive `yes` answers are
   both refused. The re-ask's timeout is the time left before the
   driver's deadline for that step (130 s for step 1, 250 s for step 2, counted
   from the step's arrival and including the quiet check), less a 10 s safety
   margin and capped at 120 s; with under 5 s left it refuses the witness
   instead of re-asking. The driver deadlines in
   `test/live/strict-real-seat-restart.py` are not raised.
6. **Copy and checklist** (`docs/strict-operator-session-checklist.md`).

Acceptance in each real terminal emulator stays part of the open N6 manual
check. The 2 s idle window and 50 ms quiet-stdin window remain subject to
real-terminal measurement; Mitch resolved the original Option D and exact
withheld-count questions on 2026-12-13.
