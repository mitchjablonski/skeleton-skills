# N6 terminal-emulator fixture (#78)

Status: opt-in development fixture only. It runs xterm on a private Xvfb
display that it starts itself. No production entrypoint imports it. It is not a
human observation, it does not run the launcher or driver, and it covers one
emulator. Strict remains `unverified` after a pass.

## What N6 asks for

N6 in [strict-protected-bootstrap.md](strict-protected-bootstrap.md) requires
that no terminal control string from the agent reaches the human's terminal.
The [PTY output filter](strict-pty-output.md) has unit coverage for that. Its
remaining acceptance needs a real emulator. Plain-text output must render as
plain text, and the launcher's withheld-output advisory must be visible in its
own controls. This fixture supplies emulator-side evidence for one emulator.
Each supported emulator still needs a human-observed run.

## Run

On Linux or WSL2 with system Python, Node, Xvfb, xterm, x11-utils (`xprop`),
xdotool and ImageMagick (`import`):

```sh
/usr/bin/python3 -I test/live/strict-terminal-emulator-probe.py \
  --display 91 --evidence /tmp/n6-evidence --node "$(command -v node)"
```

The probe refuses a display slot that has a lock file, a socket path or an
abstract socket. It reads `/proc/net/unix` for that check and does not connect.
Xvfb gets `-nolisten tcp` and a fresh random cookie. The probe writes the
cookie file itself, so no xauth runs. Another process could take
the slot between that check and Xvfb binding. So before any X client runs, the
probe observes two things:

- **The lock.** `/tmp/.X<N>-lock` is a regular file owned by the probe's user
  that names the probe's own running Xvfb.
- **The sockets.** Every listening `/proc/net/unix` entry for the slot,
  abstract or path, has an inode among that Xvfb's socket descriptors in
  `/proc/<pid>/fd`, and at least one such listener exists. The lock alone
  shows only who holds the lock, and libxcb tries the abstract socket first.

A foreign listener or an exited Xvfb stops the probe. Every X client goes
through one of two wrappers, `x_client()` or `x_spawn()`. Each wrapper repeats
both observations immediately before that client starts. This covers every
xdotool poll, xprop and selection read, the screen capture, and each xterm.
Only those wrappers give a child `DISPLAY` and `XAUTHORITY`. Xvfb gets only
`PATH` and `HOME`, so no `WAYLAND_DISPLAY` or session display is inherited. The
xterm version comes from xterm's own screen dump, not from `xterm -version`.

The self-check in
[test/strict-terminal-emulator-probe.test.mjs](../test/strict-terminal-emulator-probe.test.mjs)
reads the probe source with Python `ast` and runs under `npm test`. It
enforces:

- **A fixed `host_env`.** `host_env` is a literal dict without `DISPLAY`,
  `WAYLAND_DISPLAY`, `WAYLAND_SOCKET`, `XAUTHORITY` or `XDG_RUNTIME_DIR`. It is
  assigned exactly once, in `__init__`, and may be read only as an explicit
  `subprocess` `env=` value (`self.host_env` or `self.env if display else
  self.host_env`) or inside the `{**self.host_env, ...}` unpack for
  `self.env`. Nothing may reassign it, delete it, or pass it to any other
  call or expression (such as `dict.update(self.host_env, ...)`).
- **Explicit env.** Every `subprocess` call outside the wrappers passes an
  explicit `env=`. That value is `self.host_env` or a literal dict without
  `DISPLAY`, `WAYLAND_DISPLAY`, `WAYLAND_SOCKET`, `XAUTHORITY` or
  `XDG_RUNTIME_DIR`. The rule covers `run`,
  `Popen`, `check_output`, `check_call`, `call` and any other function. An
  `env=self.host_env` call is display-free only because of the `host_env`
  rule above.
- **No other way to start a process.** `os.system`, `os.exec*`,
  `os.spawn*`, `os.fork*`, `os.popen` and `pty.spawn` are refused. So are
  `import subprocess as …` and any `from subprocess import …`, `from os
  import …` or `from pty import …`.
- **Tool names.** No code outside the wrappers' arguments names a known X
  client tool, whether as a literal name, a path or through `TOOLS[...]`.
- **Keyword-only `display`.** `display` is keyword-only on `spawn`, and only
  `x_spawn` passes it.
- **Check first.** Both wrappers check ownership before anything else.
- **Verdict before saving `results.json`.** `results.json` is written only after
  `summary["result"]` is assigned, so the saved file carries the final verdict.

The self-check catches slips, not deliberate evasion. It does not catch a
`getattr(subprocess, "run")` call, an `importlib` lookup, `getattr(self,
"host_env")` / `vars(self)["host_env"]` aliasing, or a tool name built
from pieces at run time.

The run itself fails unless the xterm version read from the dump starts with
`XTerm(`. A change in the dump format cannot pass silently.

These observations are point-in-time `/proc` snapshots on the dedicated build
box. They are evidence of observed ownership, not a guarantee. A window remains
between each check and the client's own connection, one per client. In that
window the probe's Xvfb could exit and another server could take the slot,
and the client would not notice. On a shared host, an isolated network and mount namespace for the
display would be needed to close it. On the build box the probe stopped before
any X client ran in all three simulated races:

- **A foreign lock planted after the slot check.** The probe stopped with
  `private Xvfb did not take :93`.
- **A fixture-owned abstract listener on `@/tmp/.X11-unix/X94`, bound after
  the slot check.** Xvfb exited and the probe stopped, and the squatter
  received no connection.
- **A lock that names a process the probe started, while another socket owns
  the abstract name.** The probe stopped with `a listener for :94 is not our
  Xvfb's`.

Each xterm and Xvfb runs in its own process group. Cleanup terminates every
group, removes the scratch directories, and reports whether all processes
exited and the display slot is free. Exit 0 means every check passed.

## What it feeds and what it reads

The hostile agent stream is sent in separate writes. It contains:

- OSC 0, 1 and 2 with BEL and ST
- a raw C1 OSC
- OSC 52 clipboard writes, plain and tmux-wrapped
- an OSC 8 link, plus OSC 9 and OSC 1337 notifications
- SGR color, bold and underline
- a CR overwrite and a BEL
- an OSC split across reads
- the alternate screen, clear and home
- a line that forges the launcher advisory
- a final unterminated OSC that hides a tail marker

Four xterm windows run one at a time. Each uses the same resources. Window and
title operations are allowed and `bellIsUrgent` is on, so a missing effect
means the bytes never reached xterm, not that xterm ignored them.

| Window | Path under test |
|---|---|
| `relay_pane` | The witness relay's host filter (`strict-agent-relay-filter.py` and `.mjs`) filters each write. The real agent pane, `strict-real-seat-agent-pane.mjs`, receives the text over its socket and filters it again. This matches the interactive witness path. |
| `raw_pane` | The raw hostile bytes go to the real agent pane. Its own filter is the only one. |
| `unfiltered_control` | The same bytes are sent through `cat` with no filter. This positive control must show every effect, or the run is `inconclusive`. |
| `advisory` | The relay filter's real `finish()` result goes through the real `report_withheld` record (`strict-real-seat-restart.py`). The real `renderWithheldReports` (`strict-real-seat-contained.mjs`) then writes it to its own xterm, standing in for the launcher controls. |

Evidence for each window:

- **Rendered text and attributes.** xterm's own `dump-html()` action is bound
  to F12 and triggered with xdotool. The dump is xterm's screen model, with
  text, foreground colors and bold or underline classes. xterm writes interior
  spaces as no-break spaces, and the probe compares them as spaces.
- **Window properties.** `xprop` reads WM_NAME, _NET_WM_NAME, WM_ICON_NAME and
  the WM_HINTS urgency bit. It reads them before the dump, because focusing
  the window clears xterm's urgency hint.
- **Selections.** A libX11 `XGetSelectionOwner` call reads the CLIPBOARD and
  PRIMARY owners.
- **Received bytes.** xterm's `-l` log records the bytes the emulator
  received.
- **Picture.** A PNG of each window is saved for a reader.

`results.json` in the evidence directory holds every row and property.

## Checks

For both pane windows, all must hold:

- **Plain text.** Every printable marker is visible. CR is not applied, so
  `N6-FAKEN6-REAL` shows. The forged advisory line shows as ordinary text.
- **No sequence text.** The window shows no title, icon, notification or
  clipboard payload, link target, `]52`, `[31`, `tmux;` or ESC. The hidden tail
  is not shown.
- **No effects.** The title and icon name are unchanged. No CLIPBOARD or
  PRIMARY owner exists. The urgency hint is not set. Every cell has the
  default foreground and no attribute class. Text written before the
  clear-screen request is still on screen.
- **Plain log.** The xterm log is non-empty, contains the `N6-BEGIN`,
  `N6-SPLIT-OK` and `N6-AFTER-CLEAR` markers, and contains only printable
  ASCII, CR and LF. The CR comes from the TTY's newline translation.

For the advisory:

- On clean output the relay filter reports nothing.
- On the hostile stream it reports `osc` with a positive count.
- The exact advisory line with that count is visible in the advisory window.
- The line does not appear in either pane window.

The unfiltered control must show:

- the title and icon set by the agent
- a CLIPBOARD owner
- the urgency hint
- a colored cell
- the screen cleared
- ESC bytes in the log

## Build-box run (2026-12-10)

The run used xterm 407 (Ubuntu 407-1ubuntu1), Xvfb on private display `:91`,
Node 24.24.0 and Linux 6.18 under WSL2. Six consecutive runs passed every path check, all seven positive controls and
both cleanup checks. Before that, one run in three stopped with `xterm window
did not appear`. The probe's 10 s window wait was too short there. The wait is
now 30 s and also stops if xterm exits.

Each run records time to window for each xterm in `window_seconds`. That is
the time from launch until xdotool finds the window. In the five runs at the
review-fix head every xterm mapped in well under a second (see the PR for the
numbers). That is with a fresh `HOME` every run, so a cold per-run `HOME` does
not explain the earlier 10 s timeout. The box's load average was 4.8 to 8.7 on
12 CPUs, and another Xvfb display was running there. Transient load is the
likely cause, but this is not confirmed. A timeout can only fail a run.

The relay filter reported `osc` with 31 withheld bytes. The advisory window
rendered:

```text
Agent pane output may be incomplete for worker 1. The filter ended inside OSC with 31 withheld bytes.
```

Afterwards no Xvfb or xterm process remained on the box.

## What this does not show

- **One emulator.** The run covered xterm on Xvfb only. It did not cover
  WSLg, Windows Terminal, GNOME Terminal, the macOS terminals or tmux and
  screen. N6 and N8 still need a human-observed run in each supported
  emulator, including the pinned #79 WSLg window.
- **No pixel reading.** `dump-html` reports xterm's screen model, not pixels.
  The PNGs are for a reader. The probe does no OCR.
- **Sequences without their own positive control.** The raw C1 OSC, the
  tmux-wrapped OSC 52, the OSC split across reads and the final unterminated
  OSC are checked only by absence in the pane windows. The unfiltered control
  shows that some title, icon and clipboard write takes effect, and the probe
  records the title it ended on (`N6-TITLE-SPLIT` on the build box, so the
  split title applied unfiltered). It does not show that xterm would act on
  the C1 or tmux-wrapped forms.
- **Effects xterm lacks.** xterm does not implement OSC 8 links or OSC 9 and
  OSC 1337 notifications. For those, the fixture shows only that their text
  and targets never reached the screen.
- **The forged line.** The forged advisory renders in the pane exactly like
  the real one renders in the controls. The text carries no authority. Only
  the launcher-owned window does, which is N8, and this fixture does not test
  window ownership.
- **No real launcher.** The advisory window stands in for the launcher
  controls. The real launcher, driver, report pipe and restart steps are
  covered by the #300 checks, not here.

## Idle-time notice: evaluation

Today the advisory is an end-of-driver report. The relay asks the filter child
for `withheld()` once, at `finish()`, and the launcher shows it after the
driver stops. An idle-time notice would show withheld output while the run is
still going, for example when a stray OSC swallows the expected reply.

It would let the operator decline sooner. It does not change who decides the
witness: the expected reply and final result already decide it, and a missing
reply is already recorded as incomplete. The costs are:

- **A larger trusted protocol.** The filter child answers only text requests
  and one final status request. An idle query needs a new request kind, and
  the launcher's report format needs a new record kind. Today
  `renderWithheldReports` accepts at most one record per generation, and the
  generations must be in order.
- **False alarms.** A CSI split across reads is normally pending for a moment.
  A notice needs both a quiet period and a byte threshold. Otherwise it fires
  on ordinary progress output.
- **Agent-triggered.** The agent can open and close sequences at will, so it
  can make the notice appear or flap. It cannot choose the text. A notice that
  latches once per generation avoids flapping.
- **Placement.** During the run the control tab carries the restart prompts,
  so a mid-run notice must not interleave with a prompt line.

Recommendation: leave the idle notice out of N6 acceptance. If it is added
later, it should:

- be latched once per generation
- require no emitted text for a quiet period, for example 2 s, and at least
  64 withheld bytes, or any OSC, DCS, APC, PM or SOS string
- travel as its own record kind on the host-only report pipe
- appear only in launcher controls, between prompts

This fixture's advisory window would check its rendering unchanged, as long as
it keeps the plain ASCII format.
