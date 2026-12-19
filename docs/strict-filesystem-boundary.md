# Strict filesystem boundary (X12)

Status: **F1-F7 are decided (agent-aligned, Mitch-approved 2026-12-11). F1 (sts-nvi6) and F2 (#425) are implemented; F3 has fixture coverage only. F4-F7 remain open.** Claude, Codex and
Gemini agreed them on the board thread t-9a9d3ae3 (see "Decisions"). Nothing here changes
code or behaviour by itself. The supported list in the
[verification matrix](strict-verification-matrix.md#recorded-wsl2-candidate-x12)
stays empty, strict stays `unverified`, and `skel status` still reports
`unsupported`. A "supported" status below is a *proposed* entry for the X12
list. It is not a claim that anything works end to end. Each one names the
probes that would have to pass before it could be adopted.

## The question

The X12 row needs "explicit filesystem support boundaries and corresponding
admission and lifecycle evidence" (matrix, Filesystem dimension of the
recorded WSL2 candidate). Today we have:
- timings and refusals measured on one WSL2 box ([#79 baseline](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7260504713),
  [#79 CPU-load rerun](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7260734293),
  [#79 first harness run](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-6841179419));
- the D3 anchor-write timings in bead sts-d40r;
- a statfs allowlist in the unwired directory manager
  ([strict-directories.md](strict-directories.md)).

The question is which filesystems and locations the strict tier admits for each
role, which ones it refuses, and which need measuring before either.

## Roles

The strict tier puts different demands on different storage:

| Role | Holds | Today's code |
| --- | --- | --- |
| **Durable history** | enrollment, authority record and journal, immutable captures, stop store | `lib/strict-capture-store.mjs`, `lib/strict-authority-file.mjs`, `lib/strict-authority-store.mjs`, laid out by `lib/strict-directories.mjs` (prototype) |
| **Managed output** | immutable versions and the `current` pointer ([strict-publication.md](strict-publication.md)) | `lib/strict-output-store.mjs`, `lib/strict-publication-store.mjs` |
| **Scratch** | per-launch files, the agent's disposable stage, the window's browser data and X cookie | `lib/strict-directories.mjs` `createScratch` (prototype) |
| **Import source** | the user's original checkout, read once for an explicit import | `lib/strict-capture.mjs` `captureStrictManifest`, `lib/strict-enumeration.mjs` |
| **Anti-rollback anchor** (X11 Tier A only) | per-store heads, in a different rollback domain | mock only ([strict-anti-rollback.md](strict-anti-rollback.md)); location is decision D2 |

## What the strict tier needs from the filesystem

These come from what the stores and readers already do. A filesystem that lacks
one of these for a role must be refused for that role.

1. **Atomic rename within a directory.** The authority record, output version
   stage, publication pointer `current` and Tier A anchor are all
   written temp-then-rename. A crash must leave the old name or the new one,
   never a torn file.
2. **`link(2)` with real hard-link counts.** The capture store installs a blob
   by `link(temp, destination)` and then unlinks the temp, so an existing blob
   is never replaced. Every reader requires `nlink === 1`, and a crash between
   the link and the unlink leaves `nlink = 2`, which `get` refuses until
   repaired. `strict-capture.mjs` and `strict-enumeration.mjs` also refuse
   sources with `nlink !== 1` (`CAPTURE_LINK`, `ENUM_TYPE`).
3. **fsync on files and directories, with directory sync making a rename
   durable.** Stores sync the file, its directory and, at enrollment and on
   lock release, the parent (`release()` in `lib/strict-authority-file.mjs`; see
   the 2026-12-08 correction in sts-d40r). Publication syncs the parent after
   replacing `current`. The code assumes a successful `fsync` means the data
   reached stable storage. A filesystem where directory `fsync` returns success
   but doesn't persist the rename breaks recovery silently.
4. **`O_NOFOLLOW`, `O_DIRECTORY` and descriptor-relative opens.** Reads open
   with `O_NOFOLLOW | O_NONBLOCK`. The capture walk opens each component through
   `/proc/self/fd/<parent>/<name>` with `O_DIRECTORY | O_NOFOLLOW` (openat by
   another route). Symlinks must be reported as symlinks.
5. **Stable identity during an operation.** Readers compare `dev`, `ino`,
   `mode`, `size`, `mtime`, `ctime` and `nlink` before and after reading
   (`strict-capture.mjs`, `strict-enumeration.mjs`, `strict-authority-file.mjs`,
   which notes it relies on nanosecond timestamps). Scratch holds a directory
   descriptor open to pin its inode. Identity only has to hold within one
   process's operation. Captures are named by digest, not by inode.
6. **POSIX owner and mode bits that mean what they say.** Every store checks
   owner equals the effective uid and refuses group or other write. The
   directory manager requires `0700`.
7. **Mount ancestry.** Every ancestor of a store directory must be a real
   directory (not a symlink), owned by root or the user, and not group- or
   other-writable unless sticky (`requireAncestors` in `lib/strict-authority-file.mjs`, which the output store reuses through `managedOutputDirectory`, and `ancestors` in `lib/strict-capture-store.mjs`; the unused `lib/strict-directories.mjs` has its own copy). The
   directory manager additionally requires that durable sub-entries share the
   root's device and pass a statfs type allowlist, and that scratch removal
   never descends onto a different device.
8. **Case-sensitive names** for managed output. The output verifier "is scoped
   to qualified, case-sensitive Linux filesystems" ([strict-publication.md](strict-publication.md)).
9. **Survives a WSL or VM restart** for durable history and managed output.
   Losing them looks like `store-missing` or a rollback, which the X11 design
   deliberately refuses rather than repairs.

Power-loss durability isn't on this list because nothing has measured it on
any candidate. It is an open item for every row (see "Out of scope").

## Candidates

"Measured" means one box, one moment, fixture data, as recorded in the cited
source. None of it is a crash or power-loss result.

| Candidate | Roles | Measured evidence | Proposed status |
| --- | --- | --- | --- |
| **WSL2 ext4 in the distro VHDX** (`/`, `/home`, `/tmp` when it isn't a tmpfs) | durable history, managed output, scratch | The pinned private launch and restart used native Linux scratch and durable state (matrix, recorded WSL2 candidate). Capture-store put/get and V2 authority submit ran on native `/tmp`: put 13.95 / 15.11 ms, get 5.31 / 6.25 ms, submit 6.39 / 6.78 ms median / p95 ([#79 baseline](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7260504713)), and put and submit again under one-CPU load ([#79 rerun](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7260734293)). Synced temp-and-rename anchor writes: p50 3.3 ms, p99 8.5 ms (Claude) and p50 2.47 ms (Codex, one CPU) (sts-d40r D3). The default suite (`npm test`, on `ubuntu-latest` CI for Node 20, 22 and 24) exercises the stores' link, rename, fsync and nlink paths on whatever filesystem the runner provides, which isn't recorded. **Caveats:** the historical benchmark labeled storage by operator choice and did not record the statfs type (strict-capture-benchmark.md). On this box `/tmp` is on the root ext4 (mountinfo, 2026-12-10), but the type behind the #79 runs wasn't recorded. No crash, `wsl --shutdown` or power-loss test exists. | **supported (proposed)** for all three roles, once the probes below pass |
| **ext2/ext3, XFS, Btrfs** (other local Linux) | durable history, managed output, scratch | Unmeasured. Since F1 (sts-nvi6), durable history and the store adapters refuse them: ext2 and ext3 by their mountinfo name, because `0xef53` covers ext2, ext3 and ext4 alike. Scratch still admits them. | **needs-measurement.** Until then, the X12 list names ext4 only |
| **tmpfs** (`/dev/shm`, `/run/user/<uid>`, a tmpfs `/tmp`) | scratch only | The namespace admission window fixture keeps its browser data, X cookie and display marker in a fresh private directory on `/dev/shm` tmpfs, and its teardown removed them ([strict-namespace-admission.md](strict-namespace-admission.md#protected-browser-window); [#79 window cases](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7084909141)). Unit: the directory manager refuses tmpfs for durable history and accepts it for scratch (`test/strict-directories.test.mjs`, "filesystem allowlist"). | **supported (proposed)** for scratch; **refused** for durable history and managed output (lost on every WSL restart, requirement 9) |
| **drvfs `/mnt/c`** (9p, `aname=drvfs`), as durable history or managed output | — | **Historical, permission-based benchmark (before #425):** the capture store and authority store **refused** with "unsafe capture/authority ancestor" in every recorded run ([#79 baseline](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7260504713), [rerun](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7260734293), [first run](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-6841179419)). Unit: the directory manager refuses the 9p magic `0x01021997` for both durable and scratch. **Caveat:** those measured refusals came from the mode check, not from a filesystem check, and say nothing about the type refusal. On this box `/mnt/c` is mode `0777`, owned by uid 1000, mounted without `metadata` (stat and mountinfo, 2026-12-10). Before #425, the capture, authority and output stores had no filesystem-type check of their own, so a drvfs mount with `metadata` and tightened modes could have passed their ancestor checks. The type refusal is separate: #425 (f591db7) makes those stores refuse the 9p filesystem type by statfs, independently of modes (F2). It has unit tests in that PR; there is no live run of it on a `metadata` mount, and the #79 numbers above predate it. drvfs is also case-insensitive by default (requirement 8). | **refused**, by filesystem type, not by mode (decision F2) |
| **drvfs `/mnt/c`**, as scratch or the agent's stage | — | Unmeasured as scratch. The directory manager refuses 9p for scratch (unit). The fixture launcher and directory manager also refuse the `/mnt` path component even when the underlying filesystem is normally allowed. | **refused** (decision F3) |
| **drvfs `/mnt/c`**, as import source (read only) | import source | Pure capture of 32 fenced files ran on a `/mnt/c` fixture parent without refusal, 74.13 / 78.13 ms median / p95 against 2.89 / 4.59 ms native, 20 measured runs per row after 5 warmups ([#79 baseline](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7260504713)). Those runs went through the capture's `O_NOFOLLOW` opens, `nlink === 1` and before/after identity checks. Fixture files only, written once. No hostile cases (hard links, junctions, case aliases, concurrent Windows writers). PreToolUse hooks also ran on mounted workspaces (same comment). | **needs-measurement.** Recommend admitting it for explicit import only, once the probes below pass |
| **drvfs `/mnt/c`**, as the X11 Tier A anchor location | anchor (if D1 = A, D2 = Windows-side) | Synced temp-and-rename of about 260 bytes under `LocalAppData\Temp`: p50 17.3 and 17.0 ms, p99 70 and 36 ms, max 145 ms (Claude, two runs of 300). One-CPU sample: p50 7.36 ms, max 18.09 ms (Codex, 60 runs) (sts-d40r D3). The directory fsync **returned success, but its durability on the Windows side is not qualified** (sts-d40r; out of scope in strict-anti-rollback.md). | **needs-measurement.** The anchor has separate durability requirements from the read-only import role |
| **overlayfs** (container roots, Docker in WSL) | — | Unmeasured. Not in the allowlist (`0x794c7630` would refuse as `filesystem-not-allowed`). Copy-up changes inode numbers and can split hard links, which breaks requirements 2 and 5. | **refused** |
| **Bind mounts** of an allowed filesystem | any, judged by the source | Unmeasured. statfs and `st_dev` report the source filesystem, so a bind of ext4 passes the type check and the same-device check today (noted in strict-directories.md). In mountinfo ([proc_pid_mountinfo(5)](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html)), field 4 (`root`) is the directory of the filesystem that forms the mount's root. A value other than `/` is evidence of a subtree mount: a bind of a subdirectory, or a mounted btrfs subvolume. But a bind of a whole filesystem also shows `/`, so `root` = `/` does **not** show that a path is on the original mount. The sandbox's own binds into the agent are X10's alias question, not this one. | **needs-measurement.** Recommend admitting a store root only on positive evidence for the expected mount (see F5), and refusing until a probe covers it (decision F5) |
| **Network and userspace filesystems** (NFS, SMB/CIFS, sshfs and other FUSE, non-drvfs 9p) | — | Unit only: the directory manager refuses the NFS magic `0x6969` and 9p (`test/strict-directories.test.mjs`). No live measurement. Their rename, fsync and identity semantics depend on the server and client caching, so requirements 1, 3 and 5 can't be assumed. | **refused** |
| **Native Windows NTFS** (Windows Node, `C:\…`) | — | Every store refuses before touching the filesystem on a non-Linux platform (`requireLinux`). `test/strict-directories.test.mjs` has an "unsupported platform refuses" test, skipped on Linux; CI runs only on Linux, so it runs only when someone runs the suite on Windows. The benchmark reports native Windows as unsupported. Publication status copy says it "needs a Linux host filesystem". | **refused** |

## Proposal

1. **Allowlist by role, checked by filesystem type and mount, not by mode.**
   - Durable history and managed output: ext4 only.
   - Scratch: ext4 or tmpfs.
   - Import source: ext4, plus drvfs once its probes pass.
   - Everything else refuses with a fixed code.
2. **Make every store refuse a disallowed filesystem itself.** The capture,
   authority and output stores open a path only after the directory manager's
   checks, or run the same statfs and mountinfo check at open. The measured
   #79 drvfs refusals relied on `/mnt/c` being `0777`; #425 (f591db7) has
   since added a separate statfs refusal of 9p (F2). Distinguish ext4 from
   ext2 and ext3 through the mountinfo filesystem name, because statfs can't.
3. **The agent's stage always lives in scratch.** A `/mnt/*` workspace mount
   into the sandbox refuses, consistent with the publication design's
   disposable stage materialized from the stored capture.
4. **drvfs is admitted in at most two read-or-anchor roles:** the import
   source, and the Tier A anchor file if D1 and D2 choose it. Each gets its
   own probe set.
5. **The X12 filesystem row lists exactly what passed its probes, by kernel and
   distribution.** A new kernel, WSL version or filesystem repeats the probes.

### F3 workspace checks

The directory manager refuses scratch at or under `/mnt` before allocation.
For fixture fill and restart, `WorkspaceStage` in `lib/strict-launch-admission.py`
checks a fresh destination under launcher scratch. It holds descriptors for
scratch, every intermediate directory and the newly materialized stage through
launch. All must be private and on the same mount. A refusal during preparation
or materialization releases the descriptors immediately. The launcher reads
the filesystem name from mountinfo using the scratch descriptor’s mount ID.
The Node directory manager checks the scratch filesystem family by statfs.
The two observations cover ext, XFS, Btrfs and tmpfs.

The namespace launcher rechecks identity after runtime checks and again
before starting the child. The bind still uses a path. These checks do not
provide atomic protection against a concurrent privileged mount change or a
same-user writer between the last check and the bind. F5 concerns durable
store mounts separately. F3 leaves import admission and desktop qualification
open. The default suite simulates launch and replacement. The disposable
capture admission fixture exercises actual materialization without a desktop.

## Alternatives

- **Rely on the pre-#425 permission check alone.** A `metadata`
  mount with `chmod 700` could pass the stores' ancestor checks.
  Rejected.
- **Admit drvfs for durable history.** It would let stores live on the
  Windows side and survive a distribution reset. But that needs Windows-side
  durability, rename and case-sensitivity qualification that doesn't exist,
  and it moves the stores into the Windows-side rollback domain the X11 Tier A
  anchor relies on being separate. Rejected for now.
- **Admit XFS and Btrfs now, as the directory manager does.** Cheap, but
  untested on any candidate. Deferred until someone measures one.
- **tmpfs for durable history**, so a WSL restart wipes state deliberately.
  This conflicts with same-id replay after a lost reply and with the X11
  `store-missing` refusal. Rejected.

## Decisions

Mitch's approval was conditional on agent alignment, reached 2026-12-11 on the board (thread t-9a9d3ae3).

Each row is decided (agent-aligned, Mitch-approved 2026-12-11), as agreed on the board thread t-9a9d3ae3. F2 is implemented by #425 (f591db7): a statfs check (`lib/strict-storage-filesystem.mjs`) refuses the 9p filesystem type. WSL2 reports drvfs as 9p, so this one check refuses both. It runs in the capture store and in `lib/strict-authority-file.mjs`, which the authority, human-authority, output, publication-pointer, publication-journal and stop-receipt stores all go through. F1 is implemented by sts-nvi6: that check is now an allowlist that admits ext4 only, and the directory manager's durable history does the same. **F3 has fixture coverage only. F4-F7 remain open.**

| ID | Decision | Status |
| --- | --- | --- |
| F1 | Durable history and managed output: ext4 only, identified through the mountinfo filesystem name (statfs `0xef53` can't tell ext2/ext3 apart). XFS or Btrfs only after someone measures them. | decided (agent-aligned, Mitch-approved 2026-12-11); implemented by sts-nvi6, offline-tested only (`test/strict-storage-filesystem.test.mjs`). The store adapters (`lib/strict-storage-filesystem.mjs`, used by the capture store and every `strict-authority-file` store) and the directory manager's durable history (`lib/strict-directories.mjs`) open each directory once with `O_NOFOLLOW` and admit it only when statfs on that descriptor (`/proc/self/fd/<fd>`) reports `0xef53` and the mountinfo entry for the same descriptor's `mnt_id` names `ext4`. One parser (`parseMountType`) serves the stores, the directory manager and the capture benchmark; a missing, duplicate or malformed mount entry refuses. The store adapters also refuse when that descriptor's device and inode differ from their earlier ownership `lstat` of the directory. Every other type, including an unknown magic, is refused. Scratch is unchanged. F5's mount-shape checks are separate and still open |
| F2 | Every store refuses drvfs by filesystem type, not only through the unwired directory manager or the mode check. The check refuses 9p, which covers drvfs (WSL2 reports drvfs as 9p, so statfs can't tell them apart) and any other 9p mount. | decided (agent-aligned, Mitch-approved 2026-12-11); implemented by #425 (f591db7) in the capture store and the `strict-authority-file` stores (authority, human-authority, output, publication pointer and journal, stop receipt). The additional NFS, SMB and FUSE refusals are tracked separately in sts-lc3n (#436) |
| F3 | X13 also refuses a `/mnt/*` workspace: the agent's stage always lives in scratch, so no `/mnt/*` mount reaches the sandbox. | Only the fixture launchers in `test/live/` call the `lib/` helpers for stage creation, fill and restart. No production launcher exists. Strict remains unverified. See [F3 workspace checks](#f3-workspace-checks). Actual-host X13 qualification remains open |
| F4 | drvfs is admitted as an import source only after its import probes (below) pass. Until then, the checkout must be on ext4. | decided (agent-aligned, Mitch-approved 2026-12-11); not implemented, probes not written |
| F5 | Refuse bind mounts and nested mounts under a store root (through mountinfo, [proc_pid_mountinfo(5)](https://man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html)) until a probe covers them. A non-`/` `root` field (field 4) refuses as a subtree mount (a subdirectory bind or a btrfs subvolume). Because a whole-filesystem bind also shows `/`, admission needs **positive evidence for the expected mount**, scoped to **the mount containing the store root** (longest mount-point prefix, with field 3 `major:minor` equal to the root's `st_dev`): it must have the expected mount point (field 5), filesystem type and source, as named in host-owned configuration, and be the only entry at that mount point. The rule says nothing about other mounts of the same device elsewhere: stock WSLg binds the whole distribution root at `/mnt/wslg/distro` with the same `major:minor`, and that alias is expected. Several entries stacked at the expected mount point are detected and refuse. **Stated limit:** a lone replacement bind of the same filesystem at the expected mount point looks identical to the original in mountinfo, so this rule can't detect it. No mount beneath the store root is allowed. | decided (agent-aligned, Mitch-approved 2026-12-11); not implemented |
| F6 | The Tier A anchor lives on the Windows side, reached through drvfs, as D2 decides ([strict-anti-rollback.md](strict-anti-rollback.md)). Windows-side durability stays a named limit, not a claim. | decided (agent-aligned, Mitch-approved 2026-12-11); not implemented (the anchor is mock-only) |
| F7 | Process-crash and `wsl --shutdown` tests run now. A `wsl --shutdown` test runs only on an **isolated, independently approved test host**, because it stops every running distribution on that host, not only the one under test. A disposable, independently approved distribution is enough only for `wsl --terminate <distro>` and process-crash tests. Power loss stays outside this qualification. | decided (agent-aligned, Mitch-approved 2026-12-11); cooperative trace and opt-in process runner available (see [F7 process checkpoints](#f7-process-checkpoints-sts-8ar6)). No approved test distribution or host recorded |

## Probes behind each proposed "supported"

None of these exists yet unless marked. Each needs a negative control that
fails it.

**ext4, durable history and managed output**
- Admission probe: statfs plus mountinfo on the chosen root reports ext4 and
  positive evidence for the expected mount (F5: expected mount point, type,
  source and `major:minor`, a single entry there, `root` field `/`), with
  ancestors passing the mode check. Controls: a subtree mount (non-`/` `root`)
  and a store reached through a whole-filesystem bind at another mount point
  each refuse; a stacked entry at the expected mount point refuses; the stock
  `/mnt/wslg/distro` alias doesn't affect a store under `/`. A lone
  replacement bind is a stated limit, not a control. A tmpfs root, a drvfs root with `0700` modes, and an ext2 loop
  image (if available) each refuse with a fixed code.
- Crash matrix: SIGKILL the writer at each sync point (after the temp write,
  after the file sync, after the rename, after the directory sync) for the
  capture link-and-unlink, the authority record, the version install and the
  `current` replacement. Reopen must give the old state, the new state or a
  documented refusal such as `nlink = 2`. The composed recovery test already
  covers one cooperative crash point after the commit (matrix C14).
- VM stop (F7): `wsl --terminate <distro>` on a disposable, independently
  approved distribution, and `wsl --shutdown` **only on an isolated,
  independently approved test host**, because it stops every running
  distribution on the host. Run either during a burst of commits, then reopen. Same expected outcomes. This is the closest available stand-in
  for power loss and must be reported as such.
- Semantics check: `link` raises `nlink` to 2 and `unlink` brings it back to 1.
  `rename` over an existing name keeps the inode of the source. `O_NOFOLLOW`
  on a symlink fails with `ELOOP`. Timestamps have nanosecond resolution.

### F7 process checkpoints (sts-8ar6)

Run `node test/live/strict-store-crash.mjs --trace` on Linux with an ext4
test root. The default suite runs this cooperative check. A fresh child
writes each fixture, reports completed operations in order and checks the
visible names, bytes and lock refusals while paused. Successful retries
that could sync data wait until the child exits. The parent reopens each
completed store. This trace supplies no crash or power-loss evidence.

The separate process test requires an independently approved disposable
WSL distribution. Inside that distribution, use
`node test/live/strict-store-crash.mjs --approved-disposable-distro NAME`
with its exact name. Matching the name is an accidental-use check. It
cannot establish approval or isolation. Use only a disposable ext4 test
root there. Each point gets a fresh writer and store. The writer sends
itself SIGKILL after the named operation. The parent requires the exact
trace prefix and signal, checks the store before cleanup and removes only
that trial's scratch tree. It never terminates a distribution or VM.
While the full multi-store `strict-store-crash.mjs` process mode stays gated
behind `--approved-disposable-distro`, the publication journal's seven
`SIGKILL` barrier checks also run in plain `npm test`
(`test/strict-store-boundaries.test.mjs`). That is safe because each trial
spawns a fresh child targeting only itself against a disposable temp
directory under `storeRoot()`, and never terminates a distribution or VM.

| Adapter | Required observation |
| --- | --- |
| Capture | Before link, no public blob. Between link and unlink, the two names share one inode and reads refuse. After unlink, the exact capture is readable. |
| Authority | Exact old or committed record according to rename. A retained lock refuses reads of instance identity and submit. After unlock, the same request replays its committed result. |
| Version | One flat file and its stage directory. No visible version before install. Access refuses while the version lock remains, including just after rename. After release, the installed manifest verifies. |
| Current | The raw pointer adapter reads the old pointer before rename and the new one afterward. This excludes the coordinator's publication lock and journal. |
| Journal | Seven barriers (`write`, `file`, `rename`, `directory`, `parent`, `unlock-directory`, `unlock-parent`) through the real publication store under `.publication-lock`. Exact old bytes before rename and new bytes afterward. While `.publication-lock` remains, `begin`, `resolve`, and `recover` all return `unavailable`. After outside-host unlock (and removing any pre-rename orphan `.tmp`), retrying `begin` succeeds idempotently and `recover` returns `{ kind: 'selection', current: next }`. |

The process run, VM stop and full qualification remain open. The trace
and process modes both report `strictState: unverified`.

**ext4 and tmpfs, scratch**
- `createScratch` and `remove` on each type, including a nested mount
  refused at removal and a symlink inside scratch unlinked, not followed
  (unit-tested with injected statfs today; needs a real-mount run).

**drvfs, import source**
- Capture of a source with a Windows hard link, an NTFS junction, a symlink
  created from Windows, two names differing only in case in a case-sensitive
  directory, and a file edited from Windows during the capture. Each must
  refuse or show up as a capture change.
- `ino` stability within one capture, read through `/mnt/c` while Windows
  tools (indexer, antivirus) touch the files.

**drvfs, anchor**
- The ext4 crash and VM-stop rows, repeated for the anchor file under the
  chosen Windows path, plus a Windows-side restore of the anchor alone (it
  must only make the anchor older, which the X11 design accepts).

### F5 preflight (sts-pob6)

`verifyExpectedStoreMount(directory, identity, expected)` in
`lib/strict-store-mount.mjs` checks an existing directory. Give it
the earlier ownership check's device and inode, plus an independent host
expectation with `mountPoint`, `type` (ext4) and `source`. The path must be
absolute and canonical. One open descriptor supplies the directory identity,
path, filesystem magic and mount ID. The matcher checks the mount's device
and rejects a subtree, a second entry at the expected mountpoint, a closer
covering mount or any mount below the store. An unrelated WSLg alias of
the same filesystem is allowed.

This is a preflight only. F5 enforcement remains open pending trusted host
configuration and integration into durable history and both store adapters.
Never derive the expectation from the target or its project. A single
replacement with identical mount metadata remains indistinguishable.
The offline controls in `test/strict-storage-filesystem.test.mjs` use
synthetic mount tables and disposable directories. They create no mounts.

### F5 operator policy reader (sts-fujl)

The proposed Linux host location is `/etc/skeleton-skills/<effective uid>/store-mount.json`.
Only the operator provisions it. The reader never creates or changes it.
It requires root-owned directories without group or other write access, a
single-link root-owned regular file in the launcher's effective group with
mode 0440 or 0640, and nonzero launcher UID and GID. All components must
be on the unique root mount. The file contains at most 4096 UTF-8 bytes
in this exact compact key order with one final LF. This example is synthetic.

```json
{"mountPoint":"/","type":"ext4","source":"/dev/example"}
```

`readOperatorMountPolicy(plan)` in `lib/strict-operator-mount.mjs` returns
a candidate and its SHA-256 digest. The trusted host must supply the existing
canonical project, store parent, scratch and **every** writable host
bind source. The reader excludes those trees and common temporary directories.
It refuses aliases of the root device intersecting those trees, even benign ones.

The [home decision](https://github.com/mitchjablonski/skeleton-skills/issues/75#issuecomment-7684093907)
requires `agentHome: "fresh-tmpfs"` in the plan. The launcher creates a new,
empty tmpfs at `/home/agent` inside each namespace on launch and restart.
There is no corresponding host directory to provision. The host still lists
every actual writable bind source in `writableBinds`, even if the list is
empty. A missing inventory or a host path as the home mode refuses.
The plan alone cannot establish isolation. Before starting the agent, the
launcher must check the actual mount, reject a covering bind and verify
that the home is empty. Restart tests must also check that a sentinel from
the previous home is absent.

The store parent must also be disjoint from the project (even read-only),
scratch and every writable bind source. A source
above or below the parent refuses. Disjoint siblings on one mount are
allowed. Separate mounts of the same device intersecting both trees refuse,
even if the specific subtrees might be safe. This checks one host plan
and mount snapshot. It cannot detect an omitted bind or later mount change.
Inventory overlay upper and work directories explicitly. An overlay device
alone does not identify the directories that back it.
Repeat verification at use and after publication.

`verifyOperatorStoreMount` rereads the file and requires the previously
confirmed digest and the store preflight. A caller-supplied hash alone cannot
prove consent. Before launch the operator must see and confirm the initial
policy and any change, with the digest recorded in durable history. The
host transaction below models that decision. Production launcher and
store adapter integration remain open. Offline tests simulate the host
and never provision a real file.

### Protected history V1 storage (sts-0e6d)

The outside host selects the layout explicitly. V1 requires exactly
`authority-v1/`, `captures-v1/` and `mount-policy-v1/` under a private
0700 history root. The legacy manager still admits exactly `authority/`
and `captures/`. Neither converts the other. A layout check alone grants
no access. First enrollment creates the root exclusively. Each store
owns its absent leaf. Retain incomplete setups for manual reconciliation.

The policy store holds one 0600 `approval.json`. It binds the canonical
policy and digest to a version, revision, history path and inode. Treat
the latter two as consistency checks only. Readers and writers use the
same exclusive lock. A failed sync after rename leaves an unknown outcome.
Reopen under lock, verify the complete record and finish the file, directory
and parent barriers before using it. Never expire a leftover lock or infer
approval from an absent record. This storage primitive does not collect
operator consent, verify the live mount or activate the launcher.

### Host transaction (sts-0e6d)

`withProtectedHistory` operates on `history-v1` under the selected parent.
The trusted outside host supplies the final plan, synchronous private prompt
and one synchronous store operation. Never accept these from an agent or
project. Never show the prompt in the agent terminal.

Enrollment displays escaped values and the full digest before creating
history. Rotation also displays the prior record while holding the lock.
The operator compares independently verified values and types the displayed
confirmation. The short code is a transcription check. All policy comparisons
use the complete digest. Reopen never prompts or changes the approval.

The store operation must complete synchronously and return exactly `true`.
It owns creation of the two absent stores on enrollment. Check the layout,
mount and receipt again after publication. A refusal can follow a completed
write. Reconcile through the host before retrying. Even `history-checked`
describes only this operation. It grants no later access, admission or
permission to start an agent. Compare the result with `=== "history-checked"`.
Every refusal is also a nonempty string. The approval receipt is not
anchored. Host restoration of an older valid receipt in the same history
is outside this check. A real launcher still needs trusted seat and
terminal binding, store enrollment validation and checks at each use.

For a restart of an approved fill, `checkProtectedFillHistory` performs
one reopen against the supervisor's selection. It compares project,
session, review round, revision, review version and capture version under
the authority lock. It requires live admissions and the approved pair,
then reads and verifies the stored capture. It never consults the workspace
or offers enrollment. Only `history-checked` means this check passed.
Treat every other result as a refusal. This snapshot cannot authorize a
restart or settle a lost write. The host still needs independent stop and
reconciliation evidence, fresh peers and a new readiness challenge.

#### Checking an uncertain stop receipt

Keep the round's stop store at `<storeParent>/stop-v1/<context digest>`,
beside the exact `history-v1` layout. The name is lowercase SHA-256 of the
UTF-8 canonical JSON object containing `projectId`, `reviewRoundId` and
`sessionId`, with keys sorted and no whitespace. Neither directory is a
sandbox bind. Create a new stop store only at enrollment or for a new round.
The two directories must be launcher-owned, mode 0700, on the same
operator-approved ext4 mount. Check their identities before and after use.

`checkProtectedStopReceipt` opens existing history only. The host must
exclude concurrent writers and supply the independently retained enrollment
instance ID and exact sent request bytes. Pass the original compact
`recordStopReceipt` message as a Buffer. The host and writer share one
bounded decoder. The comparison uses the decoded receipt digest. It cannot
distinguish the original message from an equivalent reconstruction.
Preserving the original bytes is the host's job. A missing pin, missing or locked
store, different enrollment or generation, or unverified capture refuses.
Never take the expected identity from the directory under inspection.
`history-checked` means the matching receipt was visible and this check's
syncs succeeded. If the original write or an earlier sync reported a storage
error, stop writers and check storage health before using the store again.
A later match or successful sync cannot establish durability after that error.
A refusal cannot distinguish a missing write from an unobservable one. Keep the state for
outside reconciliation and do not resend.

#### Retaining the original stop request before sending

The offline adapter requires a separately provisioned, durable
`<storeParent>/stop-requests-v1` on the approved mount. This private
0700 directory stays outside the agent, `history-v1` and `stop-v1`.
The host must exclude concurrent changes. Provisioning must sync the
directory and its parent before use. Neither operation creates a directory.

1. After proving shutdown and retaining the capture, the supervisor freezes
   the exact request. The host must independently protect the enrollment
   `instanceId`, `projectId`, `sessionId`, `reviewRoundId`, `generationSequence`
   and the lowercase SHA-256 of those request bytes (`requestSha256`).
   Never learn these pins from the files being checked.
2. Call `retainProtectedStopRequest(plan, pins, requestBytes)` once before
   opening the writer. Under the stop lock, the adapter checks that the
   pinned instance has that generation active. A completed, retired or
   unregistered generation refuses. Never fill in a lost request after
   the fact. The filename is the SHA-256 of the canonical JSON
   of the three IDs and generation sequence, followed by `.request`. Each
   0600 file holds the 64 ASCII bytes of the instance ID, LF, then the
   original message. The adapter creates a `.pending` file exclusively,
   syncs it, links it to the final name without replacement, syncs the
   directory, unlinks the pending name, syncs the directory again and
   checks the bytes again. A leftover
   pending name refuses both operations. Only `history-checked` acknowledges
   this step. On any other result or lost response, stop before sending.
   Preserve even a partial file. Never overwrite or retry a consumed slot.
3. With verified shutdown and independent current pins, the host can call
   `checkRetainedStopReceipt(plan, pins)` to check the original byte digest
   and run the receipt comparison above under the same mount approval lock.
   A request without a matching receipt remains unknown. A receipt without
   a request also refuses. Block launch and restart in both cases. Keep the
   request after success. A match cannot clear a prior storage failure or
   grant restart, even if the new file and directory syncs succeed.

The two stores can roll back together. Independent durable pins, rollback
checks, enrollment, supervisor wiring and reconciliation of every outstanding
write are still required. This adapter does not activate a launcher.

#### Operator preparation for a future F5 launch

Only the host operator can provision this file. These steps describe the
reader contract. Keep launch disabled until the confirmation and storage
checks above are integrated.

1. Identify the regular launcher account and its numeric effective UID and
   GID. Both must be nonzero. Check that the project, store parent, scratch,
   writable host bind sources, `/tmp`, `/var/tmp` and `/dev/shm` exist
   as canonical directories. A symlink, even for `/var/tmp`, refuses.
2. Independently verify the intended ext4 volume against the host storage
   plan. In the launcher's mount namespace check the mount point, filesystem
   type and source against the operator's records. Use the decoded names.
   Stop on any discrepancy. Never generate policy from the observed store
   or copy the example above.
3. As host administrator, verify the root-owned ancestors of the fixed
   location, including the numeric UID directory. Keep them readable and
   traversable by the launcher, free of symlinks and writable only by root.
   Keep the policy and its ancestors outside every writable sandbox bind.
4. Prepare the exact three-field file above using the verified values.
   Check its bytes and digest separately. Install a new regular file owned
   by root with the launcher's effective group and mode 0440 or 0640.
   For replacement, prepare the file privately on the same filesystem and
   atomically replace it while the launcher is stopped. Do not edit in place.
5. A changed source, mount point or digest requires fresh operator review.
   A missing or refused policy is a stop condition. Never copy a candidate
   hash directly into the approval record or relax ownership to get past
   a refusal.

#### Offline provisioning and rollback rehearsal (sts-atcj)

Run as a regular Linux user on an admitted ext4 test root.

```sh
node --test --test-name-pattern="F5 offline provisioning" test/strict-directories.test.mjs
```

Require a passing case. A skip gives no evidence. This test uses disposable
policy files, real descriptors, file and directory sync, rename and a private
receipt. It substitutes the operator path, owner, group, mount table and
confirmation input. It never provisions a host or authenticates a person.

On the actual host, **Mitch** supplies the independently verified mount
point, ext4 type and source and provisions the root-owned policy described
above. Keep the launcher stopped during installation or replacement. Keep a
verified copy of the previous policy outside the project, agent and store.
Do not copy a receipt or edit a revision to roll back.

| Rehearsal event | Expected operator outcome |
| --- | --- |
| Missing policy or mode 0644 | Refuse before creating history. Correct the host setup. |
| Valid policy and first confirmation | Record revision 1. |
| Replacement interrupted before rename | The original policy still opens. Check what was installed before retrying. |
| New policy disagrees with the observed mount | Stop. Reconcile the actual mount and host plan before any approval. |
| Proposed change cancelled | Revision 1 remains. Restoring the original verified policy and matching mount permits reopen. |
| New policy confirmed | Record revision 2. Reinstalling the previous policy alone cannot restore its approval. |
| Intentional return to the previous mount | Independently verify that mount and its history. Explicitly approve the change again, yielding revision 3 in this rehearsal. |

The test keeps the same history while changing synthetic mount evidence.
It does not demonstrate a volume migration, rollback protection against a
restored snapshot, or recovery from an unknown write outcome. For an
uncertain rename, sync failure or leftover lock, stop and reconcile the
private store before making another change. Never auto-remove a lock.

## Out of scope

- Real power-loss durability on any filesystem, including whether the VHDX
  host flushes ext4's barriers to the Windows disk.
- macOS and native Windows strict support. Both refuse today.
- Agent-side aliases through mounts and links inside the sandbox (X10).
- Whether a same-uid host process can swap a directory between checks. The
  stores' threat model already excludes a live same-uid writer.
