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

Exit 0 means both cases gave the expected result and scratch was removed. Exit 1
means a failure, with scratch kept and its path printed. Exit 2 means bad arguments,
a refused pin or an unsupported host.

## What happens

1. The host stores the capture, then commits a mock approval of that exact capture.
   It then overwrites its own source copy.
2. The existing protected launcher checks its console, authority and listener. It
   stages the files from the stored capture and registers the generation.
3. A new namespace starts and waits. From outside, the host checks that it has its
   own network with only `lo`, no desktop variables or paths, the vsock filter, no
   inherited environment, an empty disposable home, and no `/mnt`, `/root` or
   `/var`. Any miss refuses before the CLI starts.
4. The CLI reads and edits the approved fence, then starts a detached writer. The
   writer is still writing after the CLI exits, and is pinned as the worker.
5. The launcher revokes admissions, kills the namespace and proves that init, the
   writer and the wrapper exited and the namespace is empty. It then captures the
   stage through the descriptor it opened before the generation started.
6. The stop receipt, completion record, final-output authority and publication
   follow in that order.
7. `strict-chained-run-check.mjs` reopens every store in a new process and compares
   the approved, final and published bytes with the expected text.

## Expected and observed

| Case | Expected | Observed |
| --- | --- | --- |
| `finalize`: edits only the approved fence | Published files equal the approved files with fence 1 filled | `published`, stop kind `finalization-forced`, wrapper exit 137 |
| `finalize-exterior`: also edits a line outside the fence | Stopped and captured, then `FILL_EXTERIOR`; no output or publication store | `refused`, `FILL_EXTERIOR`, neither store exists |

Observed on 2026-12-18 with the command above: Claude Code 2.1.353, Node 20.20.0,
Bubblewrap 0.9.0, Python 3.12.3, kernel 6.6.87.2-microsoft-standard-WSL2. Four
runs out of four passed, in 5.5 to 5.9 seconds. Each removed its scratch, and no
fixture process was left. The recorded run gave:

- approved capture `38446e1e35dd0965906d9cf93fb4c66c50b189272b005aee028470da4ab55ff9`
- final capture `1c8a6e9318d30a88bd60a00481f998e1198c0a6e7db1d57e81b85c88575c764a`
- published output `be735584b8d57c20d85e91e5eab20eaecd783b4e162cd3082f3afbbfb008f552`

Six deliberate breaks each made the run fail: no vsock filter, an unpinned writer,
finalizing before the fill, dropping the exterior edit, changing the stage after
it was approved, and editing the wrong fence.

## What it does not show

- No human approved anything, and nothing authenticates one.
- The fill is a fixed tool sequence, not a model's decisions.
- The namespace limits are for this fixture. They are not a tested defence against
  a hostile process, and the checks in step 3 cover only what they list.
- The stop was forced. This run has no graceful stop or recapture. Recapture has its
  own [offline fixture](strict-recapture-coordinator.md#recapture-after-a-stop-99-fixture).
- Stores, pins and request custody are disposable. Crash recovery, rollback
  protection and the real launcher are not exercised.
