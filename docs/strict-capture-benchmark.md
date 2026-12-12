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
