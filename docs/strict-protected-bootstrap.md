# Protected launcher bootstrap and control PTY contract (#147)

Status: **disabled contract for review, not an implementation, adoption or
runtime verdict.**
- **No adoption.** It adopts none of H0, H1 or H3. It claims no human
  authentication, no supported profile, no production activation and no
  release.
- **PTY isolation is an experimental candidate.** It narrows who can type
  into the control window. It does not prove that a human typed a decision.
- **Nothing here is current evidence.** Every lifecycle fault and every
  negative control below is a **requirement for tests still to be written**.
- **No working launcher yet.** The [entry point](#launcher-entry-point-and-phase-adapters)
  exists, but it refuses because no phase has an adapter. Codex cross-reviews
  this document.

It builds on:
- the inherited command channel ([strict-human-channel-transport.md](strict-human-channel-transport.md), #145);
- the runtime receipt ([strict-runtime-receipt.md](strict-runtime-receipt.md), #144);
- the durable human authority ([strict-human-authority-store.md](strict-human-authority-store.md));
- the console ([strict-control-console.md](strict-control-console.md));
- the decision listener ([strict-decision-listener.md](strict-decision-listener.md));
- the H3 proposal ([strict-human-channel.md](strict-human-channel.md)).

## Who owns what

| Part | Owner process | Created by | Reachable from the agent? |
| --- | --- | --- | --- |
| Launcher | the human's own login session, outside any sandbox | the human | no |
| **Durable history directory** (enrollment, authority record and journal, capture store) | launcher | launcher, on first enrollment; reopened on later launches; mode 0700, outside the workspace, never mounted into the agent | **no** |
| **Scratch directory** (per-launch working files, sockets' bookkeeping, probe output) | launcher | launcher, **fresh for every launch**; an existing path is refused | **no** |
| Authority process (durable human authority, one enrolled project and session) | launcher child | launcher | **no** |
| Control process (console) and the control PTY | **depends on the candidate below** (open blocker). Under B: a launcher child and session leader on a launcher-made PTY. Under A: the console runs in the human's existing terminal; that PTY predates the launcher and is shared with the human's shell session | the human's terminal (A) or the launcher (B) | **no** |
| Decision listener (127.0.0.1, protected origin) | launcher child, host network namespace | launcher | **no** |
| Control↔authority link | an unnamed socketpair (#145 framing, exactly four methods) | launcher | **no** |
| Launcher→console control link (hand over a fresh socketpair on reconnect or idle timeout) | **open**: not defined yet | launcher | **no** |
| Launcher→authority link (for example `endSession` when the control window is lost) | **open**: not defined yet; it can't reuse the console's connection | launcher | **no** |
| Listener↔authority code issuance | **open**: #145 has no issuance operation (below) | — | **no** |
| Agent sandbox (pinned CLI) | launcher child in **separate PID, mount, user and network namespaces** | launcher | — |
| Agent PTY | agent sandbox | launcher, with an output filter in between | the agent's own only |

**The control window mechanism is an open blocker.** A real terminal emulator
creates its own PTY and is the console's parent. gnome-terminal's server and
Windows Terminal don't inherit the launcher's descriptors, and `wt.exe` can't
receive Linux descriptors at all. So "launcher child on a new PTY reached by
socketpair" can't simply be a new emulator window. Two candidates to choose
between before implementation:

- **A (proposed). The launcher's own terminal is the control window.** The
  human starts the launcher in a terminal; that terminal's PTY becomes the
  control PTY, and the console runs in the foreground there.
  - **The agent's window.** The agent's PTY is launcher-created (`openpty`).
    It is shown in a second window through a relay that carries **both**
    output and the human's input to the agent, so it isn't display-only. That
    second window is a new emulator too, and hits the same descriptor-handoff
    problem. Because the agent's window is untrusted, its relay may use a
    named or otherwise less protected endpoint. The rule against named
    endpoints applies to the control side only.
  - **Departure from H3.** This differs from the H3 assumption of "a fresh
    terminal or window that only the launcher owns". The control PTY was
    created by the emulator before the launcher started.
  - **Prerequisites and residuals.** Every process in that terminal session
    shares the controlling terminal, so it could `TIOCSTI` into it or read
    from it: earlier background jobs, and anything started from that shell.
    Under the residual-trust rule these are trusted human processes, so this
    isn't a hole, but A requires starting from a **clean terminal** with no
    other jobs. Running the launcher inside tmux, screen or an IDE terminal
    adds those programs to the trusted set (they can read and inject); either
    refuse it or record it as a residual per profile.
  - **WSL.** Showing the agent's window on WSL still needs a terminal (open
    question 1).
- **B. A launcher-made PTY handed to an emulator that accepts one** (for
  example `xterm -S`). Few emulators support this, and none on the Windows
  side.

Either way, a named endpoint is not an acceptable workaround for the control side.

**Namespace separation.** The required profile is:
- PID, network, IPC (X11 MIT-SHM), mount and user namespaces;
- a new session (`--new-session`), so the agent's PTY is never the control
  window's controlling terminal;
- a **new devpts instance** (`--dev`). `--dev-bind /dev` is refused, because
  under the host devpts the same uid could open the control window's
  `/dev/pts/N`, write fake output and read what the human types;
- `--die-with-parent`.

PID and devpts isolation alone don't remove host loopback or abstract-socket
reach. Only the network namespace does.

**What the agent receives:**
- its own PTY;
- the workspace mount;
- the model-relay descriptor (X4);
- an explicit, minimal environment;
- the descriptors its runtime itself opens (Node, for example, opens some at
  startup).

That last group is checked against an **inspected allowlist** measured on the
pinned runtime. It isn't assumed to be stdio only. The control is
launcher-side: descriptors are closed before exec (`close_range`). A check
run inside the agent is a fixture probe of that, not the control itself.

**What it never receives:**
- any descriptor for the control PTY, the authority, the listener, or either
  directory;
- the launcher's environment;
- display, session-bus, WSLg, Wayland or X11 sockets or variables;
- browser profiles.

**Residual trust, unchanged from the H3 proposal and the decision page doc.**
"Not reachable from the agent" assumes:
- the human's own processes are trusted, including Windows-side processes on
  WSL, which can reach the listener and read `\\wsl$`;
- host git doesn't run agent-written config (X15). If it does, every negative
  control below is bypassed.

**Dependencies the agent can't influence.** The authority's protected
dependencies (`captureStore`, `observeUnderLock`, its clock and entropy) live
in the launcher's processes, outside anything the agent can reach.

## Durable history versus scratch

**Durable history** holds the enrollment, the authority record and journal,
and the immutable captures.
- **Restart and replay need it.** Same-id lookup after a lost reply depends
  on it, so ordinary cleanup **never removes it**.
- **Reopening it** must find the expected enrollment. Missing or corrupt
  enrolled state refuses, and a new epoch is never started silently (#124).
- **After a crash, reopen is expected to refuse.** A crash mid-operation leaves
  the store's holder lock, and the store never expires or unlinks it on its
  own. Recovery then goes through the outside-host recovery process in
  [strict-human-authority-store.md](strict-human-authority-store.md), not
  through an automatic reopen.
- **Rollback isn't detected.** The store can't prove it wasn't rolled back to
  an older copy. Anti-rollback is a separate external gate (X11), not a
  current capability.

**Scratch** is per-launch and disposable.
- **Created fresh:** a path that already exists is refused.
- **Cleanup:** removed after a clean shutdown. If cleanup can't be proven,
  the scratch is **retained** and the launcher reports it. Durable history is
  never touched by that cleanup.

## Enrollment and session metadata

Enrollment uses the store's real API: the full initial V2 `state` and
`policy` that `createHumanAuthorityStore` requires. Its digests must match an
initial capture already stored in the capture store, so bootstrap captures
before it enrolls (step 3). Enrollment and session metadata
**never** carry:

- authority keys or key material;
- approval codes;
- tokens;
- tab bindings.

The rest of the design depends on where each item lives:

- **Keys** are generated inside the authority process (32 bytes from
  `crypto.randomBytes`, per #124) and never leave it.
- **Codes** reach the listener through a **separate issuance capability that
  doesn't exist yet**. #145 supports exactly `verifyAndCommit`, `recapture`,
  `endSession` and `state`, so issuance can't be expressed as an existing
  #145 call. Its operation and schema stay **open**, and need independent
  vectors and cross-review before implementation.
- **The console** never sees a code except the one the human types.
- **The authority's durable record is private history, not metadata.** Its
  record file keeps every epoch key and, in the command ledger, the codes the
  human typed, so a same-id retry returns the original result. It lives in
  the durable history directory, which only the authority may open (N9).
  That directory's lock and temporary files count as private history too.
  `test/strict-metadata-secrets.test.mjs` checks the metadata side (N11).

## Bootstrap sequence

Each step either succeeds or refuses the whole launch.

1. **Preflight.** Collect a runtime receipt (#144) and check the prerequisite
   observations. Receipt unavailable, or a prerequisite missing, means
   refuse. A receipt identifies an observed configuration. It grants no
   support (X12, X13).
2. **Directories.** Reopen the durable history directory, or create it on
   first enrollment, checking ownership, mode and filesystem. Then create a
   **fresh** scratch directory; an existing scratch path is refused.
3. **Initial capture and authority.** Capture the workspace into the capture
   store (the first capture may be empty or partial; the first real review is
   a human Recapture, per the decision page doc). Then start the authority and
   open, or create and enroll, the store with the full state and policy, under
   the reopen rules above.
4. **Control process.** Start the console on the control PTY, using candidate
   A or B above.
5. **Readiness.** Over the control↔authority socketpair, the console's
   `state()` must answer. Any failure refuses. The
   [enrollment binding proposal](strict-enrollment-binding.md) distinguishes
   the launcher's binding from the state observation and defines its test cases.
6. **Listener.** Start it and check that it answers. Then open the page in a
   **fresh, launcher-owned browser profile** (C20). Merely printing the URL for
   the human to paste into their normal browser isn't offered in protected
   mode: it would be a fallback that defeats C20. Code issuance stays open.
7. **Agent.** Only once the authority, console and listener are all ready,
   start the agent sandbox with the required profile, the inspected
   descriptor allowlist, the filtered PTY and the minimal environment.

**No fallback (X18).** If any step fails:
- the launcher reports the failure on the control window, or on its own
  stderr if no control window exists yet;
- it stops everything it started, under the stop rules below;
- it retains or removes the scratch directory under the cleanup rule, and
  never touches durable history;
- it **never** starts the agent in default or unconstrained mode as a
  fallback.

## Launcher entry point and phase adapters

`lib/strict-launcher.py` is the opt-in supervisor for the sequence above. **It
only refuses:** `preflight` and `directories` are attached as default-refusing
adapters (`lib/strict-launcher-preflight.py`, `lib/strict-launcher-directories.py`)
and all other slots are empty, so it stops at `preflight` with
`prerequisite-unavailable`. It is not a supported launcher, and nothing in
`skel` starts it. Run it as `/usr/bin/python3 -I -S lib/strict-launcher.py`.

**Approval-only command.** `/usr/bin/python3 -I -S lib/strict-launcher-approve.py` will be
where a person approves a skeleton, with no agent running. **It only refuses:** every slot
is empty, so it stops at `preflight`.
- **Same supervisor, own table.** Its phases are `preflight` to `browser`, then `stop`.
- **No `agent` or `restart`.** The supervisor never runs a phase outside the command's
  fixed list, even if a table holds an adapter for it.
- **A wrong list refuses** at `preflight` with `evidence-invalid`, before any adapter runs. It
  must keep the launcher's order, without repeats, and may leave out only `listener`,
  `browser`, `agent` and `restart`.
- **No switch between the two.** Neither command takes an argument or reads the
  environment, so the file that is run decides.

**Filling the approval table.** `make_approval_table(host=..., terminal=...)` in
`lib/strict-launcher-approval-table.py` returns every phase of that command, or `None` unless
both inputs are complete. **Nothing calls it**, and the command's own table stays empty.

| Input | What it is |
| --- | --- |
| `host` | `preflight`, `directories` and `pins`, as `make_host` returns them, but made for this command: the approval preflight, `preflight_schema` set to its record, and the selection from the enrollment record. The private parent must be on tmpfs |
| `terminal(context, phrase, capture)` | The person's own terminal. The console phase calls it once, before it owns anything. It shows the phrase and the capture's first 12 digits, asks its questions through `context.wait_for_human()`, and returns the factory for `make_console()`, or `None` to refuse |

- **The phrase** is four random words, made when the table is built, so build it once per
  launch. Only the terminal and the window adapter get it. It is never published.
- **The terminal leaves nothing open itself.** The factory opens it again, and its `release`
  puts it back. The factory can't ask anything: signals wait while it runs, and the phase's
  clock runs.
- **A terminal that is gone counts as released.** Closing it is how a person leaves without
  approving, and restoring it then fails with `EIO` or shows `POLLHUP`. `BorrowedTerminal.release()`
  now treats both as released (`True`), and blocks `SIGTTOU` so a background process group does
  not stop there before protected teardown.
- **Unproven exit still restores the terminal.** `BorrowedTerminal.open(..., context=context)`
  registers `context.restores_terminal(restore)` before calling `tty.setraw`. The callback only
  restores mode (never closes) and becomes a no-op as soon as `release()` or an open rollback
  clears the restore descriptor slot before closing it, so it can never act on a closed or reused
  FD.
- **Approval-table wrapper:** `make_borrowed_terminal(...)` and the default `terminal(context,
  phrase, capture)` in `lib/strict-borrowed-terminal.py` match `make_approval_table(host=...,
  terminal=...)`, returning `None` cleanly on refusal or invalid inputs without leaving any FD open.
- **The display and the private folder are checked early,** before the record is opened. The
  seat check runs first in `preflight`, and `directories` must leave a private folder on tmpfs.
  A missing display or a folder on disk then refuses there, and the record isn't touched. The
  browser phase checks both again, against the same first look at the display. So WSLg must not
  restart in between.
- **A failure after input opens leaves the record `open`.** The listener and the browser start
  after that point. So a window closed before the page loads, or a display that changed since
  `preflight`, needs an operator, though nothing was decided. This has to change before a person
  uses it: nothing settles such a record today.

**Published phase records (`sts-eezz`).**
- `preflight` publishes `{"schema": "strict-launcher-preflight/v1", "runtimeFingerprintSha256": ..., "runtimeReceipt": ..., "node": {"path", "sha256", "version", "allowSelfOwned"}, "browser": {"path", "sha256", "allowSelfOwned"}, "pins": {"clientSha256", "clientEntrypointSha256", "nodeSha256", "bwrapSha256"}, "seccomp": {"check": "x13-seccomp", "arch", "programSha256"}, "display": {"check": "n4-display"}, "isolation": {"interop": True, "mnt": True, "session_bus": True, "browser_opener": True, "display": True}}`.
- The approval command has its own preflight, `lib/strict-launcher-approval-preflight.py` (not attached). It publishes exactly `{"schema": "strict-launcher-approval-preflight/v1", "node": {"path", "sha256", "allowSelfOwned"}, "browser": {"path", "sha256", "allowSelfOwned"}}` after the full preflight's own Node and browser checks. It runs no X13, isolation or display check and takes no receipt, because no agent runs in that command: those checks ask whether the agent's sandbox can reach something. The selectors take this record only for the approval command and the full one only for a fill, so the lighter check never stands before an agent. The directories phase takes one schema too, `preflight_schema`, the full one unless the approval host names its own, so a fill refuses this record at the second phase, before anything is created.
- **Preflight observers (`sts-21k3k` PRs 1–3, unattached).** `lib/strict-launcher-observers.py` provides the shared headless Bubblewrap probe runner (`run_sandbox_probe`), `make_seccomp_observer`, `make_isolation_observer`, `make_display_observer`, and `make_runtime_observer` (no launcher slots attached; `strictState` stays `unverified`).
  - **Shared probe runner:** Callers pass the sandbox's own `sandbox_args` via `validate_sandbox_args` (which rejects `--`, `--seccomp`, `--args`, `--add-seccomp-fd`, and their `=` forms) rather than keeping a second copy. Both `bwrap` and the inner Python binary are verified via `strict-pinned-exec.py` before execution. `run_sandbox_probe` requires `context.own_child` / `context.NotAcquired`, bounds waits by `context.remaining()`, and treats non-`NotAcquired` start failures and unproven process-group teardown as `cleanup: "unproven"` rather than masking them.
  - **Seccomp:** On hosts without `AF_VSOCK`/`io_uring`, `filtered_filters > control_filters` distinguishes filter attachment while the filtered probe's errnos confirm refusal under that filter.
  - **Isolation:** Interop checks inspect both `WSLInterop` and `WSLInterop-late` without executing any Windows binary (not even as a positive control): unreadable or malformed handlers refuse fail-closed, and when flag `F` (fix-binary) is set the kernel holds an open handle from registration time so interpreter path absence inside the sandbox is **not** counted as evidence (isolation rests on `/run/WSL` and env absence plus X13 vsock refusal). Real desktop/session-bus sockets are checked with `stat()` only (connect probes target observer-owned synthetic sockets only); non-`ENOENT`/`ENOTDIR` host `stat()` errors, failed temp-dir cleanup, and failed positive controls refuse fail-closed (`step-failed`).
  - **Display:** `make_display_observer` reuses `run_sandbox_probe`, checks `REQUIRED_DISPLAY_PATHS` (plus any canonical `extra_display_paths`) with `stat()` only, connects only to an observer-owned synthetic abstract socket, and verifies all eight `DISPLAY_ENV_VARS` via the `--clearenv` control. With no display path present on the host, the bind positive control rests on the synthetic `display-sentinel`. Failed temp-dir cleanup or unproven probe cleanup surfaces as `cleanup: "unproven"` so `make_preflight` poisons teardown.
  - **Runtime:** `make_runtime_observer` verifies all four executable digests against `pins` via `strict-runtime-digests.py` and opens pinned descriptors via `strict-pinned-exec.py` before running any `findmnt` or `--version` command. `findmnt` runs **outside** the sandbox from its pinned open descriptor; every `--version` command runs inside the Bubblewrap sandbox from `/proc/self/fd/<fd>` (empty env, no network, fresh `/home` and `/tmp`, duplicating `bwrap`'s fd when measuring `bwrap --version`), without the seccomp filter so "no network" does not cover `AF_VSOCK`. It requires `--die-with-parent` and `--unshare-pid`/`--unshare-all` so a hung client cannot outlive `bwrap`, never caches across calls, and maps `DigestCleanupFailed` or unproven helper teardown to `{"kind": "cleanup-unproven"}` so `make_preflight` poisons teardown.
- **Display isolation (`#231` slice 4).** `lib/strict-desktop-display.py` provides two stdlib-only checks:
  - `evaluate_display_preflight(observation)` (wired into `preflight` via `observe_display`, required before publishing `strict-launcher-preflight/v1`) requires Linux, proven `cleanup == "stopped"` (`"unproven"` poisons launcher teardown to `"unproven"`), zero leaked display/desktop environment variables with a matching positive control, `ENOENT`/`ENOTDIR` on `/tmp/.X11-unix` and `/mnt/wslg` with `control_present == True`, and `ECONNREFUSED` on a synthetic abstract listener with `control_result == "connected"`.
  - `check_agent_display_isolation(pid, *, allowed_socket_inodes=())` and `check_agent_sandbox_display(pids, *, allowed_socket_inodes=())` inspect `/proc/<pid>` read-only (`readlink`, `lstat`, `dir_fd` + `O_NOFOLLOW` path walks, `environ`, `fdinfo`, `mountinfo`, and `net/*` tables — **never** connecting to any live WSLg, X11, Wayland, Pulse, or session-bus socket) to confirm separate `net` and `mnt` namespaces, absent display/desktop env vars, absent `/tmp/.X11-unix`, `/mnt/wslg`, `/run/WSL`, and `/proc/sys/fs/binfmt_misc/WSLInterop` paths in `/proc/<pid>/root` without following intermediate symlinks (any symlink along those paths refuses), no open descriptors on those paths (including ` (deleted)` suffixes) or their ancestor directories (`/`, `/tmp`, `/mnt`, `/run`, `/proc`, `/proc/sys`, `/proc/sys/fs`, `/proc/sys/fs/binfmt_misc`), no foreign-mount directory descriptors (checking `fdinfo/<n>` `mnt_id` against `/proc/<pid>/mountinfo`), and no socket descriptors absent from the agent's own `/proc/<pid>/net/*` tables unless explicitly allowlisted by inode in `allowed_socket_inodes`.
  - **Residual limits and requirements for callers:** the netns check compares namespace IDs only (it does not verify that the sandbox has only `lo` and no external route); the path walk checks the fixed `SANDBOX_DESKTOP_PATHS` rather than comparing `mountinfo` devices for display folders mounted at alternate paths (can share `mountinfo` parsing with `lib/strict-launcher-seat.py` in a follow-up); descriptor checks inspect `/proc/<pid>/fd` only, not per-thread `/proc/<pid>/task/*/fd` tables; sandbox coverage depends on the caller-supplied PID list (nothing in `lib/` enumerates sandbox PIDs yet, and under `bwrap --unshare-pid` callers must include the sandboxed command PID(s), not only `bwrap`'s host supervisor or PID 1 reaper); and `XDG_RUNTIME_DIR`, `WSLENV`, and `DBUS_SESSION_BUS_ADDRESS` are refused even when set to private sandbox paths, so the agent must not set them.
  - This covers only the Linux host preflight report and `/proc` snapshot at check time; it does not rule out Windows-side capture/input tools or other unsandboxed X11 clients of the same user. Strict status remains `unverified`.
- `directories` publishes `{"schema": "strict-launcher-directories/v1", "storePlan": {"storeParent", "project", "scratch", "agentHome": "fresh-tmpfs", "writableBinds": (scratch,)}, "privatePath", "leftovers", "projectIdentity": {"dev", "ino"}, "history": {"root", "authority", "captures", "policy", "firstEnrollment"}, "stagePath", "workspaceStage"}` after rejecting `first_enrollment=True` on restart, refusing any `privatePath` longer than 50 UTF-8 bytes before creating anything (Chrome profile socket path limit), running the read-only durable history check through `lib/strict-pinned-exec.py` (verifying and executing one open Node descriptor as an owned child), creating fresh `0700` `scratch` and host-only `privatePath` (for the browser profile; never listed in `writableBinds` or mounted in the sandbox, refused on overlap with store/history/project/scratch/Node) with descriptor-based no-follow teardown, and verifying `WorkspaceStage.prepare()` (F3) against the owned scratch descriptor as the last gate before `history`. `privatePath` is retained whenever scratch is retained (after a failed `stop` phase, `store-outcome-unknown`, or unproven cleanup), so the browser phase must not rely on its removal to destroy the review URL.

**Directory names (`sts-w55t`).** The host gives two fixed parents, `scratch_parent` and
`private_parent`, which can be the same directory. Each must exist, be owned by this
user with mode 0700, and have safe real directories above it. Every launch, and every
restart, makes new directories under them, `s-` and `p-` plus eight random hex digits.
A taken name refuses. `privatePath` can be 50 bytes in all, so its parent can be 39.

A launch that keeps its files doesn't block the next one. `leftovers` lists the launch
directories that were already there, but not a file or link with such a name. Nothing
opens, reuses or deletes them, so they pile up until a person removes them. No phase
shows the list to a person yet. It can include a launch that is still running, because
nothing here tells the two apart.

**Where Node may be (`sts-p3cw`).** No folder above Node may be writable by its group
or by others, even with the sticky bit, as `/tmp` has. Node and every folder above it
must also be root's, so **a normal nvm install under a home folder is refused**, as it
was before this rule. It passes only with `allow_self_owned_node`, which is for tests:
the agent may run as the same user and could replace it.

The refusal is `evidence-invalid` and doesn't say why. What to do:
1. Install Node as root, from the system's packages or by unpacking the official archive
   under `/opt`. Give `tar` the `--no-same-owner` option there: as root it otherwise keeps
   the owner IDs stored in the archive, which can be a normal user's. Changing the owner of the nvm copy isn't enough, because its folders
   are still the user's.
2. Run `namei -l <path to node>`. Every entry must be root's, none may be a link, and
   none may have `w` for group or others.
3. Give the host that path, and approve the SHA-256 of that file.

nvm can stay for everyday work. Only the launcher needs the root-owned copy.

**The browser binary (`sts-ilrg`).** The host names the program itself, such as
`/opt/google/chrome/chrome`. `/usr/bin/google-chrome` is usually a link to a shell
script that starts the real program. Both the link and the script are refused as
`evidence-invalid`, and the refusal doesn't say why. The fix is to name the ELF file the
script runs. A missing file or folder is `prerequisite-unavailable`.

Two ways to trust that file:

| | Misses | Cost |
| --- | --- | --- |
| Approve one SHA-256 | Everything else Chrome loads from its directory: libraries, resources, the crash handler and the sandbox helper | Every update refuses until someone approves the new digest. Updates are frequent, so that becomes a habit |
| Accept a root-owned file | Anything root installs: another program at that path, an old or vulnerable version, a bad update | None on an update |

**Preflight uses ownership.** The agent runs without root, so it can't replace the file
or add to its directory. An approved digest would add protection only against root,
which can also change the launcher. The check is the one Node gets: canonical path, a
regular file owned by root, and not writable by others, with real root-owned
directories above it, outside the excluded roots. No directory above it may be writable
by its group or by others, even with the sticky bit: anyone could add a library beside
the browser there. It must also be ELF. That is prerequisite (a) in
`docs/strict-real-desktop-launcher.md`.

`allowSelfOwned` is for tests, which can't make root-owned files. It also accepts a
file and directories owned by this user, and sticky directories further up. The host
must leave it off, because the agent may run as the same user.

Preflight also publishes the digest it saw. It isn't compared with an approved one. It
ties the launch to one file, so an update partway through refuses, and the next launch
accepts it.

**Not checked:**
- that the file is a browser, its version, or the owner of each file beside it;
- the filesystem it is on. Ownership means something only if the agent can't mount,
  remount or write to that filesystem by another route, such as a disk image it owns or
  a Windows drive. Only paths under `/mnt` are refused.

**Long-lived pinned spawn (`sts-wump`, `sts-cg84`).** `lib/strict-pinned-exec.py` provides `spawn_pinned_executable`, `own_pinned_child`, and `make_pdeathsig_preexec` alongside `run_pinned_helper`. Long-lived spawns require an ELF binary, validate every descriptor in `pass_fds` with `os.fstat(fd)` before opening the executable (so a closed descriptor cannot collide with the executable fd), set `FD_CLOEXEC` on the verified binary descriptor in `preexec_fn` so the child never inherits its own executable descriptor (while keeping explicit `pass_fds` such as the listener update pipe inherited), close the parent's descriptor in `finally`, and map pin/spawn refusals to `not_acquired` (e.g., `context.NotAcquired`) when provided. `own_pinned_child` always starts a new session (`start_new_session=True`). `run_pinned_helper` also sets `FD_CLOEXEC` for ELF executables and transfers stdio without reaping the leader early. Process-group `stop`/`exited` callbacks keep the leader unreaped via `os.waitid(os.P_PID, pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)` until no other member belongs to the process group or session, send `SIGKILL` to the group and rescan before reaping (blocking forking descendants from slipping past the scan), and latch the handle so a later `stop` never signals a reused PGID. `exited()` returns `False` only while the leader runs. After that it returns `None` until every other member is gone, so a leader that dies while a descendant lives is lost at the next check, and `stop()` can still prove the exit. When other code calls `poll()` or `wait()` on the handle first, `exited()` also returns `None` (so `lost_child()` detects the dead child and stops before the next phase), `stop()` skips signaling, and teardown reports `unproven`. Descendants that call `setpgid()` stay visible via session ID (`exited()` never returns `True`, though `os.killpg` only signals the leader's process group); descendants that call `setsid()` escape group and session tracking.

Two limits on that proof:
- A descendant that calls `setpgid()` and keeps forking can be missed, because its next
  child may start behind the scan.
- On a machine that mounts `/proc` with `hidepid`, every helper refuses with
  `step-failed`. Other users' processes are listed there but can't be read, and each
  counts as a possible member. Nothing checks for this mount, so the refusal doesn't
  name it.

**Lifecycle.** The first nine phases of `PHASES` are the startup trace. When an
owned lasting child exits, the person's confirmed end arrives, or a signal arrives once the session is running, the
launcher closes admission and runs `stop`. It then proves every owned exit
itself. Nothing restarts after a confirmed or unreadable end. A confirmed end also
makes the listener exit, which the launcher may see first, so after a lost child it
waits up to 1.5 seconds for the frame, with admission already closed. After a signal it takes only a frame that is
already there. `restart` runs only after that proof, and is followed by a new startup
trace from `preflight`. If `restart` publishes no proof, it refuses with
`evidence-invalid` before that. The proof will be a fresh, single-use
`StopHandoff` binding. This replaces the whole generation, unlike the older
in-session checkpoint (#99), which kept the console and authority running. Nothing can request a restart yet, so the command never
runs that slot. A signal during startup refuses instead.

**Attaching an adapter.** Put the function in `lib/strict-launcher-<phase>.py`,
load it there with `runpy.run_path(str(_LIB / "strict-launcher-<phase>.py"))`,
and set its slot in the `_ADAPTERS` table, in a reviewed change. The table is the
only source of adapters. Update the test that expects every slot to be empty.

| Part | Contract |
| --- | --- |
| Call | `adapter(context)`, on the main thread. No threads, no fork without exec, no signal handlers or timers. |
| Reply | Exactly `{"phase": context.phase, "ok": True}`, or `{"phase": ..., "ok": False, "code": ...}` with a code from `strict-bootstrap-plan.py`. Anything else is `evidence-invalid`. Put no details in it. |
| Earlier results | `context.publish(value)` once; later phases read `context.published(phase)`. After a restart only `context.reopen_proof()` remains. |
| Children | `context.own_child(start, stop, exited, lasting=True)`. `stop` must force the exit. `exited` returns exactly `True` only for a proven exit, descendants included, and `False` while running. Use `lasting=False` for a helper that should finish. |
| Admission | `context.own_admission(close)`, registered before it opens. `close` invalidates local admission synchronously and returns exactly `True`. It must not wait on a durable `endSession`. After any other answer, error or timeout the launcher skips `stop` and `restart`, forces teardown and keeps scratch as `unproven`. |
| Stop | The `stop` adapter starts the physical stop itself. An ordinary stop never waits for the authority first. A [finalizing stop](strict-launcher-agent.md#the-finalizing-stop) first confirms the revocation, for at most a third of the time left, and then stops the agent whatever the answer. |
| Scratch, mounts, descriptors | `context.own(acquire, release)`. `release` returns exactly `True` once the resource is gone; anything else is `retained`. |
| Files with the review URL | `context.holds_review_url(forget)`, before the URL is written. After a refusal's teardown, `forget` tries again to remove it and returns exactly `True` if no file can hold it. After any other answer the operator is told that it may remain. |
| The person's terminal | `context.restores_terminal(restore)`, once, in the console phase, before its mode is changed. See "Teardown" below. |
| Failed acquire | Raise `context.NotAcquired` only if nothing was created. Any other error makes cleanup `unproven`. |
| Durable writes | `with context.mutation():` until acknowledged, in store phases only. Leaving it any other way gives `store-outcome-unknown` and keeps scratch. |
| Terminal input | `context.accept_input(send)` permits one attempt during readiness. An interrupted send may already have allowed input. |
| The person's end | The `console` phase calls `context.watch_end(report)` once. In `stop`, `context.session_end()` is `ended` only for the exact frame through end of file, `absent` for none, and `invalid` for anything else. It is fixed before `stop` runs. `ended` is the person's choice and not proof that the authority revoked: `stop` must check that separately. No slot uses it yet. |
| Agent execution | `context.release_agent(send)` permits one separate attempt in the agent phase after the [waiting namespace checks](strict-launcher-agent.md). Both calls mark the outcome uncertain before sending. Only a proven stop settles it. A fresh generation gets new gates. |
| Deadline | `context.remaining()` gives the seconds left. Cap every nested wait with it: the existing report reader defaults to 6 seconds, longer than the 5-second `readiness` phase. The provisional limits are in `_DEADLINES`. |
| Human answers | `context.wait_for_human(poll)` has its own limit, stops if a lasting child exits, and is refused during a write. `poll` must not block. Recheck state afterwards. |

`preflight` may only observe: it can own a short helper, and nothing else. The
`agent` phase must own a lasting child.

**Deadlines.** The clock is steady and counts suspend. A deadline or signal
raises once inside the adapter. Never catch `BaseException`: an adapter that does
and carries on can't be stopped from here. It also can't interrupt an
`acquire` or `start` in progress, a system call the kernel won't interrupt, or C
code that doesn't return. Those refuse once they finish, so keep them short.

**The whole launch** has no deadline of its own. These limits bound it:
- **Startup:** the nine phase limits add up to 200 seconds.
- **Human waits** are extra, at most 600 seconds each. Nothing limits how many a phase makes.
- **The session** has no limit.
- **Stop and restart:** 30 and 15 seconds, the same kind of phase limit.
- **Teardown:** 10 seconds for all exit proofs together. Added to that, at most 2 seconds
  for each admission closed, each child forced to stop, each thing released and the
  terminal. There
  is no overall limit, because nothing limits how many of those there are.

These aren't hard limits. The launcher stops a call by raising in it, which can't
interrupt an `acquire()`, a system call the kernel won't interrupt, C code that doesn't
return, or an adapter that catches `BaseException`. Cleanup that a call runs while it
is being interrupted isn't timed either.

**Teardown.** Every refusal, exception and signal takes the same route: close
admission, stop children newest first, prove every exit, then release the rest
newest first. All exit proofs share one deadline. Every unproven child still gets
its own forced stop, even if that deadline has passed. If any exit, admission or acquire is unproven, nothing is released
and the report says `unproven`. A SIGKILL of the launcher runs none of this, so
each child still needs its own parent-death handling.

**The person's terminal is the one exception.** At the very end of every teardown, also an
`unproven` one, the launcher calls the registered `restore` once, for at most 2 seconds.
Otherwise a raw terminal would be left in the worst case, with a message that is hard to read.
- `restore` only puts the terminal's mode back, and must be harmless if that was already done.
  It must not close, remove or stop anything else.
- The launcher ignores its answer, error or timeout, so the report stays the same. A failed
  restore isn't reported.
- It also works from a background process group: the launcher blocks `SIGTTOU` meanwhile, which
  would otherwise stop it before it could report.
- A process that survived may still read the terminal or change its mode again.

**Refusal text.** Node renders it, from `/usr/bin/node` or `/usr/local/bin/node`
only. `PATH` could name a program from the workspace, which would run with the
launcher's rights. Without a usable Node the fixed Python text is printed. That
stays so until host configuration supplies a verified Node path and digest. It
will never come from `PATH`, the workspace or an operator-supplied executable.

**Not shown yet:** any real phase, namespace or client. The tests use injected
adapters and plain child processes.

## History phase

`lib/strict-launcher-history.py` is a **provisional** adapter, for Codex to take
over or review. **Its slot is still empty.** It only reopens history. It never
enrolls, and it starts nothing that outlives it.

**What it does.** It runs the pinned Node three times, each time as a one-shot helper
(`lib/strict-launcher-history-helper.mjs`):
1. **Inspect** only reads. It checks the project's enrollment record first, then the mount, a
   leftover authority lock, saved stop requests, the enrollment pin and the selection.
   It can only refuse.
2. **Open** first takes the project's lease, which changes its record from `closed` to `open`.
   Only then it runs `reopenSelectedHistory`, and `checkRetainedStopReceipt` if an earlier
   session ended. So of two launchers started together, only the one with the lease touches the
   history's locks. Only all of these together can accept. They take locks and sync, so this
   step runs inside `mutation()`. If the mount's approval has to change, it closes the record again.
3. **Close** runs at teardown. It reopens the history at the final selection and then changes
   the record back to `closed`.

**Two versions, fixed in code by each command's table:**

| | `history`, for an ordinary launch | `approval_history`, for the approval-only command |
| --- | --- | --- |
| Opens a record closed at | `fill` | `skeleton` |
| Closes it at | The selection it opened | The final selection that `stop` published, or the one it opened after an early failure |
| If the record is at the other phase | Refuses, and says to approve the skeleton first | Refuses, and says to start an ordinary launch |

The wrong command is found by **Inspect**, so it leaves the record `closed`. The refusal is
`prerequisite-unavailable`, and one fixed line on standard error says which command to run.

**Used-up approval codes** are found by **Inspect** too, in `approval_history` only. A session allows
a fixed number of wrong codes, commands and journal entries. At any of these limits the authority
gives no more codes, and only a new session can be approved. So this phase refuses with
`prerequisite-unavailable` and says so in one fixed line, the same for every limit.
- **The record is never opened,** and no authority starts.
- **Any doubt that Inspect can see comes first.** A leftover lock, a failed read, another selection
  or an `open` record refuses with its own code.
- **It is checked once, before the lease.** If another run used up the codes between this check and
  the lease, the authority refuses with `store-outcome-unknown` and the record stays `open`.

**The approval's final selection** reaches the release through `closeAt(selection)`, which only
`approval_history` publishes. `stop` calls it once, after the authority has proved its final
state.

**An early failure closes the record unchanged,** in both versions and by the same rule. Early means
that terminal input never opened, so no command can have reached the authority. The launcher
enforces this: it runs no release after a later refusal, a failed `stop`, an uncertain write or an
exit that isn't proven. In those cases the record stays `open`. Either way, the close first
compares the selection with the locked history.

The exception is a `holdsLease()` check that didn't answer `True`, for example because a signal
such as Ctrl-C arrived during it. The record then stays `open`, even though input never opened.

**Only this phase's own release closes the record.** No other phase or host callback may,
including the agent phase's `host.retire`: a second close fails, and one made before every exit
is proven would let another launcher in too early.

**When the record stays open.** Every later launch then refuses with `evidence-invalid`, and
**no operator command exists yet to settle it**:
- **Any unknown outcome** once the lease may have been taken, in any phase.
- **An exit that isn't proven,** or a launcher that dies. The close doesn't run then.
- **A history that moved on.** The close reopens the locked history at the final selection, and
  refuses if it holds anything else.
- **An approval run that failed after input opened,** or whose `stop` proved nothing, even if
  nobody approved.
- **A close that fails** or takes more than 8.5 seconds. It is never retried. After a failed
  startup the launcher reports `retained`. After a normal stop it reports `step-failed` with
  `unproven` cleanup.
- **A close or lease check whose helper isn't proven gone.** Each helper is registered with interrupts
  blocked, so no signal can come between its start and its owner. After the close it is stopped
  and its exit checked, also with interrupts blocked. Without that proof, or if anything
  interrupted the release, the launcher releases nothing older and reports `unproven`. That
  also blocks a restart.

**What settling an open record takes.** A person needs this, and none of it is in a launch's own
folders:

| Needed | Where it is |
| --- | --- |
| Which launch holds the lease, the selection it opened, the project, the store and any earlier stop | The project's record in the enrollment index |
| A leftover lock on the record | The enrollment index |
| What the history says now: phase, revision, versions and journal, and any leftover lock | `history-v1/authority-v1` in the store |
| The captures it names | `history-v1/captures-v1` in the store |
| The mount approval, any leftover `.approval-lock`, and the policy it is checked against | `history-v1/mount-policy-v1` in the store, and the operator's own policy file |
| Stop requests and receipts, after an ordinary launch | `stop-requests-v1` and `stop-v1` in the store |
| An earlier stop's request and receipt | The same two folders in the earlier session's store, which the record names |
| That every process of the launch has exited | Nowhere. Check it on the host |

`directories` refuses a store that overlaps the scratch or private folder, and this phase refuses
an index that does.

**After a failed close whose helper is proven gone, the scratch and private folders are gone.**
The launcher goes on releasing them. Its report can still say `retained`, or that it kept its temporary files: that then means
only that the record is `open`.

**Host inputs.** `pins(context)` returns exactly these. Without it the phase refuses.

| Input | Value |
| --- | --- |
| `selection` | The eight fields `reopenSelectedHistory` takes, including `authorityInstanceId`, the enrollment pin |
| `projectIdentity` | The enrolled project's `path`, `dev` and `ino`. No stored record holds them |
| `enrollmentIndex` | The host's one directory of project enrollment records, outside the stores, the project and the scratch space. An earlier session's saved stop comes from the record, never from the caller |

**Published:** `enrollment` (the object every later phase must pass on), `selection`,
`projectIdentity`, `captures` (the checked capture store path), `lease`, `enrollmentIndex` and
`holdsLease()`. `approval_history` adds `closeAt(selection)`.

**`holdsLease()`** runs the helper again, only to read the record. It returns `True` only if the
record holds this launch's lease. After any other answer, an error, or none within 5 seconds:
- it always answers `False` and never looks again;
- the lease is never closed, whatever happens later.

The 5 seconds cover the helper itself. Hashing the pinned Node file comes first and can't be cut
short by them, so a very slow disk can take longer. The phase's own limit still applies.

**What it doesn't promise:**
- **One moment only.** It takes no lock, so nothing stops a change right after it. Other launchers
  are kept out because they can't take an `open` record, not because of this check.
- **Nothing about the history itself.** That is checked under its own lock, when it is opened.
- **Nothing about programs that ignore the record.**

| Refusal | Cause |
| --- | --- |
| `prerequisite-unavailable` | No pins, no usable operator mount policy, a first enrollment, no enrollment record, the wrong command for its phase, used-up approval codes, or a busy record. Busy can be another launcher or a lock left by a crash. This phase can't tell, and doesn't try again |
| `evidence-invalid` | An enrollment record that isn't `closed`, can't be read or holds other pins. Another pin, selection, project or mount; a missing or corrupt record; permissions that stop it being read; an ended session; a first enrollment after a restart |
| `store-outcome-unknown` | A leftover lock, any saved stop request beside this history, an unconfirmed earlier stop, a storage error, or any failed, late or malformed "open" |

**What isn't remembered:** an unknown outcome before the lease is taken, such as a failed
read in "inspect" or an "open" that never ran. The next start forgets it. No authority,
console or agent had started by then.

**Project changes it can't see:**
- a directory deleted and recreated that gets the same inode number at the same path;
- a disk image or snapshot restored with the same path, device and inode;
- any change to the files inside. Only captures cover content;
- a swap after `directories` looked.

It can also refuse an unchanged project, because device numbers may change across a reboot.

#### First skeleton enrollment (unattached)

The outside host calls `enrollFirstSkeleton(input, prompt)` from
`lib/strict-launcher-first-enrollment.mjs` only for an explicitly requested
first enrollment. Ordinary launch and restart never call it. Supply the final
`plan`, private `enrollmentIndex`, owned open project directory `projectFd`,
stable `projectId`, fresh `sessionId` and `reviewRoundId`, and the host's
human authority `policy`. The host keeps the descriptor open and the project
quiescent for the call. The synchronous trusted prompt confirms the mount.
Approving the captured skeleton remains a separate human decision.

After consent the adapter checks the project descriptor again, captures the
project and records the attempt before creating history. It stores the capture,
persists the prepared instance pin before installation, then reopens the exact
history after releasing the mount lock. Only then can the index become
`closed` with a revision-zero skeleton. An approval launch must still take a
lease and independently reopen it.

| Result | Host action |
| --- | --- |
| `enrolled` | Continue to a separate approval run. |
| `approval-declined` | Stop. No project reservation was made. |
| `history-refused` | Check the inputs, mount policy and project. This call did not reserve a project. |
| `enrollment-unavailable` | Inspect the existing record and lock. Never adopt a history or replace its key. |
| `history-reconciliation-required` or no answer | Stop and preserve the index and history for reconciliation, even if the lock disappeared and the record now looks closed. |

This adapter does not establish seat trust, create successor sessions, or
carry write uncertainty across processes. Those are separate host obligations.

#### Project enrollment index (unattached)

`lib/strict-launcher-enrollment.mjs` supplies `openLauncherEnrollment(directory, projectId)`
for the outside host. The host must pin one private, pre-provisioned 0700 ext4
directory across launches, outside scratch, projects and histories. The index
keys records and writer locks by project ID. The host must assign exactly one
stable ID per project across stores. Different IDs have independent locks.
The index is neither a rollback anchor nor proof of the contents of a history.

1. `read()` returns `{status, record, locked}`. The lock observation is separate
   from the record. It is true for any entry at the lock path, even before the
   first write, false if absent, and null if the check itself failed. It cannot
   establish that a lock is stale or that a record is durable. Only an absent
   record with no lock permits first
   enrollment with explicit `predecessor: null`. A successor needs the exact
   ended predecessor after independent stop verification. The host calls
   `beginEnrollment({sessionId, storeParent, projectIdentity, predecessor})`
   before creating history, then `pinEnrollment(attempt, initialSkeleton)` before
   `install()`. The one-time CAS pins the exact eight-field skeleton selection at
   revision 0 (the initial authority contract) and returns the pinned enrolling
   record. Call `finishEnrollment(pinnedAttempt, selection)` with that record and
   the exact pinned selection after verifying the installed history. Finishing
   removes `pinnedSelection` and returns true. An interrupted enrollment
   stays unavailable to launch.
2. `take({selection, projectIdentity, storeParent})` changes closed to open and
   returns a fresh JSON lease. Its `savedStop` is null on first enrollment,
   otherwise the predecessor's store and stop pins, even for approval-only
   launches. Only a writer
   lock collision reports `busy`. A persistent open lease needs reconciliation.
   Neither `read()` nor `check(lease)` writes or acquires a lock. A true check
   is a point-in-time comparison, and the host must still reconcile history.
3. Serialize admission with retirement. After proven exit and locked comparison,
   `close(lease, finalSelection)` pins the same session and authority instance.
   Only `end(lease, stopPins)` records a terminal transition, after independent
   proof of the synced stop and exit. The stop instance identifies the receipt
   store, distinct from the authority instance. The pins must match the leased
   round. After a reshape, close with the new selection before a later launch
   can end that round.

Only `close` and `end` wait for contention, for up to 250 ms of retries on
known pre-write lock collisions. This lets a competing launch finish its
refusal. No retry removes a lock or repeats a write.

A lost reply or `store-outcome-unknown` requires outside-host reconciliation.
Never expire locks or infer success from a subsequent read. A release can fail
after its lock disappears. The host still needs to carry this uncertainty
across processes before attaching the adapter.

#### Enrollment reconciliation (read-only, unattached)

`lib/strict-launcher-reconcile.mjs` provides `inspectLauncherReconciliation`
and `formatReconciliationReport` for outside-host diagnostics only.
`RECONCILE_MUTATION_ENABLED` is `false`: no mutation, lock removal, directory
creation, storage repair, or `fsync` runs during inspection, and mutating
actions stay disabled until Claude and Codex agree how host shutdown proof
binds the exact observed attempt/lease and processes.

- An unobservable lock (`locked: null` or failed directory check) is reported
  as `unknown`, never inferred unlocked, and fails closed.
- After inspecting project identity, history, locks, and authority, the
  enrollment record and its lock are read a second time. If either changed
  (or the second read failed), inspection returns `changed-during-inspection`
  with retry guidance instead of reporting two moments as one. Even two
  matching reads do not prove shutdown or authorize a write.
- A held history lock (`.authority-lock` or `.approval-lock`) on a pinned
  enrolling, `closed`, `open`, or `ended` record is reported as
  `hold-history-locked` (a writer may be in progress; retry without removing
  locks) rather than a drift or mismatch. Unpinned `enrolling` records with
  existing `history-v1` continue to report `block-abort-unpinned-history`.
- Unreadable enrollment records advise trying the inspection again before
  treating the result as an incident, because a healthy write may be in
  progress. Absent-history observations use `observed-*` names
  (`observed-unpinned-enrollment-absent-history`,
  `observed-pinned-enrollment-absent-history`) and say "observed absent"
  rather than implying permission to act.
- Matching `closed` and pinned `enrolling` states are factual observations
  only (`observed-closed-match`, `observed-pinned-enrollment-match`). An
  unlocked exact match never proves the last write or lock release was
  acknowledged and does not verify mount approval, capture bytes, or
  predecessor stop receipts; launch still requires independent host
  confirmation and locked protected-history verification.
- Any existing `storeParent/history-v1` entry (including an empty directory,
  file, or symlink) or uncertain absence blocks abort while the enrolling
  record continues to block new enrollment. Preserve the index and history
  untouched and seek outside-host recovery; never adopt, move, rename, or
  delete them.
- `ended` states remain diagnostic (`observed-ended-revoked-match`,
  `diagnostic-ended-authority-mismatch`, `diagnostic-ended-mismatch`).
  Mismatched revoked authority identity or selection context is distinguished,
  and successor enrollment still requires independent verification of durable
  stop evidence against `stopPins`.
- For successor attempts, `savedStop` is not the previous `ended` record;
  recommendations never promise rollback to it.
- For an `open` lease, a newer authority revision is never inferred as settled;
  those cases stay diagnostic pending a separate recovery proof.
- `strictState` remains `unverified`.

**Questions for Codex.** The numbers are fixed, because #75 refers to them.

Blocks attaching this slot:
- **1.** Where do the enrollment pin and the project identity live, who writes them at
  enrollment, and who updates the selection after each commit?
- **3.** A new launcher process has no memory of an unknown outcome. Where is it recorded?
  **Answered:** the enrollment record stays `open`.
- **4.** How does the host learn of an earlier saved stop without being told? This phase
  can only see requests beside its own history. **Answered:** from the enrollment record.
- **6.** Who does the first enrollment, and in which phase?
- **7.** Who keeps other writers out between this check and the authority opening the store?
  **Answered:** the lease, against other launchers. Tools that ignore the record aren't kept out.

Blocks `restart`:
- **5.** A receipt matches only a revoked session, and only a live one can be reopened. So any
  saved request beside a live history refuses. Is that right?

Blocks the `authority` and `console` slots:
- **9.** `stage_generation` starts the authority and the console in one call. Which phase owns it?
  **Answered:** one call for each phase, `stage_authority` then `stage_console`, once
  ([#75 comment](https://github.com/mitchjablonski/skeleton-skills/issues/75#issuecomment-7878017115)).

Can wait:
- **2.** `withProtectedHistory` answers `history-reconciliation-required` for both a definite
  refusal and a storage error, and `history-refused` can hide a failed sync. This phase
  calls both unknown. The mount and filesystem checks also hide read errors, which
  show up here as a missing policy or `evidence-invalid`. Can the library tell them apart?
- **8.** `bind_stop_reconciliation` runs Node by path, not through `run_pinned_helper`. Should it change?
- **10.** Should the project identity leave out the device number, as the mount approval does?

## Authority phase

`lib/strict-launcher-authority.py` is an unattached adapter. **Its slot is still empty.**
It needs no host inputs: everything comes from the earlier phases.

**What it does.** It creates the update pipe, then uses `stage_authority` to start
`lib/strict-launcher-authority-worker.mjs` as an owned lasting child with no console. The
worker calls `serveSelectedAuthority`. The phase passes only if the worker opened exactly
the selection that `history` published.

**It never observes the workspace.** Nothing proves that the workspace is quiet while a
launch runs, so nothing is captured then:
- **Approved fills only.** A skeleton is refused before the worker starts. The approval-only
  command has its own rule. See "Approving a skeleton" below.
- **A reshape is answered `unavailable`.** It changes nothing in the history, but it closes the
  updates. After that this launch can only end the session, and its cleanup is `unproven`.

**What the next launch does today:**
- **After a refused reshape or an ended session** `history` refuses with `evidence-invalid`,
  every time, because the enrollment record is still `open`.
- **No operator command exists for either case.** Settling the record by hand is A3's open part.

**The history lease** is checked with `holdsLease()` before the worker starts, and by the agent
phase's `LaunchAdmission` before every start. A failed check refuses, isn't retried and leaves
the enrollment record `open`. See "History phase" for what a check doesn't promise.

**Before the slot can be attached,** the open record needs an operator command. See "When the record
stays open".

**Published:** `schema` (`strict-launcher-authority/v1`), `stage` (the `AuthorityStage`, for
`stage_console`), `process`, `binding` (as opened), `updates` (the read end of the pipe) and
`retire`.

**What the process holds:** its console channel, a private link to the launcher and the
pipe's only write end. Only in the approval command it also holds the project directory. In an
ordinary launch it has no file or directory of the workspace open. It has no environment, terminal or identifying argument. It
starts no other process, so its own exit is the whole proof.

### Approving a skeleton

The approval-only command uses the same phase as `approval_authority`. **Its slot is still empty
too.** Each command's table fixes in code which of the two it uses. These are the differences:
- **Skeletons only.** Anything else is refused before the worker starts.
- **It can observe the project.** The launcher opens the enrolled directory and checks its device
  and inode against `history`'s `projectIdentity`. The worker inherits that handle and captures
  from it, never from a path. So replacing the directory later can't change what is captured.
  But the enrollment record can't be closed while that path names another directory, so it
  then stays `open`.
- **The first committed approval ends the run.** The worker sends the reply, reads no further
  command, proves the history settled and exits. That ends the session loop, and `stop` runs.
- **Nothing else ends it.** After a wrong or stale code, or a recapture, the worker waits for the
  next command. If nobody approves, the run ends when the person closes the terminal.

**The approval stands** even if its reply or the listener's update is lost. Only the state that
`stop` publishes says what was recorded.

**The project needn't be quiet,** because no agent runs and the fill is copied from the stored
capture. An approval captures again and is refused as stale if anything changed.

**The lease** is checked before the worker starts, in the same way. No agent is admitted here, so
there is no second check. Once every exit is proven, the record closes at the state that `stop`
published: the `fill` after an approval, or the skeleton, recaptured or not. Then the next
ordinary launch can open the `fill`.

**When nothing was decided:** a failed capture, for example of a project that holds a link or an
unreadable file, is refused as `capture-failed`, and `endSession` is rejected as
`invalid-transition`. Neither writes anything, and the record closes unchanged.

**What is still missing:**
- **Nothing gives the person a code yet.**

### Retiring the authority

`retire(seconds)` asks the worker to finish, and waits for the proof. It never signals the
worker. It returns exactly:

| Field | Value |
| --- | --- |
| `schema` | `strict-launcher-authority-retirement/v1` |
| `settled` | `True` only if everything below was proven |
| `binding` | The final ten fields if settled, otherwise `None` |
| `code` | `None` if settled, otherwise a code below |

1. The launcher half-closes the link. The worker finishes the command in progress, then
   closes the console's channel and the update pipe.
2. It reopens the selected history under the lock, syncs it, and compares it with the last
   binding it knows. A commit whose outcome it never learned is another revision, so it fails.
3. It sends one last reply and exits with status 0.

| Code | Meaning |
| --- | --- |
| `late` | No full proof in time. The worker may still be running |
| `link-failed` | The link broke, or the reply wasn't valid |
| `updates-close-failed` | Closing the update pipe failed. The worker remembers it and reports it here, so it is known even when the listener is dead. If that report fails too, the code is `exit-failed` |
| `history-unsettled` | The history isn't live at the last known binding, or the store answered a command `unavailable` |
| `exit-failed` | The worker exited with another status, or was killed |

- **The first answer is final.** A later call returns it again, including `late`.
- **It ends the console's channel,** so call it only once the agent's exit is proven. Only a finalizing
  stop calls it first: the session is already revoked, and nothing is decided on that channel any more.
- **One owner decides that the worker is gone.** `retire` and teardown use the same exit
  check and the same final answer. `retire` returns `settled` only once the exit status, 0, is
  cached in `process.returncode`.
- **An ended session settles only when asked for.** `retire(seconds, ended=True)`, for a
  finalizing stop, settles only a revoked session with the same pins, checked under the same
  locks, and answers with the schema `strict-launcher-ended-authority/v1`. Teardown then expects
  that too. Plain `retire(seconds)` never settles one.
- **Nothing settles after the store answered a command `unavailable`.** Its write may have
  failed halfway, and the binding needn't show it: a counted wrong code doesn't change it. No
  later success clears this. A refused reshape counts too, though it wrote nothing. A command
  refused because the updates were already closed never reached the store, so it doesn't count.
- **Future work:** a contract for a session that changed in another way, such as a reshape.

**When the worker ends otherwise:**
- **Teardown** retires it the same way, with 1.5 seconds, and kills it after that. If the
  history wasn't settled, cleanup is `unproven`, never `stopped`.
- **It retires itself** when the console's channel or the link closes.
- **The kernel kills it** when the launcher dies, even if it is stopped or the console lives on.
- A kill during a commit can leave the store's lock. Nothing here clears it. `history` then
  refuses until an operator has reconciled it.

| Refusal | Cause |
| --- | --- |
| `prerequisite-unavailable` | An earlier phase's record is missing, or no Node |
| `evidence-invalid` | A skeleton in an ordinary launch, or anything else in the approval command. A project directory that isn't the enrolled one. No lease check from `history`, another Node file, or Node inside the workspace or store |
| `step-failed` | Node didn't start |
| `store-outcome-unknown` | The lease check didn't answer yes, or the worker didn't open exactly the selection. Opening takes locks and syncs, so every failure there is unknown |

### Stopping an approval

`lib/strict-launcher-approval-stop.py` is the `stop` phase for a run that approves a skeleton
with no agent. **Its slot is still empty.** An ordinary launch keeps its own `stop`,
which must prove the agent's exit first.

1. It checks that the run opened a skeleton, at the selection that `history` published.
2. It retires the authority, as above. That also ends the console's channel and the listener.
   The authority's answer has no instance ID, so this phase copies it from the opening
   selection. The proof that it's the same instance is the worker's own recheck of the store.
3. It publishes `schema` (`strict-launcher-approval-stop/v1`) and `selection`, the final state with
   the same eight fields as `history`'s. It also gives that state to `history`'s `closeAt()`.

**Accepted final states:** the one the run opened, or a higher revision of the same project,
session, round and authority instance. That is a recapture if it is still a skeleton, and an
approval if it is a fill.

**Not proven here:** that any process other than the authority has exited. The launcher proves
that next, and only then may the history lease be closed with `selection`.

**What the command then says.** One fixed line, chosen only from the phase in `selection`, so
it's the same however the session ended, Ctrl-C included:

| Exit code | Meaning |
| --- | --- |
| 0 | Approved: the final state is a fill |
| 1 | A refusal, or the result couldn't be read. Never assume an approval |
| 2 | Wrong usage. Nothing was started |
| 3 | Stopped cleanly, but not approved |
| Any other | Unknown, for example after a signal killed the command. Never assume an approval |

**If the codes were used up during this run, the line for exit code 3 still says to run the command
again.** The launcher can't know better: the authority's final state holds no counts. The console
has already refused further codes, and the next run says that only a new session can be approved.

If the line can't be printed, as with a full disk or a closed pipe, the exit code stays the
same. Ctrl-C is ignored once the run has ended.

| Refusal | Cause |
| --- | --- |
| `prerequisite-unavailable` | No `history` or `authority` record |
| `evidence-invalid` | The run didn't open a skeleton, or the authority opened another state |
| `store-outcome-unknown` | The authority didn't settle, or its final state isn't an accepted one |

Once terminal input has opened, the launcher reports every refusal as `store-outcome-unknown`.
After a refusal from this phase the files are kept, and an operator has to look at the
history. The launcher can also refuse after this phase succeeded, if an exit isn't proven or
a release fails. In the second case the scratch directory is gone. If the failed release was the
lease's, see "What settling an open record takes" under "History phase".

## Console phase

`lib/strict-launcher-console.py` and `lib/strict-launcher-console-worker.mjs`
are provisional adapters (**`sts-r6in`**). **`lib/strict-launcher.py` still
has `None` in its `console` slot**, nothing in `skel` imports them, and
strict status remains `unverified`.

- **Borrowed terminal (`#231` slice 3).** `lib/strict-borrowed-terminal.py`
  implements Candidate A (borrowing the human's dedicated `/dev/pts/<N>` tab)
  without attaching any slot:
  - `check_clean_terminal_session(tty_fd)` scans `/proc` read-only (`stat` with
    `errors="replace"`), defaults to `require_foreground=True` (along with
    `prepare_borrowed_terminal` and `BorrowedTerminal.open`), requires our own
    `tty_nr` to match `tty_fd`, allows
    only our own process and our direct parent when that parent is the session
    leader (the normal case when started from an interactive shell tab), and
    refuses any other live process sharing the session or controlling TTY or
    any unreadable same-UID metadata.
  - `run_preconsole_prompts(tty_fd, ..., context=...)` flushes type-ahead
    (`TCIFLUSH`) before each question, runs the 7 cooked-mode operator
    attestations (`yes\n` / `yes\r\n` only, matching
    `docs/strict-real-desktop-launcher.md` section 4), and prints the window
    title, capture prefix, and CSPRNG discriminating phrase (3 to 5
    space-separated words matching `strict-launcher-browser.py`'s `_PHRASE`
    and `isWindowPhrase()`). `prepare_borrowed_terminal(..., context=context)`
    runs these checks and prompts from `select(context)` through
    `context.wait_for_human(poll)` (never inside `open()`), so they stay off
    the console phase deadline and remain interruptible, and discards unread
    input (`TCIFLUSH`) in an inner `try/finally` around `run_preconsole_prompts`
    only — after terminal validation and the clean-session check succeed — so
    refusal, timeout, and interruption flush our terminal without masking the
    original exception and without touching queued input on a refused terminal.
  - `BorrowedTerminal.open()` keeps a private `O_CLOEXEC` duplicate FD solely
    to flush unread raw-mode input (`TCIFLUSH` + `TCSAFLUSH`) and restore and
    verify all original `termios` attributes (`restored == original`) in
    `release()` — even after `closeAfterSpawn` closes the child-facing stream —
    and returns the exact descriptor dict `make_console()` expects
    (`acquireCtty: False`, `closeAfterSpawn: True`, idempotent `release`). It
    registers `context.restores_terminal(restore)` **before** calling
    `tty.setraw` (clearing the shared restore-FD slot before closing on both
    `release()` and open rollback so `restore()` can never act on a closed or
    reused FD), blocks `SIGTTOU` around mode changes, treats closed tabs
    (`EIO`/`POLLHUP`) as released (`True`), sets `entered_raw = True` before
    `tty.setraw`, converts `termios.error` to `BorrowedTerminalError` (an
    `OSError` subclass), and flushes/restores on every setup error before
    re-raising. `make_borrowed_terminal(...)` and the default
    `terminal(context, phrase, capture)` match `make_approval_table`.
  - Operator attestations are the operator's word, not independent proof.
    Strict status remains `unverified`.

**What it does.** It validates the published `preflight` Node pin, `directories`
excluded roots, the staged `AuthorityStage` (merged `stage_authority` /
`stage_console` from `#602` in `lib/strict-protected-generation.py`), and a
host-supplied raw PTY **factory** (zero-argument callable returning a
`PrivateTerminal` or descriptor dict with a callable `release`, owned via
`context.own` so even interrupted acquisition such as `SIGTERM` during setup
releases it; a terminal factory must close what it opened before raising
`OSError`; ready-made dicts and `PrivateTerminal` instances passed directly
are refused, and `_release_terminal` returns `True` only after a proven
release — never falling through on a missing callback). It also
allocates and owns a dedicated gate pipe plus a duplicate of the PTY slave
descriptor for the readiness-side input admission signal (`#75` comment
`7878656616`). It then calls `stage_console(stage, launch_console, refresh=True,
launch_check=True, end_report=True)` and starts `strict-launcher-console-worker.mjs` through
`own_pinned_child(..., lasting=True)` with `make_pdeathsig_preexec()`
(`PR_SET_PDEATHSIG` = `SIGKILL`), empty environment, `cwd="/"`, and only the
seven staging descriptors, the terminal descriptor, and the gate pipe read end
inherited (9 descriptors total).
- **Published value:** the `Generation` returned by `stage_console`, with its
  initial report unread, both `restart` (readiness) and `launch` (agent
  admission) challenge pipes open, and a single-use zero-argument
  `generation.accept_input()` attached before `publish()`.
  `generation.close_reports()` and the gate resources are owned on the
  launcher's teardown stack (closing the gate read end in the parent right
  after spawn so only the worker holds it).
- **Non-destructive liveness check:** checks both `authority` and `console`
  survival with `os.waitid(WEXITED | WNOHANG | WNOWAIT)` rather than `poll()`, so
  neither `stage.authority` nor `console` is reaped externally and
  `own_pinned_child`'s exit-proof latch stays intact (teardown reports
  `stopped`, not `unproven`, when an exited child is proven gone).
- **Parent-death cascade (`#75` comment `7860463153`):** if the launcher dies
  (even while the console is `SIGSTOP`ped), `PR_SET_PDEATHSIG` kills the
  console, closing the unnamed socketpair so the authority reads EOF and exits.
- **Readiness-side input gate (`#75` comment `7878656616`, `#609`):** the
  console worker starts **no** read on `terminalFd` before its readiness reply
  (`restartReportFd`) closes after a live initial report and it receives exact
  byte `0x01` followed by EOF on `gateFd`. `generation.accept_input()` checks
  that both peers are still running (non-reaping), runs
  `termios.tcflush(TCIFLUSH)` once through its duplicate slave descriptor,
  writes exact `0x01`, closes the gate writer and duplicate slave, and returns
  literal `True` (single-use; later calls or errors return `False`). Empty EOF,
  malformed bytes, extra data, or data arriving before readiness closes refuses
  admission with no banner and no terminal reads. Only after admission does the
  worker print `CONTROL_BANNER` and attach an epoll-backed `tty.ReadStream`
  (not a blocking `fs.createReadStream` threadpool read), so an idle console
  exits promptly when the authority dies or `finish()` runs, without requiring
  a keystroke. The `launch` challenge remains unused for `#604`.
- **The confirmed end (`sts-rvsyl`):** the seventh staging descriptor is this
  generation's own one-way pipe, which only the console can write. Once the
  person confirmed `end` and the authority answered `admissions-revoked`, the
  worker writes the fixed frame `end-confirmed` and a line feed, and closes the
  pipe. Nothing else sends it, and no frame is sent after an unknown answer. The
  adapter hands the reader to `context.watch_end`.

**Terminal boundary checks.** The adapter requires an open, unbuffered
`io.FileIO` wrapping a character device under `/dev/pts/<N>` (fd `> 2`,
`os.isatty`, owned by `os.geteuid()`, not overlapping `/mnt` or excluded roots),
opened `O_RDWR` without `O_NONBLOCK`, in raw mode (`ECHO | ICANON | ISIG` all
cleared). When `acquireCtty=True` (Candidate B, launcher-created
`PrivateTerminal`), mode must be owner-only (`st_mode & 0o077 == 0`) and
`TIOCSCTTY` runs in `preexec_fn` after `setsid()`. When `acquireCtty=False`
(Candidate A), world access is refused (`st_mode & 0o007 == 0`).

**What is not proven here.** This adapter does not attach a visible terminal
emulator window, does not defend against `TIOCSTI` or hostile same-UID
processes, does not prove human origin for typed input, and does not provide
durable pending-request recovery across console loss. Note also:
- **Unread terminal backpressure:** if nothing reads the PTY output side and the
  kernel buffer fills, writing the banner or session output can block the
  worker so the `launch` challenge times out and refuses safely.
- **Candidate A terminal restoration:** nothing in this adapter yet restores
  raw mode on exit or teardown for a borrowed Candidate A terminal.
- **Test stand-in authority:** the stand-in in `test/strict-launcher-console.test.mjs`
  does not implement `retire(seconds)` (`#75` comment `7878477217`).

**Decisions & open questions (`#607` `7878608852`, `7878625759`, `7878783617`):**
1. **Candidate A vs Candidate B:** B stays the private rehearsal; A is the
   proposed first human seat (dedicated clean terminal, no `TIOCSCTTY`,
   explicit host ownership and restoration, foreground/session qualification
   before attachment). Both stay disabled.
2. **Candidate A session model:** confirm foreground/session qualification
   before attachment (`own_pinned_child` uses `start_new_session=True`), and
   decide who owns raw-mode restoration.
3. **Pre-readiness PTY input policy:** implemented via Codex's `accept_input`
   gate pipe (`#75` `7878656616`, `#609`). Open follow-up from Claude: because
   `tcflush` cannot clear bytes still buffered inside the human's terminal
   program, consider requiring a fresh word shown after the banner before
   accepting a decision if a paste is split in two (awaiting Codex's decision).
4. **Worker inside `project`:** the worker path check currently excludes
   `storeParent`, `scratch`, and `privatePath`, but does not exclude `project`.
   Open question: should `worker` inside `project` also be refused?
5. **`stage_authority` / `stage_console` split:** confirmed and merged in
   `#602` (`fb5a3502`).
6. **Non-terminal residuals & `allowSelfOwned`:** residuals confirmed;
   `preflight` remains the only `allowSelfOwned` source.

## Listener phase

`lib/strict-launcher-listener.py` is a draft adapter. **Its slot is still
empty**, because it needs values that no earlier phase publishes yet.

**What it does.** It starts `lib/strict-launcher-listener-worker.mjs` as an owned
lasting child in the host network namespace. The worker loads one capture by
digest and serves the [decision listener](strict-decision-listener.md) on
127.0.0.1. Before publishing, the adapter binds a tab, checks the authenticated
state answer against the selected binding, and revokes that tab.
- **Link:** requests and one-time URLs use a private socketpair. Alongside it
  the worker inherits only the read end of the update pipe and, for an optional
  approval opening, a second read end. It gets no environment or terminal.
  Nothing identifying appears in its arguments.
- **Parent death:** the kernel kills the worker when the launcher dies, even if
  the worker is stopped or busy. It also exits when its link closes.
- **Published:** `process`, `generation`, `port`, `mint(seconds, phrase)` for the
  browser phase, and `viewed(seconds)`, which is true once after the latest
  URL's tab loads the capture.

**Agreed inputs.** None is published yet, because those phases aren't attached:

| From | Value | Why |
| --- | --- | --- |
| `preflight` | Its `node` record: path, digest and `allowSelfOwned` | The worker runs from the open file that was checked against the digest, through `own_pinned_child`. No record, or a missing or unreadable file, is `prerequisite-unavailable`. Any other difference is `evidence-invalid`. Never looked up in `PATH` |
| `history` | Absolute capture store directory | The capture is read by digest |
| `authority` | The ten-field `binding` its attachment returns: protocol version, ids, round, phase, selected pair, approved pair and revision, from one locked read | `state()` omits the ids, round and approved pair |
| `console` | The `Generation` object | `StopHandoff.bind_reopen` requires the listener to carry the same one |
| `authority` | `updates`, the read end of the update pipe, as an unbuffered file object | See "Updates" below. The phase refuses anything else, and closes the launcher's copy once the worker has its own. Then a write after the listener dies fails at once |
| `readiness` | The `Report` it publishes, read directly and never selected | The binding is a startup snapshot and can already be stale. The phase refuses unless phase, revision and both selected versions match and admissions are `live` |

Only the report that `readiness` made is accepted, by its sequence `-1`. One from
`launch_report()` is refused: that challenge belongs to the agent phase. The report's
age isn't checked.
The report has no round or approved pair. Those come only from the binding, and
are trusted because the revision matches within the pinned authority. A commit
after the report isn't caught here. The agent phase rechecks before the agent
starts, and updates (below) cover the page.

The authority publishes its own phase names. The adapter maps `skeleton` to the
page's `scaffold` and `finalized` to `done`, and refuses any other name.

**Approval opening.** The default selection keeps `pendingNotes` true and
offers no code. A host can additionally supply `approval` with these fields.

- `pipe` is the read end of a separate, completed anonymous pipe from the
  pinned authority. The launcher must first verify that the writer succeeded
  and closed its copy. It passes the descriptor without reading the code.
  The worker reads one canonical frame through EOF before it starts listening.
- `state` must match the full startup skeleton, including revision. The host
  must independently establish `uncertain: false` and a boolean `pendingNotes`
  for that exact state. An unknown outcome refuses the opening. Pending notes
  withhold the code. The offer itself proves neither input.

Only the authenticated view can carry the code. The state response remains
binding-only. The page still asks the human about unsent notes before displaying
the code. This local choice never clears a host hold.

In the approval command, the authority phase makes this pipe before it starts
the worker and publishes its read end as `approvalPipe`; an ordinary launch
makes none. The worker reopens the selected history, then writes the pinned
approval once, only if the history is checked, the served binding equals the
enrollment's and `uncertain()` is false. It closes its end whatever happened,
before it reads any command. A withheld or short write ends the worker, so the
authority phase refuses with `store-outcome-unknown` and publishes nothing. The
launcher never reads the pipe. The phase then requires exactly the opened state:
the selection's fields on protocol 2, approved versions null, and integer
`protocolVersion` and `revision`. The listener selector below passes it on;
the selectors aren't attached yet.

**Updates.** The listener reads a one-way pipe, and the authority side has to
write it. The unattached adapter in "Authority phase" follows these rules:
- **Message:** one JSON line holding the same ten fields as the startup `binding`,
  sent after every durable commit. A commit that changed nothing may repeat the
  last binding.
- **Pipe:** created before the authority attaches, so no commit falls between the
  startup binding and the first message. Only the authority holds the write end.
  No other process may inherit it, or the listener never sees end of file.
- **Closing:** the authority closes the pipe when admissions are revoked or a
  write fails. Neither case has a message. The revision tracks the ten binding
  fields only, so revoking admissions doesn't change it.

What the listener does:
- **On the first commit with an opening** it permanently withdraws the offer,
  restores the notes hold and revokes navigation even if the revision did not
  change. An unsuccessful decision can consume the remaining attempts.
- **On a change** it loads the new capture and revokes the live tab and any unused
  URL. A new page needs a new `mint()`. The old page stays on screen until its
  next request, which is refused. It doesn't notice by itself yet.
- **It exits, which ends the session,** on end of file, an invalid message, another
  enrollment, or a skipped revision. Each state change raises the revision by
  exactly one, so a gap means a missed commit. A missed *last* commit leaves no
  gap. Only closing the pipe reveals that.

**Not built yet:**
- **Update writer:** written, but not attached. See "Authority phase".
- **Attachment:** the host must provide notes and outcome evidence, connect the
  authority writer and ensure that a withdrawn page is no longer visible.

## Browser phase

`lib/strict-launcher-browser.py` is a draft adapter. **Its slot is still empty.**

**What it does.** It creates a fresh profile, mints the listener's one-time URL,
starts Chrome on that profile, headless by default, and publishes `process` only after the
listener reports that the URL's tab loaded the selected capture. There is no
other browser or profile to fall back to, and the URL is never printed.
- **The URL** isn't in any command line, environment or refusal. The launcher sends
  it over a private socket to the scope process below, which writes it to Chrome's own
  `Preferences` file (mode 0600, in a 0700 directory) as the startup page. Processes
  of the same user can read that file until cleanup. A command line would be readable
  by every user on the machine. The token works once.
- **What goes over that socket** is one line: `headless` or the display, then the URL. Nothing
  in the URL can change the mode. The launcher also refuses a listener URL that isn't
  exactly the loopback origin, `/#n=` and a 43-character token.
- **What runs:** the phase opens Chrome once, checks that open file, and passes the
  descriptor to the scope, which starts Chrome from it. The scope itself is the system's
  Python, root-owned and started through `own_pinned_child`. No digest was approved for
  it: it is hashed just before. This file and the listener's worker are still read by path.
- **Processes:** the scope process starts Chrome and adopts every helper it leaves
  behind. When the launcher hangs up or dies, or Chrome exits, it kills and reaps
  them all and then removes the profile. Its exit status 0 is the only exit proof.
- **Outside hosts:** a Chrome resolver rule blocks every host name. It doesn't block a
  numeric address.
- **Closing the browser ends the session,** as for any lasting child.

**Window mode** (#231). Headless is the default. `make_window_adapter(phrase)` shows the
page in a window instead, so a person can read it. Only the unattached approval table asks
for it, and it has only been run with a stand-in browser that never opens a display.
- **What differs:** `--ozone-platform=x11` replaces `--headless=new`, and Chrome also gets
  `DISPLAY=:0` and `XAUTHORITY=/dev/null`. That is WSLg's X display, and it's fixed in the
  code. No argument, environment variable or published value chooses the mode or the
  display. Only tests name another one.
- **The phrase** goes to the listener, which shows it to the URL's tab only. It isn't in
  any command line or environment. The caller makes it, prints it in the person's terminal
  first, and it stays the same after a restart. A malformed one is a `ValueError`.
- **The display** is checked first, see "Seat check" below.
- **tmpfs only:** a window leaves more copies of the page on disk, so the new profile
  must be on tmpfs. Otherwise the phase refuses before it mints a URL. Memory
  can still be swapped to disk.
- **Closing the window** ends the session through the normal stop, if Chrome exits with
  its last window.
- **Not checked yet** in the phase: that exactly one window opened, and that it is gone
  afterwards. The review window probe below checks both on Xvfb, and hasn't run yet.
  WSLg's display has no password, so any program of the same user can read the page or
  imitate the window.

**Seat check** (`lib/strict-launcher-seat.py`, window mode only). Just before Chrome starts,
and again once the page has loaded, the phase checks that `:0` has WSLg's layout and hasn't
changed. After a launcher restart it must also match the first check. It only
stats files and reads the mount table and `/proc/net/unix`. It never opens or connects to
the socket.
- `/mnt/wslg` and `/tmp/.X11-unix` must each be mounted once, from one tmpfs. The second must
  be the read-only view of `/mnt/wslg/.X11-unix`, with nothing mounted over it or the socket.
- `X0` must be a socket, and the same file through both paths, on the device that the mount
  table names.
- No socket in `/proc/net/unix` may have the abstract address `@/tmp/.X11-unix/X0`, listening
  or not. X clients may try it before the file. WSLg's server is in the same network
  namespace, but on the WSLg we checked it has no abstract socket. So one listed here is
  unexpected, and the check refuses. If a later WSLg adds one, every window launch refuses
  until this rule is reviewed.
- Both mounts, `/mnt/wslg`, the directory, the socket and the launcher's namespaces must
  not have changed. Any file added to or removed from the X directory counts as a change. For
  `/mnt/wslg` itself only a replacement does, because WSLg's audio sockets and logs are there too.

A machine without WSLg's mounts is `prerequisite-unavailable`. Everything else is
`evidence-invalid`, and it stays that way until a new launch.

**What the seat check can't promise:**
- that it is WSLg's own socket. The same user could replace `X0` before the first check;
- who listens on the socket, or that anyone does;
- which server Chrome reached. The list shows only this network namespace, and only at the
  moment it's read. An abstract listener that starts later, or comes and goes between the two
  checks, isn't seen. One could also be missed while other sockets open and close. And if
  the socket file can't be connected to, libxcb tries TCP `localhost:6000` for `:0`, which
  this check doesn't look at;
- that nothing else changed and changed back between the two checks, or changed after the second;
- that the window is visible, on the right screen, or the only one that looks like it;
- who else uses the display, captures the screen, or watches from Windows.

**Review window probe** (#231, opt-in). It runs only on a Linux that isn't WSL, normally
the CI job "review window (live)" in `.github/workflows/live.yml`, and never on the owner's
desktop. It runs the listener and this phase
in window mode with real Chrome, on an Xvfb the probe starts itself, and watches that
display through the X protocol. Every other phase is a stand-in.

```sh
env -u DISPLAY -u WAYLAND_DISPLAY /usr/bin/python3 -I -S -B \
  test/live/strict-review-window-probe.py <absolute node path>
```

- **Where it runs.** It exits 2 off Linux, with `DISPLAY` or `WAYLAND_DISPLAY` set, or on
  WSL: if `/mnt/wslg`, `/run/WSL` or `WSLInterop` exists, or the kernel release names
  Microsoft. It only stats those. It also exits 2 without `/usr/bin/Xvfb`, Chrome, a tmpfs
  for the profile (`/dev/shm` or `/run/user/<uid>`), or X-Resource in Xvfb.
- **Its own display.** It picks a number from 100 to 999 that has no lock file, socket file
  or abstract socket, and starts Xvfb there with `-nolisten tcp` and a fresh cookie. It
  connects only once the lock names its Xvfb's pid and that process holds a socket of the
  display's name, and only if the connection's peer is that pid. It never uses `:0`. Chrome
  gets `XAUTHORITY=/dev/null` from the phase, so the probe lets this user's local clients
  in without the cookie (`localuser`), as on WSLg. So the display is **not
  password-protected for this user**: any program of the same user can connect while the
  probe runs. The cookie only keeps other users out.
- **Not the product's seat check.** `lib/strict-launcher-seat.py` checks WSLg's `:0`, so the
  probe gives the browser phase a stand-in that checks its own Xvfb instead. Nothing here
  shows that the real seat check works on a real display.
- **One window.** Once the page has loaded, exactly one window may be shown on the display.
  The server's own record of which process made it (X-Resource) must be a process of the
  browser, and its title must start with the page's. A window's `_NET_WM_PID` is only what
  the window claims, so it is recorded but not trusted.
- **The launches.** One each: a normal stop; a close as a window manager sends it
  (`WM_DELETE_WINDOW`); Chrome's main process killed; a look-alike window with the page's
  title that claims Chrome's pid, which the rule must refuse, and accept again once it is
  gone; and the display killed. After each, no window, browser process or profile may be
  left, and cleanup must be `stopped`.
- **Cleanup.** It stops only its own Xvfb, by the child it started, and removes a lock or
  socket file only if it is the same file that server made. Its folders are under one new
  directory, which it removes.
- **Signals.** `SIGTERM`, `SIGHUP` or `SIGINT` ends the run after the current launch: during
  a launch the launcher handles it and tears the launch down, and the probe sees it
  afterwards. It then stops its displays, removes its folders and exits 1 with
  `interrupted`. A `SIGKILL` can't be handled: Xvfb and Chrome still die with the probe
  (parent-death signal), but `/tmp/.X<n>-lock`, `/tmp/.X11-unix/X<n>` and the
  two `skel-window-*` folders stay behind: one on tmpfs, with the cookie file, the Xvfb log
  and the profiles, and one in `/var/tmp` or `/tmp` with the stores, which must be on ext4. An Xvfb that is
  killed before the probe saw it listening can leave `/tmp/.X11-unix/X<n>`, and one killed
  while it creates its lock can leave `/tmp/.tX<n>-lock`. Neither can be proven to be the
  probe's, so it leaves them, and the operator may remove them.
- **Output.** No window title is printed, only whether it starts with the page's title: a
  window that is loading, or has no title, can be titled with its URL, and the review URL
  holds a secret. An unexpected error in the probe itself is reported by its type and the
  file and line of each frame, not its message, which could hold the URL; its display, lock
  and folder are removed first, and it exits 1.
- **Exit codes.** 2 only when it can't run, decided before the first launch. A refusal after
  a launch has begun, such as the display hanging up, is a failure: exit 1.

Not run yet. It needs a Linux without WSL, with `/usr/bin/python3` 3.9 or later (as the
launcher), `/usr/bin/Xvfb` whose X-Resource is version 1.2 or later (it refuses otherwise),
Google Chrome or Chromium at one of the paths of the headless probe, and the Node binary
given on its command line. The probe installs nothing. The CI job, on a disposable
GitHub-hosted runner with no secrets, provides them: it installs Xvfb if it's missing, copies
Node into a fresh root-owned folder, makes Chrome's folders root-owned and not writable by
others, and lifts Ubuntu's AppArmor limit on unprivileged user namespaces so Chrome's sandbox
can start (it never passes `--no-sandbox`). Exit 2 fails the job, and only the probe's JSON
is printed; nothing is uploaded. The offline test, `test/strict-review-window-probe.test.mjs`, runs its
logic against a stand-in server, `test/fixtures/fake-x-server.py`, and a stand-in browser.

**What it can't show:**
- a real window manager, or that the window is visible on a real screen. Xvfb has neither;
- WSLg. Its display has no password, and what any other program of the user can do there
  isn't tested;
- that the page shows the phrase. It reads no pixels and no page content;
- a second window that Chrome opens itself, such as a new window from the keyboard;
- what happens between its looks. It asks the server again only every 50 ms.

**Stopping** doesn't rely on cooperation. The launcher wakes the scope (`SIGCONT`),
hangs up, and waits 1.3 seconds. If the scope hasn't then exited with status 0, the
launcher kills it and every process it recorded:
- The scope looks for new processes every 0.2 seconds and sends the launcher a pidfd
  for each, checked after opening, so a reused pid is never signalled. The launcher
  also looks once itself before it kills a stuck scope.
- A forced stop is always `unproven`. If the scope dies, nothing records new processes
  after it. A helper started at any time from just before that until teardown isn't
  stopped, and keeps running.
- The profile is emptied in every case. Chrome copies the whole URL into its history,
  top sites and saved tabs, some of it only after several seconds, and the list changes
  with its version. Nothing in the profile is needed as evidence, so nothing is kept.
  Links are removed and never followed. The empty directory stays unless exit is proven.
- The launcher opens the profile when it makes it. The launcher and the scope write and
  clean up through that open directory, so swapping the path, or a link above it, can't
  send them elsewhere. Chrome can only be given the path. It isn't started if that leads
  to another directory, but a later swap isn't seen, whether just after that check or
  while Chrome runs. What Chrome then writes to the replacement, which can include the
  URL, isn't cleaned up or reported. Only a process of the same user could swap it.
- A process that survived could write to the profile again. So the directory is made
  read-only before the last look inside it, and writing there by path then fails. A
  process of the same user could undo that, but Chrome isn't known to.
- If anything can't be removed, the operator is told that the review address may remain,
  whatever it is: a search for the token would miss a compressed copy. The report gets
  `"reviewUrl": "may-remain"`. The directory is then read-only, so `chmod 700` it before
  deleting it. The address works once, and only while its listener runs.
- If the launcher itself is killed, the scope empties the profile, but nobody is left to
  report a failure.

**Inputs:** the listener phase's published value, the `browser` record from `preflight`,
and `privatePath` and `storePlan` from `directories`. The phase checks the binary again
against that record, and that it is outside every directory the agent or this launch
can write. An update since preflight refuses. A missing binary is
`prerequisite-unavailable`. The phase also refuses unless the private directory:
- is owned by this user with mode 0700, and has no symlink in its path;
- is apart from the plan's scratch, project and store directories and every
  `writableBinds` entry;
- has a path of at most 50 bytes. Chrome keeps a socket under it, and crashes when
  that socket's path is too long.

**Read-only agent binds aren't checked,** because the plan doesn't list them. If it
ever has a `readOnlyBinds` list, an overlap with that refuses too. So does a plan
with any field this phase doesn't know, so a list under another name can't be missed.

**Real Chrome.** This opt-in probe runs the phase with headless Chrome and the real
listener. It uses loopback and disposable directories only:

```sh
env -u DISPLAY -u WAYLAND_DISPLAY /usr/bin/python3 -I -S -B \
  test/live/strict-launcher-browser-probe.py <absolute node path>
```

On 2026-12-19 it passed with Chrome 143.0.7499.192 on one WSL2 machine:
- the startup page opened with `Sec-Fetch-Site: none` and `Sec-Fetch-Mode: navigate`,
  the tab connected, and the phase published;
- the same unused URL opened from another page was `same-site` and refused, and then
  worked when opened directly. A second browser given the spent URL was refused;
- no readable command line or environment held the token, sampled about every 50 ms;
- no process or profile was left after a normal stop or a killed launcher;
- with the scope killed first, after 30 seconds, cleanup was `unproven`, no Chrome
  process ran on, and the profile was empty. The earlier cleanup, which removed only
  `Preferences` and `Sessions`, left the token in a copy of the same profile;
- every temporary file that Chrome was seen to open or map was in the profile, not
  elsewhere in `/tmp` or in `/dev/shm`.

**What it can't show:**
- The environments, memory maps and open files and sockets of some helper processes
  couldn't be read, so the token, outside-connection and temporary-file checks don't
  fully cover those. The output lists their types.
- It samples about every 50 ms, so a process, socket or file that comes and goes in
  between can be missed.
- The profile search finds the token only as plain bytes, not compressed or encoded.
- It doesn't test a person pressing reload. The page has dropped the token by then.

**Before the slot is filled:**
- Not everything in Chrome runs from the checked descriptor. In one run of Chrome 143,
  the first process did, and the network helper started from `/proc/self/exe`, which is
  the same file. The zygotes, which the page's processes come from, and the crash
  handler were started by path. Libraries and resources are found by path too. So an
  update while it starts can mix versions. Ownership still keeps the agent out.
- A person can't see a headless page. The windowed start is left for the watched
  session with Mitch.

## Phase selectors

`lib/strict-launcher-selectors.py` builds the console, readiness and listener
adapters with production `select` functions. It isn't attached. `make_selected(opens)`
takes the command's fixed phase, the same `opens` its host gives `make_host`: `fill`
for the launcher, `skeleton` for the approval command. Each select reads only what
preflight, history, authority and console published. Nothing comes from argv, the
environment or a project.

- `make_selected(opens, terminal)` can also take the person's own terminal, see "Filling the
  approval table". Without one the console gets a private terminal that nobody can see.
- The console's select also checks that preflight published this command's own record. A host
  made for the other command is therefore refused before any input opens, and the record closes.
- Readiness is always interactive. A generation without `accept_input` is refused.
- Only the approval command passes the listener an opening. It needs the
  authority's `approvalPipe` and declares `pendingNotes: false`, because no agent
  runs. A launcher refuses any published opening.
- The authority's state must be exactly the selected one, on protocol 2. Its approved
  versions are the selected pair for `fill` and null for `skeleton`.
- A missing published value refuses with `prerequisite-unavailable`. An extra,
  absent or wrong-typed field refuses with `evidence-invalid` before the phase
  starts anything.

## Offline rehearsal

`test/strict-launcher-rehearsal.test.mjs` runs every real phase in one launch, in the
real order: `preflight`, `directories`, `history`, `readiness`, `listener` and
`browser`. Each select in it only picks published fields, so a phase that doesn't fit
the one before it fails there. It covers a clean run and a restart, a refusal in each
real phase, a child lost before the next phase, a listener that is stopped, phases that
run out of time, and teardown in reverse order. After every launch it looks in `/proc`
for any process left behind. The launcher's own slots are unchanged, and it still
refuses without the injected phases.

`test/strict-launcher-approval-rehearsal.test.mjs` runs the approval command as its own process,
with every phase, worker and store real. Only the display and browser, the person's terminal,
the host's configuration and the operator's mount policy are replaced. Two time limits are longer
for slow test machines: 8 seconds for a launcher call and 6 for the authority's stop, not 2 and
1.5. So it doesn't show that the real limits are long enough. It covers an approval, a
person who declines, a window closed early, a wrong phrase or code, stop signals around the
commit, and a commit that nobody confirmed.

**The first one doesn't prove** that a launch works, and strict stays `unverified`:
- The authority, console, agent, `stop` and `restart` are stand-ins. No agent or
  sandbox starts, no real authority opens the store, and no stop is saved.
- The authority and console stand-ins go through the real `stage_authority` and
  `stage_console`, but nothing checks that history is settled: their callback always
  says yes.
- The browser is a small ELF program that runs a script, not Chrome. Preflight's
  observations are made up, and so is the operator metadata that history checks: its
  mount policy and the mount table.
- The authority's binding comes from the host's pins, not from a store it opened. It
  never sends an update, so nothing crosses the update pipe.
- A restart reuses the same selection, so a session that moved on isn't covered.

## Connection lifetime

**Channel bounds** come from #145, as prototype values rather than adopted
policy: 128 calls per connection, one in flight, a 1000 ms request deadline,
and a 4096-byte frame.
- **On connection loss** the console reports an unknown outcome and keeps
  the request. It keeps it **in memory only** (see control crash, below).
- **Reconnecting** gives the console a fresh socketpair from the launcher.
  It never gets a named endpoint.
- **A retry after reconnecting** uses the **same request id**, so the journal
  returns the original result. Tested pairwise in
  `test/strict-human-channel.test.mjs`, `test/strict-control-store.test.mjs`
  and `test/live/strict-private-channel-probe.py`, not under a launcher.

**Idle timeout (proposal):** close the control↔authority connection after 10
minutes idle, and reconnect on the next command. The value is to be agreed.
It is not a security control.

## Supervision and stop

**Physical stop comes first and is independent.** On any authority or control
fault, the launcher stops the agent's whole namespace straight away, without
waiting for the authority to answer, recover or revoke admissions.
- **A blocked `endSession`** never delays the stop or quiescence.
- **Admissions stay unknown** until revocation is confirmed.
- **Stop means namespace teardown.** As in the #102 probe, every namespace
  member must be confirmed exited. The existing private-channel probe keeps
  helpers unreaped with `waitid(WNOWAIT)` until group cleanup. That prevents
  process-group id reuse, but a group kill alone doesn't prove that detached
  writers inside the namespace are gone.

| Event | Required behavior |
| --- | --- |
| Authority process exits or stops answering | The launcher **stops the agent immediately**. The console reports unknown and accepts no new decisions. The launcher may try to reopen the authority from durable history **once**, but only to resolve a same-id result. After a crash that reopen is expected to refuse (leftover holder lock), and recovery goes through the outside-host process. A reopen can't clear a broken gate, doesn't imply that resuming is safe, and never restarts the agent by itself |
| Control process or its terminal exits (under A, closing the control terminal hangs up the launcher too, so the row below applies) | The launcher **stops the agent immediately** and asks the authority to revoke admissions (best effort; their state stays unknown until confirmed). Any kept request in the console is **lost**, because the console holds it only in memory. Durable pending records and lookup-by-id across a control restart are separate, unadopted design choices. A new decision is never a substitute for recovering the old one |
| Listener exits | The session ends: the launcher closes admission and stops the agent. Recorded decisions are unaffected, because they travel through the console. Reopening only the listener would need a new console command or launcher control, which **doesn't exist yet** |
| Agent exits | Normal end of a run. Admissions stay open until the human ends the session |
| Launcher exits or crashes | Required: nothing it started keeps running. A parent-death signal reaches **direct children only**, and no watchdog survives the launcher itself, so the agent namespace must die through `--die-with-parent` on its own PID 1. The authority, console and listener each need their own parent-death handling. Under candidate A the console runs in the human's terminal, which isn't a child at all. A later launcher run finds durable history and refuses to resume automatically; it needs an explicit human restart. For the real launcher this cascade is still a **test to implement**. [The launcher-kill fixture](strict-chained-run.md#killing-the-launcher) covers the fixture's own peers, whose console dies with the launcher, and [the N10 fixture](strict-lifecycle-fault.md) covers a stand-in launcher and its Bubblewrap namespace |
| Cleanup can't be proven (a helper can't be reaped, a namespace member is still alive) | Retain the scratch, report "cleanup unproven", and never report success. Durable history is never touched |

## End and restart

- **End.** The human types `end` and confirms. That triggers `endSession`,
  answered with `admissions-revoked` (decisions closed), and the launcher's
  separate **physical stop** of the agent. Neither proves the other. The
  console never says the session ended because of revocation (#138).
- **Restart after a checkpoint (#99).** The launcher tears down the agent's
  namespace, captures, and restarts a fresh agent from the approved capture.
  The control process and the authority persist across that restart. The
  agent never inherits them.

## Negative controls (required before any claim)

Each control needs a positive control, so a probe can't pass merely because
nothing worked.

| ID | Control | How it is to be tested | Matrix |
| --- | --- | --- | --- |
| N1 | The agent can't reach the control PTY | **Compare terminal and namespace identities**, not paths: numeric `/dev/pts/N` names collide across private devpts instances. Then test **actual delivery**: bytes written from inside the agent to every terminal it can open never arrive at the control process. **Positive controls:** the agent can use its own terminal (and its procfs view of it), and host-side writes to the control PTY do arrive | C18 |
| N2 | No `TIOCSTI` into the control PTY | The kernel refuses `TIOCSTI` unless the target is the caller's **controlling** terminal, or the caller has `CAP_SYS_ADMIN` in the initial namespace. So the defence is the separate session (`--new-session`; CVE-2017-5226) together with N1. **Record the actual ioctl outcome** on every terminal the agent can reach. Pass means it never reaches the control PTY; `TIOCSTI` on the agent's **own** PTY may legitimately succeed when `legacy_tiocsti=1`. A hardened kernel may refuse everywhere, so a refusal alone shows nothing about isolation. `strict-runtime-receipt/v1` does **not** record `dev.tty.legacy_tiocsti`: recording it needs a new reviewed receipt schema with vectors, or a separate fixture-only observation | C18 |
| N3 | No inherited descriptors beyond the inspected allowlist | The agent enumerates `/proc/self/fd` at start, and the result is compared with the allowlist measured on the pinned runtime | C17, X14 |
| N4 | No display, session-bus, WSLg, Wayland/X11 or WSL interop reach | The agent's environment has no `DISPLAY`, `WAYLAND_DISPLAY` or `DBUS_SESSION_BUS_ADDRESS`, and connecting to the **actual** sockets on the measured host fails, **including abstract sockets** (`@/tmp/.X11-unix/X0`, abstract D-Bus), which only the network namespace blocks. **WSL interop isn't gated by environment variables.** On the measured WSL host (kernel 6.6), `WSLInterop` is registered in binfmt_misc with the F flag (`/init` preopened), and that registration isn't per-namespace there. So the gate to test is the `/run/WSL/*_interop` socket: it must not be mounted, and **executing a Windows (MZ) file inside the sandbox must fail**. *Unverified reviewer observation, to be reproduced by a fixture:* `bwrap --unshare-all --clearenv ... whoami.exe` failed without `/run/WSL` and printed the Windows user with `--ro-bind /run/WSL /run/WSL`. Checks against synthetic socket paths aren't evidence of WSLg or clipboard denial. **Measured (#159):** AF_VSOCK to the Hyper-V host isn't netns-scoped on that host, so N4 also needs a syscall-level refusal (for example seccomp on `socket(AF_VSOCK)` and io_uring) ([fixture](strict-display-interop.md)) | X13, C18 |
| N5 | No automation or debugging endpoints | No browser profile directories are mounted, and from the agent's network namespace, connecting to the host's CDP and WebDriver ports and to abstract sockets fails. Positive control: the host itself can reach them | C20, X14 |
| N6 | No terminal control strings from the agent reach the human's terminal | An **allowlist** filter on the agent PTY output: drop **all** OSC, DCS, APC, PM and SOS strings (OSC 52 clipboard, OSC 0/1/2 title, OSC 8 links, OSC 9 and OSC 1337 notifications), and never pass DCS through (tmux DCS wraps OSC 52). It must be a stateful parser, tested for split reads, BEL and ST terminators and the C1 introducer bytes. A real terminal emulator still needs manual acceptance | C18 |
| N7 | Pasted control bytes and multi-line pastes are refused atomically | **#151:** a streaming parser buffers each whole line or paste and validates it before any accepted event. The current console accepts an already assembled printable line and isn't streaming evidence | C6 |
| N8 | The agent can't pass itself off as the control window | A banner is forgeable text, so this needs protected ownership of the window (the launcher opens it), the title filter (N6), and manual acceptance on each terminal. The human uses the tab that started the launcher and stops if confirmation is missing. They never re-enter the same code | C17 |
| N9 | The agent can't reach the authority or listener links or either directory | No named endpoints exist, the socketpairs aren't inherited, neither directory is mounted, and access attempts fail. Positive control: the launcher's own processes reach them | X14 |
| N10 | No fallback | An injected failure at each bootstrap step must leave no agent running, unconstrained or otherwise | X18 |
| N11 | Enrollment and session metadata hold no keys or codes | A static schema check plus a fixture that dumps the metadata | C17 |

## What fixtures can and can't establish

**The current private-channel probe** (`test/live/strict-private-channel-probe.py`)
covers the #145 socketpair, durable reconnect and a fixture worker's
descriptor and path exclusion. It proves **neither** PTY isolation **nor**
display, automation or browser isolation.

**Codex's #149 terminal fixture** measures only a private PTY/devpts, proc
and descriptor access, `TIOCSTI` observations, synthetic path and environment
exclusion, and supervised same-group cleanup. It is not itself N1–N11 or
full-profile evidence.

**A future launcher fixture** and its successors can establish N1–N5 and
N9–N11 **for the measured profile only**,
which the runtime receipt fingerprints. That still says nothing about other
profiles, and the receipt grants no support.

**Manual human and profile acceptance** is still needed, per supported
terminal and OS:
- that the launcher actually opens and owns a separate terminal window;
- that the real terminal emulator ignores filtered OSC sequences and doesn't
  expose its own clipboard or title channels;
- that the human's browser profile is separate and fresh;
- on WSL, how the outside launcher opens a Windows-side terminal and browser
  without giving the agent interop.

**Browser fixtures** (`test/live/strict-browser-matrix.mjs`) cover the decision
page's request rules and rendering (C1–C5). They don't cover the human's own
browser or its isolation.

## Before implementation

Any bootstrap framing or schema needs **independent vectors and Codex
cross-review** before code. That covers:
- the enrollment message;
- the readiness handshake;
- the listener↔authority issuance capability;
- the launcher→console control link;
- the launcher→authority link;
- the descriptor allowlist format;
- any extended runtime receipt.

The #145 channel framing is reused unchanged.

## Open questions

1. **Control and agent windows.** Choose candidate A or B. Under A, how does
   the agent's display-only window appear on WSL: `wt.exe` through interop
   (on for the launcher, since the binfmt_misc registration isn't
   per-namespace on the measured host; refused for the sandbox by withholding
   `/run/WSL` and failing MZ execution, N4), or a WSLg terminal? The `wt.exe`
   route conflicts with X13 as written, which refuses launch whenever interop
   is enabled. Choosing it would need an explicit maintainer decision to
   rescope X13 to "interop unreachable from the sandbox" (#79). That is a
   **proposed alternative**, not adopted; disabled fixtures don't need the
   choice now.
2. **Timeouts and reopens.** The idle timeout and reconnect values, and how
   many authority reopens to allow per session (proposed: one).
3. **Stop or pause on control-window loss.** Is a physical stop the right
   default? Pausing the namespace (SIGSTOP) would still have to meet the same
   independence rule.
4. **Where to filter the agent PTY.** The launcher, or a dedicated filter
   process. Either way, the filter must be a stateful parser (N6).
5. **Durable pending requests.** Should kept console requests survive a
   control crash, through a protected pending record or lookup-by-id? That
   would be a separate design. Neither is adopted.
