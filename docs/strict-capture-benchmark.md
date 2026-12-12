# Strict capture benchmark

Opt-in development microbenchmark for existing strict primitives. It never
activates strict mode, contacts a model or service, or establishes durability.
Its synthetic V2 authority transactions occur only in disposable fixture stores;
they are not human approvals. Strict remains unverified.

Run on Linux with Node 20 or newer:

```sh
node test/live/strict-capture-benchmark.mjs --repo /absolute/path/to/skeleton-skills --local-parent /tmp
```

`--repo` defaults to the current directory; `--local-parent` defaults to `/tmp`.
Add `--mount-parent /absolute/existing/mounted/directory` for a separate mounted
storage observation. All supplied paths must be absolute and parents must exist.
The root name describes the selected argument. Each fixture reports the
filesystem type (`filesystem.mountType`) from its open directory's Linux mount ID
and the statfs magic number (`filesystem.statfsMagic`) independently. Missing
observations are `null`, as is `filesystem` if allocation fails. A mount type such as
`9p` alone cannot identify DrvFS. Neither field proves storage semantics.
Use reserved fixture parents and keep production stores separate.
The harness creates uniquely named directories, verifies resolved containment and
an ownership marker before recursive cleanup, and reports cleanup failures.

Datasets contain 1 or 32 approximately 4 KiB fenced text files, with exact byte
counts reported. Five warmups precede 20 measured samples. Operations are pure
capture, canonical validation, new capture-store puts, stored capture reads, and
V2 authority-store submissions. Distinct precomputed captures keep put timings on
the new-object path; authority stores are prepared before timing. Timed authority
submissions use synthetic matching facts, not independent completion evidence.

One JSON object reports the 20 measured samples in order (`samplesMs`),
median and nearest-rank p95, minimum/maximum, fixture or
record byte sizes, platform and Node version, and process RSS baseline plus
after-sample snapshots. RSS is observed process memory, not per-operation allocation.
Stored reads include the capture store's file, directory and parent syncs; they
are not raw cached-file read timings. Unsupported
operations retain explicit rows without success timings. Keep these separate
from healthy samples. Each root's `cleanupMs` measures the owned-directory
cleanup attempt, including verification, or is `null` if there was no attempt.
If writing the ownership marker fails, cleanup only tries to remove an empty
directory. Any marker left behind, even a complete one, is retained under
`.strict-perf-<label>-*` in the selected parent and cleanup is reported as unverified.
Check `cleanupVerified` separately. Native Windows reports unsupported. Linux errors
or mounted-storage refusals provide no durability evidence. No thresholds are
adopted. The harness does not test crash recovery, power loss or production
activation; local and mounted measurements must not be conflated.

An unreadable dataset directory can abort the remaining operations for that root;
inspect root status as well as individual rows. A zero process exit is not an
acceptance gate: inspect every operation and `cleanupVerified` separately.

## Public guard and completion timings

Use the separate Linux runner for end-to-end process timings of the default
ask gate, Stop hook and `skel done`. Start with one smoke trial. Reserve a
trusted scratch parent outside any Git or skel project. Run again on a
mounted scratch parent to measure that profile separately.

On Linux, default `npm test` runs a one-file functional smoke trial and
fault-injection controls for this runner. Those checks require the expected
guard and completion behavior and verified cleanup; they impose no timing
thresholds and supply no performance baseline. Measurement runs, including
the 32-file and repeated-trial commands below, remain opt-in.

```sh
node test/live/strict-guard-benchmark.mjs --parent /tmp --files 1
node test/live/strict-guard-benchmark.mjs --parent /tmp --files 32 --trials 30
```

Each trial creates a new disposable project, home and separate state and
config paths under the selected parent. Setup tracks 1 or 32 fenced 4 KiB
files and approves this synthetic fixture through the CLI. The code and Node
executable stay where you launched them. Use the same checkout and runtime
for comparisons. No agent, credentials, browser or desktop are needed.

Each row measures elapsed milliseconds from spawning a fresh Node process
through exit, including imports and I/O. The empty Node invocation provides
context for startup cost. It does not measure a client SessionStart event.
The order is fixed, with no warmups, cache flushes, subtraction or retries.

1. Propose an in-fence Edit and an outside Edit. Require silence and an
   explicit ask respectively. The fixture applies only the in-fence edit.
2. Time the first clean Stop and a second clean Stop with the same session ID.
   Change the exterior. Require a corrective block followed by a notification
   without another block on unchanged drift.
3. Require completion to refuse that drift. Restore the exterior and check
   that Stop is silent and completion succeeds with the filled body intact.

The default is one trial and 32 files. Choose 1–30 trials. A complete run
reports raw rows, median, maximum and, only for 30 trials, nearest-rank p95.
A failed control, child timeout (15 seconds per call) or uncertain cleanup
returns a nonzero exit and suppresses all timings. Check `stage`, `completed`
and `cleanupVerified`. Ordinary interrupt handling waits for the synchronous
trial. A forced exit may leave a `.strict-perf-guard-*` directory for manual
inspection. These observations establish no performance budget, supported
storage profile or strict qualification.
