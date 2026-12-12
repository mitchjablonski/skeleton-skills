# Offline paired X8 phase evidence

`node test/live/strict-phase-paired-report.mjs trials.json` reads a local JSON
manifest and prints a JSON diagnostic summary. The module also exports
`reportPairedTrials(manifest)`. It opens no desktop, invokes no command or
network service, and needs no credentials. This is evidence aggregation, with
no latency thresholds, pass/fail budget, or support claim. `strictState` stays
`unverified`.

To select existing private files directly, run
`node test/live/strict-phase-inputs.mjs selected.json`. This opt-in alternative
calls the same `reportTrial` reader and `reportPairedTrials` aggregator. It reads
only the explicitly selected files, prints only their diagnostic summary, and
writes no data or intermediate reports. It does not discover runs, capture a
session, open a seat, use credentials or set a latency budget.

The selection JSON has common provenance once and 1–2000 trial records:

```json
{
  "schemaVersion": 1,
  "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "scope": "synthetic-contained-restart",
  "dataset": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "environment": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
  "trials": [
    { "trialId": "trial-001", "condition": "idle", "markers": "idle.jsonl", "result": "idle-result.json" },
    { "trialId": "trial-001", "condition": "cpu-load", "markers": "loaded.jsonl", "result": "loaded-result.json" }
  ]
}
```

Paths may be absolute or relative to the selection file's directory. The library
entry point is `reportPhaseInputs(selection, { directory })` in
`test/live/strict-phase-inputs.mjs`; its directory defaults to the working
directory. The scope and digests have exactly the meanings and restrictions
below. Raw descriptions and extra fields are refused. The selection file is
limited to 1 MiB and each evidence file to 64 KiB, with size checks before reads
and a bounded read buffer. Nonregular files, including FIFOs, are refused before
reading; nonblocking opens also prevent a swapped FIFO from hanging the reader.
There is no Windows ownership API dependency. Inputs must be trusted local
private files. Windows share/device spellings (including forward or mixed
slashes) are refused before lookup and after normalization or canonicalization.
Windows paths must normalize to a drive-rooted path. Local components are checked
with lstat before realpath; symbolic links and junctions are refused before their
targets are followed. Linux symlink aliases are canonicalized for reuse checks.

Within one batch, each selected evidence path and file identity (device/inode)
may occur only once, across both marker and result roles. Canonical paths catch
symlink and spelling aliases; file identity catches hard links. Reuse, duplicate
trial/condition records, invalid common metadata or a malformed selection reject
the whole batch with exit 2 and only the fixed `invalid-input` object below.
An unreadable, missing, malformed or oversized per-trial input supplies no
healthy timing sample. A valid unsuccessful final result keeps its fixed outcome
when markers are missing or unreadable, without inventing abort counts. Other
file failures remain visible as `invalid-input`; malformed marker syntax uses
the existing reader's `invalid-markers` status. A result with a different scope
is `invalid-result`. A valid selection exits 0 with counts even if all trials
are excluded; that exit code does not mean that a run succeeded.

The summary contains neither selected paths nor trial IDs, raw descriptions,
marker bytes, result objects or unknown fields. Independent files with identical
contents are permitted. These checks cannot detect copied evidence under new
file identities, authenticate marker/result pairing or establish provenance.
They cannot identify network-mapped drive letters or protect against hostile
concurrent filesystem changes; selecting a mapped drive is outside this offline
local-input contract. Keep the
selected originals private and retain the unsuccessful runs too.

Prepare each `report` with the existing offline reader:
`node test/live/strict-phase-report.mjs markers.jsonl result.json`.
Keep unsuccessful reports too, including exit-2 reports. Never replace a failed
trial with a later successful retry under the same trial ID. Assign a fresh ID
when collecting a new pair. Keep original evidence privately for diagnosis.

The input has exactly these fields (repeat the record with `condition` set to
`cpu-load` for its matching load trial):

```json
{
  "schemaVersion": 1,
  "trials": [{
    "trialId": "trial-001",
    "condition": "idle",
    "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "dataset": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "environment": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    "scope": "synthetic-contained-restart",
    "report": {
      "strictState": "unverified",
      "status": "diagnostic",
      "scope": "synthetic-contained-restart",
      "hostMs": { "launch": 1, "ack": 2, "confirm": 3, "stop": 4, "restart": 5, "cleanup": 6 },
      "promptMs": 100,
      "restartPromptMs": 10
    }
  }]
}
```

`sha` is the full lowercase Git commit ID (40 or 64 hex characters).
`dataset` and `environment` are lowercase SHA-256 digests of separately retained,
canonical fixture and host descriptions. The fixture description should identify
the exact workload; the environment description should identify OS/runtime pins,
CPU affinity, filesystem and CPU-load recipe. Use the same environment description
for both conditions; condition identifies whether that recipe was active.
Digesting descriptions avoids publishing host names, paths or freeform notes.
The other accepted scope is `interactive-cli-local-fixture`. Trial IDs use 1–80
ASCII letters, digits, underscores or hyphens and are never emitted.

This tool cannot authenticate the supplied reports, digests or their provenance.
The existing marker/result files have no common run ID. Associate them correctly
before creating the manifest; assigning metadata later cannot prove that binding.
Keep witnessed human sessions (B1/B2) out of offline benchmark datasets. Their
wall-clock observations and refusals belong to the operator record. See the
[timing boundaries](strict-operator-session-checklist.md#3-x8-timing-boundaries-against-the-operator-ui)
for what the existing phase reader actually measures.

Pairing is by trial ID, independent of array order. Duplicate ID/condition records
are invalid input. A pair must have identical SHA, dataset, environment and scope.
Metadata mismatches are counted and excluded globally, without creating a context
group. A missing opposite condition also has only a global count and counts
as one `unpairedTrials` record. `matchedPairs` counts metadata-matched pairs;
`excludedPairs` counts those containing any unsuccessful report. Only two
`diagnostic` reports form a healthy pair. Different matched contexts get separate
output groups, so percentiles never pool different commits, datasets, environments
or scopes. Every metadata-matched context has a group, even when none of its pairs
are healthy. Such a group has counts and `matchedHealthyTrials: 0`, with no
`hostMs` or `operatorWaitMs` fields. An empty manifest has no groups.

Each group's `counts.matchedPairs` and `counts.excludedPairs` retain its own
matched and excluded pair totals. Its `counts.excludedByCondition` records the
fixed report statuses and abort/marker-unpaired sums for both reports in each
excluded pair. A `diagnostic` count there is the successful half of an excluded
pair; it still supplies no healthy timing sample. These per-context counters do
not include metadata mismatches or missing opposite-condition records.

`counts.byCondition` retains every fixed report status, plus per-phase `aborts`
and marker `unpaired` counts from unsuccessful reports. These marker counts are
separate from missing idle/load pairs. A refusal or failure, even in a matched
pair, supplies no timing sample. Unknown fields, statuses, phases, abort classes,
invalid numbers and malformed input reject the whole manifest: exit 2 and only
`{"strictState":"unverified","status":"invalid-input"}`. No input path, trial
ID, exception detail or unknown field is printed. Valid aggregation exits 0 even
when all trials are excluded; that exit code does not mean a run succeeded.

Each healthy group reports `hostMs` for launch, ack, confirm, stop, restart and
cleanup. `operatorWaitMs.total` reports `promptMs`; `insideRestart` reports its
`restartPromptMs` subset. The existing phase reader already subtracts restart
prompt wait from host restart time. Do not subtract it again or add it to total
prompt wait.

Each metric has idle, CPU-load, and paired CPU-load-minus-idle distributions in
milliseconds. Deltas may be negative. Each distribution reports `n`, median
(the mean of the two middle values for even n) and maximum. p95 uses nearest rank
`ceil(0.95*n)` only at 30 or more matched healthy trials **within that group**.
p99 uses nearest rank `ceil(0.99*n)` only at 1000 or more. Smaller samples omit
those fields entirely. Failed, mismatched and unpaired records never contribute
to these sample counts. These sample floors are reporting rules, not evidence of
statistical precision or acceptable latency.

These are completion-conditional distributions: timeouts and other aborted trials
censor the slow tail. Always read their exclusion counts beside the percentiles.
A healthy-only p95 or p99 cannot estimate the full latency tail when failures are
excluded; meeting the sample floor does not correct that censoring.

Run the offline checks with:
`node --test test/strict-phase-log.test.mjs`.
