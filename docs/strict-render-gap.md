# X8 headless review timing

Use this opt-in fixture to investigate how much work remains after the listener
finishes serving a capture. It uses the prototype listener and decision page
with a synthetic whole-file manifest. It never opens a protected window, reads
a project, makes a decision or submits feedback. The result always says
`strictState: "unverified"`.

## Run one sample

Use a non-root Linux account, Node 22 and sandboxed Chrome installed at
`/opt/google/chrome/chrome`. Supply the expected SHA-256 from your independently
verified browser pin. Run one command per fresh profile.

```sh
node test/live/strict-render-gap.mjs --chrome-sha256 "$CHROME_SHA256" --files 1
node test/live/strict-render-gap.mjs --chrome-sha256 "$CHROME_SHA256" --files 32
```

The only sizes are 1 and 32 files. Each contains 64 lines and 4,095 bytes.
Chrome runs headless with a disposable home, a fresh profile, no desktop
environment variables and a private debugging pipe. Only the synthetic
fixture uses the pipe. Leave the protected launcher and its settings alone.

## Collect a paired series

Use a clean checkout and the same Chrome pin. On non-root Linux, put Node
22 on `PATH` and choose a CPU the current process is allowed to use. The
following example uses CPU 0 and Python 3.10 or newer. Each loaded trial
intentionally keeps one additional thread busy on the chosen CPU. Run it
on a development machine where that load is appropriate.

```sh
python3 -I test/live/strict-render-pairs.py --cpu 0 --pairs 30 \
  --revision "$(git rev-parse HEAD)" --chrome-sha256 "$CHROME_SHA256" > render.jsonl
```

Start with `--pairs 1` for a smoke check. The collector accepts 1–30 pairs
of 32-file trials. It pins itself to the chosen CPU, which Node and Chrome
inherit. Each sample runs separately with a fresh private directory under
`/tmp` to keep Chrome's socket paths short. Odd pairs start idle and even
pairs start loaded. The load thread runs only during a loaded trial.

Keep the complete JSON Lines output. The first line records the declared
revision, Chrome pin, CPU, kernel and load recipe. The revision is supplied
by the caller. Each sample is flushed as it finishes. The final summary
counts outcomes by condition, including successful halves of excluded
pairs. A missing summary means collection did not finish.

- Exit 0 means every pair completed. It does not qualify a runtime.
- Exit 1 means a pair failed or the series stopped. An incomplete view
  excludes the pair and collection continues. Other failures, including
  runtime changes, interruption or unproven cleanup, stop the series. No
  failed sample is retried. Check `attemptedPairs` against `requestedPairs`.
- Invalid arguments or unsupported collector prerequisites exit 2 before
  sampling. A rejected Chrome pin during a trial is recorded and stops
  collection with exit 1.

Only pairs with two successful samples contribute to timings. No healthy
pairs means no `ms` field. The collector computes loaded minus idle within
each pair and reports nearest-rank p95 only at 30 complete pairs. These
numbers describe the completed samples and can understate slow runs when
timeouts occur. Never pool them with operator-phase reports.

## Read a result

`servedToDomObservedMs` uses the same host monotonic clock for both events.

1. The listener finishes its single successful `GET /api/view` response.
2. The host receives an isolated-world DOM observer's completion signal. The
   page must show the expected status, window phrase, capture version, review
   round, ordered paths, line counts, final lines and unrevealed decision
   controls. The fixture rechecks the page and requires the same navigation's
   one-use completed-view evidence before accepting the sample.

This is a host-observed upper bound for reaching the checked DOM after the
served read. It includes response delivery, verification, parsing, rendering,
observer checks and notification overhead. It excludes startup and binding.
It cannot measure first paint, legibility, human response or a WSLg seat.
Keep it separate from paired operator evidence.

Exit 0 emits a sample. Exit 2 reports invalid arguments, an unsupported
platform or a pin mismatch. Exit 1 reports an incomplete view, interruption,
cleanup failure or other fixture error. Keep failed runs in the denominator.
The navigation has a 15-second observation deadline. On SIGINT, SIGTERM or
SIGHUP, pending protocol commands can take up to their own timeout to settle.
Cleanup checks direct Chrome child exit and profile removal and removes the
temporary home. This provides no evidence about protected process teardown.

## Local smoke measurements

At `a5d59cb` on WSL, Node v22.23.2 and Chrome 143.0.7499.192
(`7ee5f9e4bf6674e3b19d8c7fb952aea78385e6ba6caa6330d62ed9821558cf6f`),
three consecutive blocks of 1, 32, 32, 1 files ran serially without an
induced load. All 12 trials completed.

| Files | Source bytes | Samples | Median (ms) | Range (ms) |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 4,095 | 6 | 6.88 | 5.97–9.48 |
| 32 | 131,040 | 6 | 39.01 | 32.46–48.83 |

These small samples check the instrument. They establish no tail percentile,
latency budget or runtime qualification.

## Paired single-CPU observations

At `8cbec26`, the 32-file page took a median **33.01 ms longer per pair**
under CPU contention. All 60 runs completed, giving 30 matched pairs with
no exclusions. Keep these separate from the unrestricted smoke samples.

| Host-observed interval | Median (ms) | p95 (ms) | Maximum (ms) |
| --- | ---: | ---: | ---: |
| No induced load | 47.21 | 64.09 | 70.93 |
| One competing busy loop | 81.74 | 96.72 | 114.38 |
| Loaded minus idle within each pair | 33.01 | 53.51 | 59.99 |

An external Python harness collected the pairs below before the paired
collector was added. To repeat its protocol, use the paired command above
with the Node and Chrome pins from the smoke measurements. On WSL2
kernel `6.6.87.2-microsoft-standard-WSL2`, the harness set its own affinity
to CPU 0 before spawning Node, so Node and Chrome inherited it. Run the
32-file command once per condition with a fresh private home and temporary
directory each time. For loaded trials only, start one continuously runnable
Python thread on that CPU before launching Node and join it after Node
exits. Run idle first in odd pairs and loaded first in even pairs.

Calculate each difference before sorting. Use the mean of the two middle
observations for the median and the 29th smallest of 30 for nearest-rank
p95. With 30 pairs the tail estimate is sensitive to individual runs.
This diagnostic sets no latency target. The clock still includes observer
and notification overhead, which can also grow under CPU contention.

<details>
<summary>Raw paired observations in milliseconds, in pair order</summary>

```csv
pair,idle_ms,loaded_ms
1,43.668103,69.809231
2,42.353835,72.400166
3,70.926678,74.054993
4,41.592562,82.508403
5,37.427116,84.436800
6,54.388546,114.382007
7,58.636225,89.618635
8,37.776100,66.782026
9,57.911966,81.852137
10,39.431999,73.261254
11,36.541984,90.050483
12,47.983247,84.795801
13,51.773503,64.147269
14,52.484362,70.683446
15,37.360555,82.677127
16,42.130077,81.624698
17,49.782785,79.182400
18,50.465291,71.709009
19,41.896710,87.030351
20,35.917373,84.168506
21,48.580776,69.587777
22,47.488405,86.877873
23,51.397122,73.414143
24,64.085121,96.723778
25,46.911846,65.248515
26,50.911214,79.546932
27,46.928665,80.315755
28,38.366970,88.856502
29,39.620406,87.455885
30,49.560881,89.345846
```

</details>
