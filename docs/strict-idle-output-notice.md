# Idle-time withheld-output notice: design note

Status: a design note for #78 N6 (sts-l1pm), awaiting Mitch's decision. It
changes no code and no behavior. Strict remains `unverified`. Nothing here is
support evidence; the [verification matrix](strict-verification-matrix.md)
stays the only claim gate.

## The gap

The PTY filter ([strict-pty-output.md](strict-pty-output.md#withheld-output))
hides everything after an unfinished control sequence, and the agent pane
can't show that anything is missing. Today the operator learns about it only
after the driver stops. The relay calls `RelayTextFilter.finish()` once per
worker generation, the driver sends `<generation> <kind> <count>` on the
host-only report pipe, and `renderWithheldReports()` in
`test/live/strict-real-seat-contained.mjs` prints this in the control tab:

> Agent pane output may be incomplete for worker N. The filter ended inside
> KIND with N withheld bytes.

That arrives after the operator has already answered "Did the separate agent
pane show its expected reply?" for both generations. #78 asks for an idle-time
notice to be evaluated separately from this end-of-driver report
([comment 7501651531](https://github.com/mitchjablonski/skeleton-skills/issues/78#issuecomment-7501651531)).

## When to notice

Output counts as withheld while idle when both of these hold:

- the filter's `withheld()` state is non-null after the last push;
- no PTY bytes have arrived for that generation for an idle window, for
  example 2 seconds.

The idle window matters. A pending CSI is normal for a moment when a sequence
is split across reads. Any later printable character clears the state, so a
sequence that is merely split never produces a notice.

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
  integer substituted, matching the existing report. For example: "The agent
  pane may be hiding output for worker N: the filter has been inside KIND for
  N withheld bytes with no new output. Check the pane before confirming the
  reply."
- **Rate:** at most one idle notice per generation, plus the existing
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

| Option | What it does | For | Against |
| --- | --- | --- | --- |
| A. Keep the end-of-driver report only | No change. The checklist already tells the operator to record an incomplete witness from that report. | No new code, protocol or copy, and nothing new for the agent to drive. | The notice comes after the reply has been confirmed, so it can't inform that answer. The doc keeps "reporting while idle remains open". |
| B. Idle notice printed in the control tab as soon as it fires | The relay checks `withheld()` after each push, starts an idle timer, and sends one record per generation on the report pipe. The launcher prints it right away. | The earliest signal, and it reuses the host-only pipe and validator. | The control tab is usually inside a raw-mode prompt, so a line written mid-prompt interleaves with the operator's typing. That needs prompt-aware output in the console. The relay filter protocol needs a status query after each push, and the driver needs a timer. |
| C. Idle notice held until the reply question | Same detection as B, but the launcher prints any pending notice immediately before "Did the separate agent pane show its expected reply?" (and the end report as today). | It arrives exactly when the operator decides, with no mid-prompt interleaving. The prompt stays one fixed question. | A little later than B. It still needs the per-push status query and the timer. Nothing is shown if the stall happens after the question. The end report covers that case. |
| D. Notice in the agent pane or terminal title | The relay writes a marker into the pane, or sets the title. | Visible where the operator is looking. | Rejected: agent output can imitate it, which [strict-pty-output.md](strict-pty-output.md#withheld-output) already forbids. |
| E. Notice on the decision page | The browser shows the state. | One place for review state. | Rejected: it puts an agent-driven signal on the decision surface and adds a channel from the agent side to the page. |

## Recommendation

Choose **C** and keep the end-of-driver report unchanged.

- It closes the timing gap that matters: the operator sees the hint before
  answering the only question it bears on.
- It needs no prompt-interleaving work, since the console prints between
  prompts as it already does.
- The checklist rule doesn't change: the expected reply and the final result
  decide the witness. A missing notice leaves completeness unverified.

If Mitch approves C, the follow-up work is:

1. a status query in `strict-agent-relay-filter.mjs` (the same 9-byte record
   `finish()` returns, without ending the parser);
2. an idle timer in the relay that sends one record per generation on the
   existing report pipe;
3. a launcher change that prints any pending record before `confirmAgent`;
4. the copy and checklist update.

Acceptance in each real terminal emulator stays part of the open N6 manual
check. The idle window (2 seconds above) is a starting point to measure, not a
decided budget.

Questions for Mitch:

- **Option:** B, C, or stay with A for now.
- **Exact count or bucket:** whether the notice shows the exact withheld count
  (as the end report does) or a coarse bucket such as "over 1 KiB". A bucket
  narrows what the agent can signal to the operator through the number. At
  one notice per generation that channel is already a few bits.
