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
