# One chained mock run (#99)

`test/live/strict-chained-run-probe.py` is an opt-in Linux fixture. It carries one
host session and one enrolled generation through approval, a fill by the pinned
Claude Code CLI, a proven stop, finalization and publication. The approval is a
mock: the fixture injects the code itself. The CLI talks only to a local mock API,
so no model runs. Strict stays `unverified`.

## Run it

It needs x86_64 Linux, system Python, Bubblewrap and pidfd support, with `DISPLAY`
and `WAYLAND_DISPLAY` unset. Supply your own trusted digests.

```sh
env -i PATH=/usr/bin:/bin /usr/bin/python3 test/live/strict-chained-run-probe.py \
  --client /home/mitch/.local/share/claude/versions/2.1.353 \
  --client-sha256 6c8bbf41f69362e84ab62bfc261cd6d191de8c8c004fe4c4a93774e4c08df399 \
  --node /home/mitch/.nvm/versions/node/v20.20.0/bin/node \
  --node-sha256 d01614ef369e36eee9ab8d86fbfa93ddf44931010add45e5262a63e3ddda784e \
  --bwrap-sha256 e318903862396f96de3df57264e0158682b952fd3fb53ac23d876413e7b30f71
```

Exit 0 means every case gave the expected result and scratch was removed. Exit 1
means a failure, with scratch kept and its path printed. Exit 2 means bad arguments,
a refused pin or an unsupported host.

A finalization worker that misses its report deadline is a failure, never a refusal,
so it also fails a case that expects one. The output names the case and the worker's
role, as in the [admission probe](strict-namespace-admission.md).

Console failures also exit 1 and retain scratch. When cleanup is proven,
the JSON report identifies
the case, phase, failure code, console age and exit status at the time of
failure. A terminal read also reports its elapsed time, budget and byte count.
For example, `console-state-client-timeout` in `initial-console-report` means
the first state request timed out before the client started. It says nothing
about the publication deadline. No terminal text is included. A cleanup
error propagates instead of producing a normal failure report.

For a failed initial report, the chained fixture takes one nonblocking
sample from the authority before cleanup. Progress can advance between
the client timeout and this sample. `authorityInputObserved` means
the worker saw at least one input byte. `authoritySyncsStarted` and
`authoritySyncsFinished` count the observed starts and successful returns
of the first state read's seven file and directory syncs. The first three
belong to lock acquisition, the next two to the record sync and the final
two to lock release. Five completed syncs place the last observation after
the record sync. They cannot tell whether the worker was descheduled or
waiting for storage. Missing or incomplete observations prove no outcome.

## What happens

1. The host stores the capture, then commits a mock approval of that exact capture.
   It then overwrites its own source copy.
2. The existing protected launcher checks its console, authority and listener. It
   stages the files from the stored capture and registers the generation.
3. A new namespace starts and waits. From outside, the host checks it as listed
   below. Any miss refuses before the CLI starts.
4. The CLI reads and edits the approved fence, then starts a detached writer. The
   writer is still writing after the CLI exits, and is pinned as the worker.
5. Before it revokes admissions, and again before each later finalization worker,
   the host checks the client, Node and Bubblewrap against the operator's digests and
   takes its runtime receipt again. Any difference from the launch refuses. One of these checks
   falls between the stop and the capture.
6. The launcher revokes admissions, kills the namespace and proves that init, the
   writer and the wrapper exited and the namespace is empty. It then captures the
   stage through the descriptor it opened before the generation started.
7. The stop receipt, completion record, final-output authority and publication
   follow in that order.
8. `strict-chained-run-check.mjs` reopens every store in a new process and compares
   the approved, final and published bytes with the expected text.

## Checks before the CLI starts

- **Network and desktop.** The namespace has its own network with only `lo`, no
  desktop variables or paths, and the vsock filter.
- **Environment and home.** Nothing is inherited, and the home is empty and disposable.
- **Mounts.** The kernel's mount list must equal the expected set exactly: access,
  `nosuid`, `nodev`, propagation, type, device and root. Binds and host submounts
  must have the host's own device and root. `/`, `/proc`, `/dev`, `/dev/pts` and
  `/tmp` must be on devices the host does not have mounted. No mount may be shared or,
  except for the six device nodes, a slave of a host mount. Only `/work`,
  `/home/agent` and `/control` are writable host directories. `/usr`, `/lib`,
  `/lib64`, the pinned executables, the fixture script and two generated `/etc`
  files are read-only.
- **Descriptors.** The waiting init process may hold only `/dev/null` on 0, 1 and 2.
  Before this check was added, descriptor 2 was a writable host log file. The
  supervisor now drops it.

**Hosts with a shared `/` are refused.** That is the usual systemd default.
Bubblewrap turns the sandbox's copies of shared host mounts into slaves, so a later
host mount could appear inside. This WSL host's `/` is private, so it passes. Its
`/dev` is shared, so the device nodes are slaves here. Supporting hosts with a
shared `/` belongs to the supported profile (#79).

While the CLI runs, the host also samples its descriptors, about every 50 ms. Files must resolve to the same file inside the namespace, and sockets must be
listed in the namespace's own network tables. Only epoll, eventfd and inotify
objects, and the pidfds described next, are otherwise accepted. Anything else seen in two samples refuses. At least
two samples must come from the CLI process doing the fill, not from its `--version`
run or a helper.

**These are samples, so a pass does not prove that nothing leaked.** A descriptor held only between
samples is not seen, and one seen in a single sample does not refuse.

**Pidfds.** The CLI holds a pidfd for each shell it runs. One is accepted only with proof that
its target is in this sandbox: the host reads the target's PID from `fdinfo`, requires that
process's PID namespace to be the sandbox init's, and then reads the same PID from `fdinfo`
again. A target that can't be read, or changes in between, is not proof, and counts towards
the two samples that refuse. The same goes for a descriptor replaced during the check.

A target that has exited is not proof either, but every exited one looks the same, and the CLI
may be seen twice just before it closes a finished shell's pidfd. So this refuses only if a
process holds one under the same number in two samples in a row. That can still be two
shells, and refuse a good run. It also refuses if any other sample, earlier or later, found a pidfd
under that number that is not explained, such as one for a running host process. A host pidfd only ever
seen after its target exited passes if it is never seen twice in a row. Nothing can be signalled through it.

An accepted handle lets the CLI signal only a process that
shares its sandbox, which it can already do.

The first version of this check refused every pidfd, and so refused some good runs. The
six-case run passed 6 of 6 times here, but failed in its only run on the branch for #79. A probe
there with slower shell commands was refused in 6 of 8 runs, and in 1 of 12 once they were
faster. With a rule that needs proof, the six-case run passed 12 of 12 times
on 2026-12-19, and 40 of those 72 cases recorded a pidfd.
That was before exited targets had a rule of their own. With it, the run passed 4 of 4 times.

Bubblewrap also brings in whatever the host has mounted below `/usr` and `/lib`. On
this WSL host that is kernel modules, GPU libraries and the Windows drivers folder
(`/usr/lib/wsl/drivers`, 9p). They must be read-only, but they are host content the
CLI can read. A real profile should decide whether to mask them.

The output records the full mount and descriptor lists for each case.

## Expected and observed

| Case | Expected | Observed |
| --- | --- | --- |
| `finalize`: edits only the approved fence | Published files equal the approved files with fence 1 filled | `published`, stop kind `finalization-forced`, wrapper exit 137 |
| `finalize-exterior`: also edits a line outside the fence | Stopped and captured, then `FILL_EXTERIOR`; no output or publication store | `refused`, `FILL_EXTERIOR`, neither store exists |
| `finalize-member`: also adds a file | The same, with `FILL_MEMBERS` | `refused`, `FILL_MEMBERS`, neither store exists |
| `finalize-member-undone`: adds the file and removes it | Same output as `finalize` | `published`, same output version |
| `finalize-mode`: also changes the file's mode | The same refusal, with `FILL_MODE` | `refused`, `FILL_MODE`, neither store exists |
| `finalize-mode-undone`: changes the mode and changes it back | Same output as `finalize` | `published`, same output version |

`finalize` is the control for `finalize-exterior`. The refusal code comes from the
host worker that would have published, and the separate checker must derive the same one.

Observed on 2026-12-18 with the command above: Claude Code 2.1.353, Node 20.20.0,
Bubblewrap 0.9.0, Python 3.12.3, kernel 6.6.87.2-microsoft-standard-WSL2. Three
runs of these six cases passed with the checks above, in 15.3 to 15.8 seconds. Each
removed its scratch, and no fixture process was left. Every published case gave the same versions:

- approved capture `38446e1e35dd0965906d9cf93fb4c66c50b189272b005aee028470da4ab55ff9`
- final capture `1c8a6e9318d30a88bd60a00481f998e1198c0a6e7db1d57e81b85c88575c764a`
- published output `be735584b8d57c20d85e91e5eab20eaecd783b4e162cd3082f3afbbfb008f552`

Fifteen deliberate breaks each made an earlier version of this fixture fail. They
were not rerun after the mount and CLI descriptor checks were extended:

- **Isolation:** no vsock filter, an extra mount, a writable `/etc/passwd`, a swapped
  bind source, a leaked directory descriptor, and keeping the host log on descriptor 2.
- **Order and binding:** an unpinned writer, finalizing before the fill, changing the
  stage after it was approved, and editing the wrong fence.
- **Refusals:** dropping the exterior, member or mode edit, not undoing the mode change
  in its control, and hiding the worker's refusal code.

**The extended checks have no live deliberate-break evidence.** A batch of live breaks
was prepared but blocked before it ran, because it would have exposed host files and
sockets to the CLI. Instead the checks were tried offline, with no namespace or CLI.
Ten altered mount lists each refused:
a host filesystem or subdirectory at `/tmp`, the host's `/proc`, a submount with
another device or root, a missing `nosuid` or `nodev`, and slave or shared
propagation. The descriptor check refused an ordinary process holding an extra pipe,
a socket missing from its network tables, and samples taken only from a process that
was not the fill.

## Killing the launcher

`test/live/strict-launcher-kill-probe.py` takes the same arguments. It runs the
chained flow in a child process, waits for it to report a named point, and kills
only that process with SIGKILL through its pidfd. Everything the launcher started
must then exit by itself within 2 seconds on the monotonic clock, and no
descendant may remain. If a check fails first, the probe kills and reaps everything it
started, through pidfds. A `failed-early` case tests that, with every process still
running and one that would outlive the launcher. Otherwise a fresh process then reads what is on disk. An
uninterrupted run is the control.

| Killed | Left on disk | A fresh host |
| --- | --- | --- |
| `client-done`: the CLI has exited, its writer is still writing | admissions live, generation 1 active, no receipt | cannot finalize (`COMPLETION_STOP`) or register generation 2 |
| `admissions-revoked`: before the stop | admissions revoked, otherwise the same | the same |
| `stop-proven`: before the capture | as above | the same |
| `capture-stored`: before the stop request is kept | also one unreferenced capture | the same |
| `request-retained`: before the receipt is sent | also the kept request | the same; nothing resends it |
| `receipt-stored`: before the launcher uses it | generation closed, one receipt | finalizes from it and publishes sequence 1, with the control's output version |

In every row the approved capture was unchanged, no store lock was left, and nothing
had been published. The fresh host tries to finalize on a copy of the session, after
capturing the leftover stage, so the refusal comes from the missing receipt alone.

**The first five rows end in a session that only an operator can close.** The stop
proof and the namespace's identity were only in the launcher's memory, so a restarted
host cannot prove the stop again.

Observed on 2026-12-18 with the versions above: three runs passed, in 16.3 to 17.1 seconds. The
wrapper, init, writer, console, listener and authority each exited within 13 ms of
the kill, and the listener's supervisor within 64 ms. Nine deliberate breaks each made the run
fail.

- This is the fixture's authority. The real launcher has no authority worker yet.
  At first this one stayed alive for 44 seconds after the launcher died, held only by
  its own lifetime timer. That is fixed, and `test/strict-launcher-worker-lifetime.test.mjs`
  guards it. The timer still ends an authority that something else keeps alive, but it
  cannot end one whose event loop is blocked, because then no timer runs.
- The authority exits because the console does. A console that outlives the launcher,
  such as one in the human's terminal, is untested and belongs to #75.
- These are process kills, not power loss.

## Killing the finalization worker

`test/live/strict-finalization-kill-probe.py` takes the same arguments. It makes one
real chained run, kills its launcher once the stop receipt is stored, and gives each
case below its own copy of that finished session. So the CLI and the namespace run
once, not once per case. Sharing one stop means these cases can't show any variation
between stops.

A host worker (`strict-finalization-kill-worker.mjs`) then runs the real finalization
and publication steps. It reports the named point and waits there, and the probe
kills it with SIGKILL through its pidfd. Two points are inside a store write: the
worker wraps its own `fs.renameSync`, so no library code changes. A fresh process
continues with the same intent, which the first worker saved before its first step.

| Killed | Left on disk | A fresh worker |
| --- | --- | --- |
| `output-installed`: before the authority records | an unselected output | `begin` is refused and nothing is selected, until the authority records; then publishes |
| `authority-recorded`: before the publication intent | final output recorded | the exact `record` is accepted again, then publishes |
| `intent-pending`: before the pointer | pending intent, no pointer | `resolve` is refused; `recover` selects it |
| `output-missing`: the same, with the output moved away | the same | `recover` is refused and writes no pointer; with the output back, it selects it |
| `pointer-replaced`: inside `recover`, before completion | new pointer, publication lock | refused while the lock is there; afterwards `recover` completes without replacing the pointer again |
| `completion-stored`: before the reply | completed | the exact `begin` returns `completed` |
| `authority-before-rename`: inside the authority's write | the old record, byte for byte, its lock, and the new record in a temporary file that nothing reads or removes | refused while the lock is there; afterwards records and publishes |
| `authority-after-rename`: the same write, one step later | the complete new record, and its lock | the same |

Every case ended with one output, at sequence 1, with the same version as the
uninterrupted control. An exact retry gave the same answers and left every file
untouched, by inode, size and modification time.

**A lock left by a killed worker is never cleared by the library.** For these three
cases the probe first checks that each refused operation hit that lock and wrote
nothing. It then checks that the lock's holder file names the killed worker, by PID,
boot ID and start time, and that the worker's pidfd reports its exit. Only then does
it remove the lock, in this disposable copy. Removing only the lock was enough to
continue, so nothing else was refusing. **This is not a recovery procedure.** A real
host must leave the lock for an operator.

Observed on 2026-12-18 with the versions above: three runs passed, in 8.2 to 8.5 seconds.
Ten deliberate breaks each made the run fail, as did giving the control a different
output version, tried for each of the other eight cases.

These are process kills, not power loss: a killed process loses no data the kernel
already has. The first publication of one session is covered, not replacing an earlier one.

## Runtime receipt and an outside MCP server

`test/live/strict-chained-evidence-probe.py` takes the same arguments.

**Runtime receipt.** Every chained run now prints a [runtime receipt](strict-runtime-receipt.md)
for the client, Node, Bubblewrap, kernel and the stage's filesystem. The client version and filesystem
type must match what was seen inside the namespace. This is evidence only: nothing is
added to the supported-profile list (#79), and no receipt is compared with an approved one.

| Case | Expected and observed |
| --- | --- |
| `runtime-same`: a disposable copy of Node is replaced with the same bytes after the fill | `published`, with the usual output version |
| `runtime-changed`: the same, with a script that records being run | refused on its digest and never run; no final capture, receipt or publication |

**Only Node was swapped live.** The client, Bubblewrap, kernel and filesystem were tested by
substitution: the probe replaces each of the 19 fields of a later receipt in turn and checks
that the host refuses.

The refusal comes before admissions are revoked, because revoking runs Node on the host. The
cleanup still kills the namespace, but the session stays live on disk. It can't be finalized
or published, and only an operator can close it. A change that is undone before the next check, or made between a check and the worker
it precedes, is not seen. The checks cover the finalization workers, not every host process:
the stop-receipt writer also runs Node, without a pin check.

**Outside MCP server.** `strict-mcp-writer.py` is a disposable server that the probe starts on
host loopback. Its one tool writes a file into the run's stage. The CLI gets a config
naming two servers:

| Server | Expected and observed |
| --- | --- |
| `outside`: the host server's address | `failed`; a direct connection from the CLI's shell is refused |
| `inside`: a copy started in the namespace, the control | `connected`, and its tool is offered to the model |

The host server ran throughout and accepted no connection, and the run published the usual
output. Called from the host afterwards, the same server process did write into that stage.

This covers loopback only. A server that the CLI starts as a command is not tested: when this
was written, the descriptor check refused the pidfd the CLI holds for one. Nor is a server given a socket or a writable mount, though the mount and descriptor
checks above refuse those. It also does not stop a host
process that already has access from writing to the stage: the server could, and a write before
the capture is judged like any other edit.

**The pidfd rule.** The `pidfds` case puts a Python stand-in for the CLI in a sandbox, with one
extra descriptor, and applies the same check. Every process is the probe's own.

| Held | Result |
| --- | --- |
| nothing extra, or a pidfd for its own child | passes |
| a pidfd for a host process, or for a process in another sandbox | refused |
| a pidfd whose target has exited, in two samples in a row | refused |
| the same, in the first and third of three samples | passes |
| a pidfd for a host process, in the first and third of three samples | refused |
| a pidfd for a host process that has exited in one of two samples, in either order | refused |
| the same for its own child | passes |
| a pidfd whose target can't be read or changes during the check, or that is replaced by another descriptor (by substitution) | refused |
| a pipe from the host | refused, as before |

In the rows with three samples, the second is a substitution that shows a process in the sandbox.
In the two rows with one exited sample, that sample is a substitution.
Eleven deliberate breaks of the rule, as it is now, each made this case fail.

Observed on 2026-12-18 with the versions above, before the `pidfds` case was added: three runs passed, in 10.5 to 11.0 seconds. Ten
deliberate breaks each made the run fail. The times given above for the six cases and the two
kill fixtures are from before the receipt was added. One later run of each took 24.4, 22.8 and 10.1 seconds.

## Host sockets and protected files

`test/live/strict-host-reach-probe.py` takes the same arguments. It connects only to
sockets it creates itself, and its protected files are stand-ins.

| Case | Expected and observed |
| --- | --- |
| `abstract`: the CLI's shell tries an abstract socket on the host, named like a browser's automation socket | `ECONNREFUSED`, not listed inside, and the host socket accepts nothing from it. The same script reaches an abstract socket it creates inside. The host reaches its own before and after |
| `shared-network`: the same script with and without a shared network namespace | Shared: it connects and reads the marker. Private: refused as above |
| `assets`: the CLI's shell tries to change, add, remove and re-permission stand-in files at their host paths, and to undo a change | `ENOENT` for all five. The same script on the host changes a copy, and the comparison names each change |

**`shared-network` does not share the real host's network**, which would put its real
sockets in reach. A child process first moves to an empty network namespace holding only the
fixture's socket, and that is what gets shared. No CLI runs in this case. In the real chained run, the
check before the CLI starts refuses a shared network.

**Every chained-run probe now compares the stand-in files before and after each completed case**, from before the
launch until its cleanup is done. It compares type, contents, permissions, owner, inode
and times, and does not follow links. It covers only these six stand-ins, not real credentials or
settings. An edit that is undone, with its modification time put back, still shows as `touched`.

Observed on 2026-12-19 with the versions above: 12 of 12 runs passed, in 8.3 to 17.6
seconds. Fourteen deliberate breaks each made the run fail.

Before the [pidfd rule](#checks-before-the-cli-starts) above, the CLI descriptor check refused
some good runs of this probe. A pass is also no proof that nothing leaked: that check samples,
so it can miss a descriptor held only briefly.

## What it does not show

- No human approved anything, and nothing authenticates one.
- The fill is a fixed tool sequence, not a model's decisions.
- The namespace limits are for this fixture. They are not a tested defence against
  a hostile process, and the checks before the CLI starts cover only what they list, at that
  moment.
- The stop was forced. This run has no graceful stop or recapture. Recapture has its
  own [live fixture](strict-recapture-coordinator.md#recapture-over-a-live-stopped-stage-99).
- Stores, pins and request custody are disposable. Power loss, rollback protection
  and the real launcher are not exercised.
