# One protected session: operator checklist and X8 timing boundaries

Status: a review document for #19 (sts-mfzc) and the proposed X8 budgets in
[#79](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7635097909).
It runs nothing and changes no behavior. Strict remains `unverified`. Every
run described here produces a record for review, not support evidence. The
[verification matrix](strict-verification-matrix.md) stays the only claim
gate.

This page reorders steps that already exist into the order an operator meets
them, and it quotes the UI copy those steps show. The commands themselves stay
in their runbooks:

- [Operator run for protected approval and contained restart](strict-human-desktop.md#operator-run-for-protected-approval-and-contained-restart)
- [Operator run for the interactive Claude CLI](strict-human-desktop.md#operator-run-for-the-interactive-claude-cli)
- [Fixed candidate preflight](strict-human-desktop.md#fixed-candidate-preflight) and the [launcher isolation prerequisite](strict-human-desktop.md#launcher-isolation-prerequisite)
- [Host-only upstream authentication witness](strict-model-broker.md#host-only-upstream-authentication-witness-79)

Page copy comes from `lib/strict-decision-app.mjs`, console copy from
`lib/strict-control-console.mjs`, and launcher lines from
`test/live/strict-real-seat-contained.mjs`,
`test/live/strict-real-seat-rehearsal.mjs` and
`test/live/strict-operator-terminal-input.mjs`.

## 1. Four records, kept apart

Each record names its own commit and is never merged into another. A record
made on one commit says nothing about another commit.

The watched human run (B1 and B2) is deferred until the production #75
launcher exists, so the witness covers the real launcher rather than a
fixture ([decision, 2026-12-13](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7684093700)). Headless
screenshots don't replace it. When it runs, the agent home is decided but not
implemented: a fresh, empty in-memory (tmpfs) home at `/home/agent` on every
launch and restart, with no host home
([#75 decision](https://github.com/mitchjablonski/skeleton-skills/issues/75#issuecomment-7684093907)). Today's fixtures bind a
disposable host directory there instead.

| Record | Who runs it | Where | What it contains |
| --- | --- | --- | --- |
| **A. Passive and headless rehearsal** | An agent, or the operator for the passive parts | The passive seat and desktop isolation preflights, and `--real-seat-rehearsal`, run on the WSL host. They are stat-only or read-only and open no window. The private-Xvfb launch and restart cases run on a host with no human desktop. The build box has no interactive Windows user, so its runs belong here only | Commit, clean-tree status, Node, Bubblewrap and Chrome pins, CPU affinity and load, filesystem of scratch and stores, every success or refusal code, and any `leftover` list. The passive parts are labelled stat-only or read-only |
| **B1. Witnessed approval and restart** | Mitch, in person | The WSLg desktop, a fresh foreground Windows Terminal tab, `--real-seat-contained` | Commit, clean-tree status, Windows Terminal and Node versions, pins, WSLg log line counts before and after, the final JSON, and which visual checks the operator could witness. Human observations and fixture output are listed separately |
| **B2. Interactive local fixture** | Mitch, in person | The same desktop, `--real-seat-interactive`, with the local API fixture and a fresh HOME | Everything in B1, plus the Claude version shown in the pane, the Claude executable pin, both pane exchanges, tab titles and the clipboard marker check |
| **C. Upstream auth check** | Mitch, in a trusted terminal | Host only, no launcher, no WSLg | The receipt code (success is `upstream-authenticated-count-passed`) and the checkout commit. Nothing else |

None of these runs uses personal credentials except C, and C's key is typed
only at its hidden prompt. Every attestation is answered by the operator.
Nothing answers one automatically on the real seat.

**Diagnostic versus release pins.** `dae1109a437a4fbd348f9378070df6ff33813e51`
is the preserved diagnostic checkout (an earlier head of draft #363, which
merged later as `7e57637`; `dae1109` itself is not on `main`). Records made on it are labelled **diagnostic**. They help find
operator problems and are never cited as evidence for a release candidate.
The earlier operator pins `ae315cc` and `6497808` are diagnostic in the same
way. A release candidate gets its own final build, and all four records are
repeated on that exact commit.

**Safe to report:**
- the commit and clean-tree status;
- the tool versions and the published pins;
- success and refusal codes;
- the sanitized final JSON;
- WSLg log line counts;
- yes/no observations.

**Never in any record:**
- approval codes;
- the window phrase;
- navigation URLs or nonces;
- the API key;
- the contents of `/dev/shm/skel-wslg-*`, `/tmp/skel-wslg-state-*` or
  `/var/tmp/skel-wslg-state-*`;
- home paths.

### Which window receives input

| Window | Accepts | Never |
| --- | --- | --- |
| The control tab, which started the launcher and prints `SKELETON STRICT CONTROL` before the approval prompt | Attestation and comparison answers (`yes`), `approve <code>` typed by hand, and Ctrl-C | A paste of the code, or anything from the agent pane |
| The agent pane tab (B2 only) | The printed `/usr/bin/env -i …` command, pasted unchanged and run only after the marker check, then `witness` typed once | The approval code, the phrase |
| The owned Chrome window | Local clicks and scrolling, the notes choice ("I have no unsent notes …" or "I have notes …") and Re-read. None of these sends a decision; the page has no decision control | Typing a code into it. Approval is typed only into the tab showing the `SKELETON STRICT CONTROL` banner |
| A scratch editor (B2) | Copying the harmless marker, and pasting to check it | The phrase, the code, the attach command |

### How to stop

- **At the approval prompt:** Ctrl-C cancels. The run reports an approval
  refusal, `protected-operator-approval-refused`.
- **At a `Type yes to continue.` prompt:** any answer other than `yes`
  refuses, and so does the prompt's 120 s timeout.
- **Anywhere else:** Ctrl-C (or SIGTERM or SIGHUP) in the control tab gives
  `real-seat-interrupted`. The launcher forwards the stop and allows up to
  8 s for cleanup.
- **Other ways a run ends:**
  - Losing the foreground control terminal gives
    `protected-control-terminal-lost`.
  - The whole-run watchdog (19, 24 or 29 minutes for the window, approval-restart
    and interactive modes) gives `real-seat-timeout`.
- **After any stop:** check by hand that the owned window is gone. Follow the
  `leftover` guidance if the result lists directories.

### Repeating for a deliberate loss

The loss run is a separate run on the same commit and receipt:
- **B1:** close only the owned Chrome window after "A new contained worker is
  running …" and before answering the comparison prompt.
- **B2:** close only the owned Chrome window during the second agent
  exchange, after running the second attach command and before confirming
  its reply in the control tab.

The expected code is `wslg-owned-window-lost`. Record it as its own entry
with its own WSLg line counts, and never merge it with the healthy run.
Remove the receipt only after both runs are recorded.

## 2. Checklist for one protected session

Each step lists what the operator sees, what they do, what counts as success,
and what goes into records B1 and B2. The private-Xvfb part of record A runs
the same sequence on a private display, with the fixture answering the
prompts, and keeps its own copy of the codes.

### Step 0: before launch

- **Sees:** a fresh foreground WSL tab.
- **Does:** checks out the selected commit and confirms `git status --porcelain`
  is empty. Notes the Windows Terminal and Node versions and the WSLg log line
  count. Prepares the runtime receipt as the runbook shows.
- **State root (B1/B2 only):** `/tmp` remains the default. To select
  `/var/tmp`, first run
  `node test/live/strict-desktop-inventory.mjs --real-seat-preflight --state-root /var/tmp`
  and continue only when the entire preflight passes. An allowed ext4
  filesystem alone cannot clear a seat refusal. The launcher never falls back. Append
  `--state-root /var/tmp` after the positional arguments to
  `--real-seat-contained` or `--real-seat-interactive`. The option is not
  available for the window-only launcher or rehearsal.
- **B2 only:** puts a harmless marker on the clipboard from an empty scratch
  editor and notes both tab titles.
- **Checks for CLI drift before opening the desktop (B2):**
  1. Selects the executable: either a separately kept pinned executable by
     its absolute path, or the default from `readlink -f "$(command -v
     claude)"`. The default on PATH may already be newer than the diagnostic
     pin.
  2. Checks that the path is non-empty and is a regular executable file. If
     not, stop. The launcher would refuse an empty path with
     `real-desktop-invocation-invalid`.
  3. Compares `sha256sum` of that path with the pin. If it differs, stop
     before launching. A new version needs its own review and pin, not a run
     against the old pin.
  4. Only after both checks pass, runs `"$claude" --version` and notes it.
- **A receipt that no longer matches:** the runtime receipt has no clock
  expiry. It goes stale when anything it binds changes, such as Node,
  Bubblewrap, the kernel after a WSL update, the filesystem or the user. The
  launcher then refuses the fresh observation against it. Record the
  refusal, find out what changed, and prepare a new receipt on the same
  checkout only if the change is expected. An unexplained change stops the
  session.
- **Success:** the runtime receipt command exits 0, and the passive preflight
  reports `real-seat-preflight-passed` on the same checkout.
- **Records:** commit, clean status, versions, pins, WSLg line count, preflight
  code, and selected state root (`/tmp` by default).

### Step 1: launch

- **Sees:** seven attestation questions in the control tab, each ending
  "Type yes to continue." The first is "Did you personally start this command
  in a fresh dedicated terminal tab with no other jobs?". The rest cover other
  agents, broadcast input, screen capture, UI Automation, clipboard managers
  and input methods.
- **Does:** answers the literal `yes` only when it holds. Each prompt times out
  after 120 s.
- **Then sees:** one new Chrome window titled `Skeleton decision (prototype)`.
  Its status line moves from "Loading the stored capture…" to "Showing stored
  capture `<12 hex>`… for review round `<id>`.", and the page shows a line
  reading "Window phrase — `<phrase>`".
- **Success:** a single new window in a fresh browser data directory, with the
  operator's existing windows unchanged.
- **Failure copy on the page:** "This page has no fresh link.", "This link was
  already used or has expired." or "The decision page couldn't start.", each
  followed by "Reopen the decision page from the terminal tab showing the
  SKELETON STRICT CONTROL banner."
  A refused attestation ends the run with its code, for example
  `operator-initiation-not-attested`.
- **Records:** whether exactly one window appeared, and any refusal code.

### Step 2: compare the capture

- **Sees:** in the control tab, "Match the review window phrase “…” and
  capture `<12 characters>…` on the page's status line. Do both match? Type
  yes to continue."
- **Does:** compares the phrase, and the same 12-character capture prefix
  that the page's status line shows. The launcher still binds the full capture
  version; only the human comparison uses the prefix. The prefix is only a
  human aid and isn't collision-resistant; the machine checks bind the full
  value.
- **Success:** both match and the operator answers `yes`. Anything else ends
  the run with `discriminating-phrase-mismatch`.
- **Records:** "matched" or the refusal code. Not the phrase.

### Step 3: decide

- **Sees:** on the page, the "Before approving" choice. "I have no unsent notes
  on this version" reveals "To approve this snapshot, type in the terminal
  tab showing the SKELETON STRICT CONTROL banner:" with the code. The page's
  warning adds that a banner or tab title doesn't prove which tab it is:
  type only in the tab that started the launcher. "I have notes on this version" holds
  the code back. The page also shows "Files whose last line has been fully on
  screen: n of m."
- **Sees, in the control tab:** "Reveal the approval command on the page. Type
  it in this terminal, then press Enter.", the banner `SKELETON STRICT CONTROL`,
  and "Type approve CODE from the decision page, then Enter. Ctrl-C cancels."
- **Does:** types `approve <code>`, without pasting, and presses Enter once.
  The real-seat prompt accepts only `approve` in lower case followed by the
  code exactly as the page shows it, in capitals with its hyphen.
  Backspace and Ctrl-U edit the line. A mistyped line, an arrow key, a marked
  paste or the 120 s timeout ends the prompt as a refusal.
- **Success** (the echo is offline-tested only; no live seat run has shown
  it yet): the control tab shows the console's commit line, "Recorded:
  approve · shape `<12 hex>`… · capture `<12 hex>`… · revision 1 · `<time>`."
  (`lib/strict-control-console.mjs`, echoed by
  `test/live/strict-operator-terminal-input.mjs`). The launcher then prints
  "Approval recorded for the selected capture." The two lines are kept apart
  because they come from different checks. The first is the authority's
  answer. The second means the launcher's own check also passed: approve, at
  revision 1, for the selected shape and capture. The operator compares the
  capture prefix with the one from step 2. On success the final JSON carries
  the same fields under `recorded`.
- **No `Recorded:` line after Enter:** a commit can succeed without an echo,
  for example when the terminal write fails. If "Approval recorded for the
  selected capture." follows, the approval went through. Don't type the code
  again: the prompt has closed, and a second approval isn't part of this run.
  After the run, check the final JSON's `recorded` field. Record "echo
  absent" and whether `recorded` was present. A later failure can omit
  `recorded` even after approval committed. If neither line appears and the
  run refuses, stop and record the refusal code and the unknown outcome
  (section 4).
  Never enter the same code again.
- **Outcome unknown, then recovery** (sts-y2ix, offline-tested only): if the
  console kept the request because the answer left the outcome unknown, the
  prompt stays open. It shows the console's own unknown-outcome copy, then
  "The approval's outcome is unknown. Type retry to resend the same request,
  or end to close new decisions and finish. …". The prompt ignores case
  and surrounding whitespace. It handles `help` locally and passes `retry`,
  `end`, `status`, and the answers `yes` and `no` to the console
  (`lib/strict-control-console.mjs`).
  - `retry`, then `yes`, resends the same kept request, with the same
    request id and code. If the service already recorded the request, it
    can return its original answer. A commit continues the run as above.
    If the service still gives no usable answer, the outcome stays unknown.
    A storage lock can prevent progress. Never enter the code again. You
    can confirm another `retry` while the prompt is open, or stop the run
    and report the unknown outcome. Leave storage locks alone.
  - `end`, then `yes`, asks the store to close new decisions. If the store
    confirms, the run finishes with `protected-operator-approval-outcome-unknown`.
    A `yes` that answers no pending `end` question (for example `end`,
    `status`, `yes`) gives nothing up: the request stays kept.
  - `end` under a held lock: if the store is locked and cannot answer, the
    console answers "Whether new decisions were closed is unknown. Type end
    again, …" (its `endUnknown` copy) and the prompt stays open. Approval
    retries are blocked. Repeat `end`, then `yes`, to resend the same close
    request, or stop the run. If the cap or the prompt's timeout closes the
    prompt first, the run ends with
    `protected-operator-approval-outcome-unknown`.
  - A resend answered with a Recorded line that the launcher's own check
    rejects is never echoed. The prompt shows "The service's answer couldn't
    be confirmed by this run, so the approval's outcome is unknown. …" and
    the run ends with `protected-operator-approval-outcome-unknown`.
  - A resend that settles the request as not recorded (for example
    `stale-review`) finishes as `protected-operator-approval-refused`.
  - `recapture` is refused with "Recapture isn't available in this real-seat
    run …", because the run reviews one fixed capture. Nothing is sent.
  - `help` lists recovery commands. Any other line, including a code, is
    refused and never echoed or sent. Help and refused lines cancel any
    pending confirmation. Type `retry` or `end` again for a fresh question.
  - The prompt takes at most eight recovery lines. A command and its
    confirmation each count as one line. A ninth line closes the prompt
    without sending anything, even if that line is `yes`. The outcome
    stays unknown.
  - Each recovery prompt is its own `prompt` pair in the phase log. The
    first `ack` aborts as `failed`, so a recovered run is never a timing
    sample: the reader reports it as `invalid-markers`.
- **Failure:** `protected-operator-approval-refused`, or
  `protected-operator-approval-outcome-unknown` when the authority was
  reached but its answer left the outcome unknown (see
  [section 4](#4-recovery-a-held-authority-lock-or-a-staged-record)). The
  page stays read-only throughout.
- **Records:** the "n of m" count, whether the code was typed in the control
  tab only, and the result line without the code.

### Step 4: restart

- **Sees:**
  1. "First contained worker is running from the approved capture."
  2. In the interactive run, "In a separate WSL tab run: /usr/bin/env -i …".
     The agent pane opens with "Agent witness pane. After Claude opens, type
     witness and press Enter once."
  3. In the control tab, "Did the separate agent pane show its expected
     reply?"
  4. "The first worker stopped. Confirm the retained review before restart."
  5. A restart prompt that rechecks the seat and repeats the step 2
     comparison: "… Do both still match, and do all your attestations still
     hold for this restart?"
  6. "A new contained worker is running from the same approved capture."
  7. Another comparison prompt, and in the interactive run a second
     agent-pane exchange.
- **Does (B1 and B2):** answers each prompt in the control tab.
- **Does (B2 only), once per generation:**
  1. Copies the printed attach command.
  2. Pastes it unchanged into the separate agent tab **without pressing
     Enter**.
  3. Copies the marker again from the scratch editor, and pastes once there
     to check it is back.
  4. Only then presses Enter in the agent tab.
  5. Types `witness` once and checks that `DESKTOP-WITNESS` and
     `LOCAL-FIXTURE-REPLY` appear in the agent pane and nowhere else.
  6. Pastes into the scratch editor again to check the marker is unchanged,
     before copying the next generation's command.
  7. Confirms the reply in the control tab.
  
  The operator never copies the phrase or the code, and never records the
  attach command.
- **Success:** the same window, phrase and capture before and after the
  restart, and the success code at the end:
  - `real-seat-contained-restart-passed` for the approval run;
  - `real-seat-interactive-restart-passed` for the interactive run.
- **Records:** for B1 and B2, whether the window, phrase and capture stayed the
  same. For B2 only, the Claude version shown in the pane, both pane
  exchanges, tab titles and each marker check.

### Step 5: recover (separate runs)

These are deliberate fault runs. Each gets its own B1 or B2 entry.

- **Owned window lost.** Close only the owned Chrome window at the point
  given in [Repeating for a deliberate loss](#repeating-for-a-deliberate-loss):
  - B1: after the "new worker" line and before answering;
  - B2: during the second agent exchange.
  
  Expect `wslg-owned-window-lost`. Record
  the refusal, whether the owned window and processes are gone, and the WSLg
  line counts.
- **Teardown not proven.** A code starting `wslg-window-teardown-unproven`
  carries a suffix naming the missing proof, as listed in the runbook. Check
  the window by hand, because this code can hide the first failure.
- **Cleanup not proven.** `real-seat-cleanup-unproven` may come with a
  `leftover` list. Keep those directories private and retained until the
  owned process tree is independently shown stopped. Empty process listings
  don't establish that.
- **Agent pane incomplete.** The control tab may print "Agent pane output may
  be incomplete for worker N. The filter ended inside KIND with N withheld
  bytes." Record the witness as incomplete. The expected reply and the final
  result decide it. A missing notice leaves completeness unverified.
  Implemented in the relay/launcher fixture path per [option D](https://github.com/mitchjablonski/skeleton-skills/issues/78#issuecomment-7684094309) of the
  [idle-output notice](strict-idle-output-notice.md) (manual check in real terminal emulators stays open under N6; strict remains `unverified`). When the relay's host filter stays inside a withheld sequence with no new PTY bytes for 2 s, the relay emits a single snapshot `idle` record for that generation. If an idle notice fired
  while the reply question was open, after the operator's first `yes` the launcher first requires stdin to stay quiet for 50 ms (`REASK_QUIET_MS`) before printing or re-asking; if any buffered or new byte arrives (or input is unavailable), it refuses the witness immediately on any pending input without re-asking (the quiet check consumes what it reads). Otherwise the control tab prints "The agent pane may be hiding output for worker N: the filter was inside KIND (N withheld bytes) when output paused. Check the pane, then answer again." (omitting the parenthetical byte count for 0 withheld bytes) and re-asks requiring `confirm` (`"Type confirm to continue."`) rather than `yes` — so both an unfinished `yes` held by a cooked terminal before Enter and a reflexive `yes` are refused — within the time each step has left (130 s for step 1, 250 s for step 2, less the elapsed wait including the quiet check and a 10 s safety margin, capped at 120 s). With under 5 s left it prints the notice and refuses the
  witness without re-asking.
- **Decision page connection lost.** The page shows the R7 copy ("The
  connection to the decision page failed, so nothing is shown and Re-read is
  held. …"). Reopen only from the terminal tab showing the SKELETON STRICT
  CONTROL banner.
- **Held lock, staged record or unknown approval outcome:** see
  [section 4](#4-recovery-a-held-authority-lock-or-a-staged-record).
- **Records:** the code, what the operator saw, and the cleanup observations.
  A refusal or a rise in WSLg log lines is investigated before any retry.

### Step 6: finish

- **Sees:** the launcher closes its browser window and agent connections, and
  prints the final JSON. Existing windows stay open.
- **Does:** checks for leftover Chrome windows. Notes the WSLg line count.
  Removes the receipt with `rm -- "$receipt"` once both runs are recorded.
- **Success:** the expected success code, no leftover windows, and no new WSLg
  log lines.
- **Records:** the final JSON (sanitized), the line counts, and the cleanup
  observations. The result stays `strictState: unverified`.

**Cleanup is the finish (sts-qgmi).** This session has no finalize step, and
step 6 is where it ends. The reasons:
- The [operator guide](strict-operator-guide.md#4-normal-finish) says the
  proposed v1 offers no finalize.
- The protected finalization fixture (X9) isn't wired into the real-seat
  flow.
- The run's capture is a synthetic fixture in a private state directory
  that cleanup removes. There is no project output to finalize.

So a successful run ends with the approval recorded, the restart witnessed
and teardown proven in the final JSON. Nothing is published or handed to a
project. A real finish step belongs to the flow that adds protected
finalization (#99), not to this witness.

## 3. X8 timing boundaries against the operator UI

Codex's four phases are below. Each gets a host-side start and end event.
Where the operator sees a matching line, the table names it. The
acknowledgment's end marker is the console's commit line, which the real
seat now echoes. No marker relies on the browser DOM on the real
seat, because reading the DOM needs a debugging channel that the protected
window must not have (C20). The DOM states are listed so that the headless
browser rows can measure the render gap separately.

**Host-only markers.** Each boundary below is also written as a
timestamped marker, but only when `SKEL_STRICT_PHASE_LOG` names an absolute
file. That file must be outside the run directories. With the variable unset,
the run's behaviour and output are unchanged, and no file is opened.

Only the host processes write the file: the Python wrapper and the Node
launcher. Both open it with append, owner-only, no-follow and non-blocking.
A FIFO with no reader is therefore refused at once instead of hanging the
wrapper before its watchdog starts. The run-directory refusal checks the path
as given and its parent after realpath. A refused path ends the run with
`real-seat-phase-log-invalid`.

Both the Python wrapper and the Node launcher also require the file to be
a regular file on ext4, the same rule as the strict stores (F1; sts-66pc). Paths under `/proc`,
`/sys` and `/dev` (including `/dev/shm`) are refused before any open,
and so is any filesystem other than ext4 (tmpfs, procfs and the rest),
checked by statfs and mountinfo through the open descriptor. An
existing entry is checked with `lstat` first and must already be an
owner-only regular file, so a device or FIFO is never opened. A new
file is created with `O_EXCL`, and every open adds `O_NOCTTY`. After
the open, the descriptor must be the same entry (device and inode), and
`/proc/self/fd/<fd>` must name the checked path, outside every run
directory. The Python wrapper reads the statfs magic through libc
`fstatfs` and parses mountinfo with the same rule as the Node parser; if
either can't be observed, it refuses. On a host whose `/tmp` is tmpfs,
put the log under an ext4 directory such as `/var/tmp`. Both processes clear the variable from their
own environment, so later spawns cannot pass it on. The bubblewrap driver
and the agent are started with a fixed environment. Two spawns in
`test/live/strict-browser-fixture.mjs` (the supervised re-exec and the
subreaper probe) inherit `process.env`. They are clean only because the
launcher deletes the variable first, so keep that delete ahead of any spawn.

Each marker is one JSON line,
`{"phase":"<phase>","mark":"start|end","t":<ns>,"wall":"<ISO UTC>"}`.
The phases are `launch`, `ack`, `confirm`, `stop`, `restart`, `cleanup` and
`prompt`. A span that won't reach its end gets an abort line instead:
`{"phase":"<phase>","mark":"abort","reason":"timeout|refused|cancelled|lost|failed","t":<ns>,"wall":"<ISO UTC>"}`.
The reason is one of those five classes, never the refusal code.
`t` is CLOCK_MONOTONIC in nanoseconds, the same clock in both processes. The
line carries no code, phrase, tab token, path or prompt text. The format is in
`test/live/strict-phase-log.mjs`, and the offline tests are in
`test/strict-phase-log.test.mjs`. `prompt` pairs wrap every
`Type yes to continue.` prompt and the approval prompt, so think time can be
subtracted.

The log must be outside the fixed run roots `/dev/shm/skel-wslg-*`,
`/tmp/skel-wslg-state-*` and `/var/tmp/skel-wslg-state-*`. This applies when
`/var/tmp` is selected for B1/B2. That root may persist across reboots, so
keep any retained state directory private until cleanup is independently
proven. Check the host's temporary-file policy before the run. Some systems
age out files under `/var/tmp` after 30 days, even when recovery is pending.

For a contained restart or interactive local fixture, use a fresh private
marker file for each run. Save only that run's final JSON object in a
separate private file. Do not record the terminal transcript. After the run,
read the pair locally with
`node test/live/strict-phase-report.mjs markers.jsonl result.json`.
The files have no shared run ID, so keep them together with the commit, mode,
load and filesystem notes. The reader cannot authenticate their pairing.

`hostMs` reports the six intervals below. Restart excludes the comparison
prompt. `promptMs` includes every prompt, including `restartPromptMs`.
Never subtract that wait twice. Approval refusals, timeouts, interruptions,
window or terminal loss and incomplete or combined logs produce no host
timings and exit 2. Count these outcomes separately. When an unsuccessful
run's log parses, the report adds `aborts` (counts per phase and class) and
`unpaired` (per-phase starts with neither an end nor an abort). These are
counts only, never timings. Other unsuccessful
runs share the label `unsuccessful`. Keep the original result for diagnosis.
A successful report is a single diagnostic observation. Keep human sessions
out of offline benchmark percentiles.

An aborted span is a failed sample, not a slow one. Leave it out of the
percentiles and count it by phase and class. `ack` ends only when the
approval committed. A refused commit aborts it with `refused`, but only
when the console settled the request without a commit. If the console kept
the request, or the authority answered with a `Recorded:` line that the
launcher's own check then rejected, `ack` aborts with `failed`. That matches
the run's `protected-operator-approval-outcome-unknown`, which
`abortReason` also maps to `failed` (#78, sts-h8ot). A store failure
aborts it with `failed`. Extra input while a commit is pending
also gives `failed`. Losing the terminal gives `lost`. Either can leave the
commit outcome unknown. Do not enter the code again.
A prompt that times out, is refused,
cancelled (Ctrl-C or an interrupt) or loses its terminal aborts with that
class. When the launcher fails, it aborts every span still open with the
failure's class before cleanup starts, and again after `run` returns.

A start with neither an end nor an abort can mean a process died or a marker
write failed. This includes cleanup if the wrapper's final marker is missing.
Keep any final JSON code as the outcome. Count these starts as
`unpaired`. A complete set of pairs still counts only when the run's final
JSON reports success.

The format change is not backward-compatible for readers. A successful log
must now contain the `confirm` and `stop` pairs, and the sts-964a reader
(`test/live/strict-phase-report.mjs`) is updated to match. Logs written
before this change are reported as `invalid-markers`. No witnessed run has
written any.

| Phase | Start | End | Human think time inside today |
| --- | --- | --- | --- |
| **Launch to usable review** | The control tab's answer to the last attestation | The listener's completed, authenticated read of `/api/view` for the selected navigation. This is the readiness condition the [protected browser window fixture](strict-namespace-admission.md#protected-browser-window) already uses, via the listener's `observe` callback. Page equivalent: `#status` reads "Showing stored capture …", `#decide` is populated and `#window-phrase` is visible | The seven attestations, if the timer starts at process launch. Each can take up to 120 s |
| **Submit to durable acknowledgment** | The Enter keystroke that hands the line to `console.handle` | The return of `console.handle`, which comes after `verifyAndCommit` has synced the record. The operator sees its result as the echoed `Recorded: approve · …` line (offline-tested only; no live seat run has shown it yet). The launcher's later "Approval recorded for the selected capture." adds bookkeeping after the commit, so time to it is an upper bound, not the phase | None, if the timer starts at Enter. Choosing notes, revealing the code and typing are think time and stay outside. The page sends nothing under H3, so browser time isn't part of this phase |
| **Visible confirmation** (`confirm`) | `console.handle` returns with the approval committed (the same instant `ack` ends) | The echoed `Recorded: approve · …` line has been written to the control terminal. Without an echo, the launcher's "Approval recorded for the selected capture." line ends it instead. The first one written wins | None. Nothing waits on the operator |
| **Graceful stop** (`stop`) | The host's answer to "First contained worker is running …" (after the agent-pane prompt in B2). That answer releases the driver's graceful stop of the first worker | The driver's stop-proof step, which the launcher prints as "The first worker stopped. …" | None. The answer is written after any prompt closes |
| **Restart to usable window** | "The first worker stopped. …", meaning the stop is proven | "A new contained worker is running from the same approved capture." | The restart prompt (seat recheck and comparison) sits between these two lines, and the agent-pane prompts sit nearby. Subtract the prompt intervals, or have the rehearsal answer them at once |
| **Cleanup** | The checkpoint body ends, before the listener closes | The wrapper finishes checking for leftover paths, just before it prints the final JSON | None in a healthy run. The fixed deadlines in the [runbook](strict-human-desktop.md#operator-run-for-the-real-wslg-window) apply: browser exit 4 s after SIGTERM, a 2 s window check, and an 800 ms inventory query |

**The restart label.** The browser window is kept across a restart and isn't
reloaded, so it stays usable throughout. The measured interval is really
"stop proven to new worker ready". Calling the phase "restart to new worker"
would avoid suggesting a window reload.

The graceful-stop sub-phase is the separate `stop` span. The driver
(`test/live/strict-real-seat-restart.py`) runs on the host, outside the
sandbox, but it is started with an empty environment and gets no phase log.
So `stop` is bracketed by the two host-visible events around it:
- **Start:** the launcher's answer that releases the stop.
- **End:** the driver's stop-proof step.

The span therefore also includes two pipe hops and the driver's small
bookkeeping after the proof: ending the relay generation and writing the
staged file. The instant the driver sends SIGTERM inside that span isn't
marked.

**Where think time leaks.** Every `Type yes to continue.` prompt and the
approval prompt block the driver, so any timer that spans one includes human
time. This applies to the earlier 17.34–19.67 s private launch-and-restart
range, which also included deliberate fixture waits. Two rules prevent the
leak:

1. Stop the clock at each prompt's write and restart it at the answer. Report
   prompt intervals as their own column.
2. Take X8 percentiles only from record A, where prompts are answered at once.
   Records B1 and B2 give only wall-clock observations and refusals, and never feeds
   the percentiles.

A prompt that reaches its 120 s timeout is a refusal, not a latency sample.

### D3 from the operator's chair

D3 is decided conditionally in
[strict-anti-rollback.md](strict-anti-rollback.md#decisions): anchor on every
commit, but only if the measured tail of the synced anchor write meets an X8
threshold that is written down. Mitch accepted that threshold on 2026-12-13
([#79](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7683996515)): at most 100 ms added per protected
operation at p99, at most 250 ms p95 from submitting a decision to its durable
acknowledgment, and control-channel tail latency reported against its
existing 1 s reply limit. Nothing has been measured against it yet. The notes
below were the input to that decision.

- **250 ms p95, submit to acknowledgment.** For a typed command whose result
  is one echoed line, this reads as immediate. The tail matters more to the
  operator than the median. The human channel closes after a fixed 1 s reply
  cap (`HUMAN_CHANNEL_CAPS.timeoutMs` in `lib/strict-human-channel.mjs`). On
  the channel path (the composed C12/C14 fixtures), a commit slower than that
  reaches the operator as "The service didn't give a usable answer, so whether
  the request was recorded is unknown. Don't type the code again. Type retry
  to resend the same request."
  #416 found that its replay server's ten synchronous fsyncs per request miss
  the 1 s cap once each fsync takes more than about 95 ms. It reproduced that with a 250 ms
  slow-fsync preload. The real-seat witness commits through an in-process
  store with no channel, so this cap doesn't apply there. A slow commit there
  only delays "Approval recorded …", within the prompt's 120 s timer.
  - So it would help to time the channel path, not only the in-process store,
    and report p99 and the maximum against the 1 s cap.
  - Count cap expiries as their own outcome, as the proposal already does for
    refusals and timeouts.
  - State the headroom left between the budget and the cap.
- **100 ms p99 of added anchor syncs per operation.** With per-commit
  anchoring, this cost lands in the acknowledgment the operator waits for. On
  its own it isn't noticeable. It matters only when it pushes the tail toward
  the channel's 1 s cap. So the threshold is clearest when stated together with the
  existing commit's syncs and the cap.
- **Sample counts.** The 1,000 samples per condition for p99 can only come
  from an offline harness. A witnessed run produces a handful.

## 4. Recovery: a held authority lock or a staged record

This section covers checklist gap 7 (sts-h8ot). It describes what exists in
code today and claims nothing beyond that. Strict remains `unverified`.

### Where the lock and the staged record live

- **Location.** On the real seat, the human authority store lives in the run's
  own state directory, `<state-root>/skel-wslg-state-*/history/authority/`.
  The default root is `/tmp`; contained and interactive runs may select
  `/var/tmp` with trailing `--state-root /var/tmp` after its preflight passes.
  The Python launcher creates a fresh state directory for each run
  (`tempfile.mkdtemp(prefix="skel-wslg-state-")` in
  `test/live/strict-real-seat-launcher.py`).
  - The contained run enrolls a new store there
    (`prepareReview(workspace)` and `createHumanAuthorityStore` in
    `test/live/strict-real-seat-contained.mjs`).
  - No run reopens an earlier run's store.
- **The lock.** It is the directory `.authority-lock`, holding `holder.json`
  (pid, boot id and start time). It is created with `mkdir`, so a second
  writer is refused, with no expiry or retry (`acquireLock` in
  `lib/strict-authority-file.mjs`).
- **The staged record.** It is an `.authority-<uuid>.tmp` file. It is written
  and synced before being renamed over `human-authority.json`
  (`replaceRecordFile` in the same file). A writer removes only its own temp
  file, and never a lock or another writer's temp.
- **No automatic recovery.** Neither is ever recovered automatically. The file
  header says "Never recover a leftover lock automatically", and
  `inspectLockStore` only reports. A test checks that the store leaves a held
  lock and its holder untouched (`test/strict-operator-recovery.test.mjs`).
- **A staged file blocks nothing.** A stranger's staged file doesn't block a
  commit and isn't read or removed (same test file).

### What the operator can see

Each entry gives the code, what it means, the safe action, and what never to
do. In every case: **never delete `.authority-lock`, `holder.json` or an
`.authority-*.tmp` file by hand while a launcher, or any process it started,
may be alive. Never type a decision code again in a later prompt or run.**

- **`protected-operator-approval-outcome-unknown`**
  - *Means:* you pressed Enter, the launcher passed the approval to the
    authority, and its answer didn't settle whether the approval was
    recorded. The store returns its fixed `unavailable` answer for every
    failure (`lib/strict-human-authority-store.mjs`), so this covers a held
    lock, an unreadable record and a failed write alike. It also covers a
    store that answered `committed` while the run still didn't accept the
    approval (the launcher's own check failed, or the terminal was lost
    after the answer): the record has changed.
  - *Introduced by sts-h8ot,* and offline-tested only
    (`test/strict-operator-recovery.test.mjs`).
  - *Safe action:* at the prompt, before the run ends, type `retry` then
    `yes` to resend the same request (step 3). If retrying doesn't settle it,
    type `end` then `yes` to finish. After the run, record the code and
    "outcome unknown". Check that the final JSON has no `recorded` field. If cleanup is proven, the launcher removes
    the state directory with its store, lock and any staged record
    (`remove_run_dirs` in `test/live/strict-real-seat-launcher.py`, tested
    on temp directories in `test/strict-operator-recovery.test.mjs`). The next run
    starts a fresh store. If the code comes back on a fresh run, **stop and
    report**: a fresh store has no earlier writer.
  - *Never:* type the code again, or remove anything under the state
    directory.
- **`protected-operator-approval-refused`**
  - *Means:* the prompt ended before an answer could leave the outcome
    unknown. That covers a mistyped line, a marked paste, an arrow or escape
    key, Ctrl-C, the 120 s timeout, a code that didn't match ("Nothing was
    recorded" in the console's mismatch copy), or the launcher refusing
    before it reached the authority (`approvalRefusal` in
    `test/live/strict-real-seat-contained.mjs`, tested in
    `test/strict-operator-recovery.test.mjs`).
  - *Safe action:* record the code and start a fresh run.
  - *Never:* type the code into another prompt.
- **`real-seat-evidence-unavailable` without a `leftover` list**
  - *Means:* among other causes, the Node child can die mid-commit without
    sending its result. The composed fixture shows what a kill under the lock
    or just before the rename leaves behind: the lock with the dead holder,
    and possibly a staged record, with the canonical record unchanged
    (`test/strict-control-composed-recovery.test.mjs`, "a server killed in
    crash-under-lock" and "crash-before-rename").
  - *What the launcher does:* with cleanup proven, it removes the whole state
    directory, so nothing is left to recover. That store is never reopened.
  - *Safe action:* record the code and start a fresh run.
- **`real-seat-cleanup-unproven` with a `leftover` list naming a contained-run
  state directory** (`/tmp/skel-wslg-state-*` or
  `/var/tmp/skel-wslg-state-*`)
  - *Means:* the launcher couldn't show that its processes stopped, so it
    deliberately kept the state directory (the `LEFT` comment in
    `test/live/strict-real-seat-launcher.py`). A process from that run may
    still be writing to it.
  - *Safe action:* keep the directory private and retained, as for any
    `leftover`. Run the read-only inspector on that exact directory and
    report its output line:

    ```bash
    node test/live/strict-state-inspect.mjs /tmp/skel-wslg-state-XXXXXXXX
    ```

    For a selected `/var/tmp` root, pass the exact retained path instead:

    ```bash
    node test/live/strict-state-inspect.mjs /var/tmp/skel-wslg-state-XXXXXXXX
    ```

    The inspector accepts the exact full path under either fixed parent; it
    has no state-root option. `/var/tmp` may retain data across reboots.

    It prints one JSON line (sts-wlpe, offline-tested in
    `test/strict-state-inspect.test.mjs`):
    - `lock`: `absent`, `held` (the holder process is alive), `abandoned`
      (that process is gone) or `unknown`. `holderPid` and `holderLive` go
      with it.
    - `stagedRecords`: how many `.authority-<uuid>.tmp` files are staged.
    - `record`: when `status` is `readable`, the committed `phase`, `revision`
      and `admissions` (`live` or `revoked`). Otherwise the status is
      `absent` or `unreadable`.

    It never writes, removes or locks anything. It never prints a code, key,
    capture or file name. It refuses any other path shape, a symlink at any
    level and a directory that isn't private to you (exit 2). Its checks are
    path-based, so a process running as the same user, or root, could swap a
    path between a check and the read. Its result is
    a report, not permission. `abandoned` means only that the lock's holder
    process is gone, not that the run's other processes stopped. Removal stays
    manual and isn't an operator step.
  - *Never:* remove the lock or a temp file, and never attach the directory
    to an issue.

### Recovery the code already does

- **A crash after a durable commit and before the reply.** A fresh server
  answers the console's exact retry from the record and doesn't decide
  twice. See "a server killed after the durable commit loses only the reply"
  in `test/strict-control-composed-recovery.test.mjs`, and
  `test/strict-control-store.test.mjs`. The real-seat prompt offers the H3
  console's `retry` when the console has kept the approval request.
- **A crash under the lock or before the rename.** A fresh server refuses and
  leaves the lock, the holder, any staged bytes and the canonical record
  unchanged (same composed test). Recovery from there is manual, and it is
  not an operator step.
- **The console after a held lock.** The first send shows the unknown-outcome
  copy, which now says "Don't type the code again." If a `retry` again gets
  no usable answer, as it does while the lock is held, the console says so:
  "The service still gave no usable answer, so whether the request was
  recorded is still unknown. Retrying may not help while its storage is
  locked. Type retry once more, or stop the session from the launcher and
  report this. Never type the code again." A resend can also miss
  transiently, for example a slow fsync past the channel's 1 s cap, so one
  more retry stays on offer (sts-qe9v,
  `stillUnavailable` in `lib/strict-control-console.mjs`, tested in
  `test/strict-control-console.test.mjs`,
  `test/strict-operator-recovery.test.mjs` and
  `test/strict-control-composed-recovery.test.mjs`). The launcher prompt
  also shows this warning after a second unavailable answer. The repeated
  retry and the recovery limit are tested offline with a scripted authority
  in `test/strict-real-seat-recovery.test.mjs` (sts-myey).

## 5. Gaps

Each gap has a suggested bead title. Beads are named where one exists.

1. **The page named a window title the WSLg tab doesn't have.** Addressed by
   sts-sj8i (offline-tested only). The page now says "the terminal tab showing
   the SKELETON STRICT CONTROL banner, the one that started the launcher", and
   says that a banner or tab title doesn't prove which tab it is. No terminal
   title is set. Anything that writes to that terminal could set an OSC 0/2
   title, and terminals differ on whether they show it, so a title would add
   a claim without adding proof.
2. **Capture comparison lengths differed.** Addressed by sts-tij9
   (offline-tested only). The page's status line and the terminal's comparison
   prompt now show the same 12-character prefix, from one shared helper
   (`capturePrefix` in `lib/strict-decision-codes.mjs`). The launcher's
   machine checks and the committed record still bind the full capture
   version. The human compared 12 characters before this change too, because
   the page never showed more. The 12-character prefix is only a human aid and
   isn't collision-resistant; the machine checks bind the full value.
3. **Recovery at the real-seat prompt.** Addressed by sts-y2ix (offline-tested
   only). After an unknown outcome, the prompt offers the console's `retry`
   and `end`, and refuses `recapture` because this run has one fixed
   capture. The code is never re-entered. See step 3.
4. **Finish step.** Addressed by sts-qgmi as a documented decision. The
   cleanup in step 6 is the finish, because this witness has no finalize or
   output to hand over. A real finish step waits for protected finalization
   to join the flow (#99).
5. **Timestamped phase markers.** This gap is addressed by sts-56mm and its
   follow-up, which add the opt-in host-only markers described in section 3:
   visible confirmation, the graceful-stop span and explicit aborts. They are
   tested offline only; no seat run has written them yet. The markers go to
   a separate file, not the final JSON. One gap remains: the driver's SIGTERM
   instant inside `stop` isn't marked, because the driver gets no phase log.
6. **The seat records the served read.** X8 measures the remaining interval
   separately in the [headless render fixture](strict-render-gap.md).
   Keep these synthetic observations separate from operator timings. The
   protected window has no debugging channel.
7. **Held locks and staged records are manual.** Addressed by sts-h8ot for
   what the operator can see: see [section 4](#4-recovery-a-held-authority-lock-or-a-staged-record).
   An unknown approval outcome now has its own code,
   `protected-operator-approval-outcome-unknown` (offline-tested only).
   Lock and temp recovery stays manual and isn't an operator step. A
   retained state directory can be inspected read-only with
   `test/live/strict-state-inspect.mjs` (sts-wlpe), and the console's copy
   after a held lock no longer suggests a retry will help (sts-qe9v). Both
   are offline-tested only.
8. **The commit wasn't echoed (addressed by sts-1j7b).** The real seat used
   to discard the console's `Recorded:` line, so the operator never saw which
   capture was committed. It now echoes that line to the control tab. On
   success it also reports the fields under `recorded` in the final JSON.
   This is offline-tested only; no live seat run has shown it yet.
