# Firefox WebDriver BiDi endpoint and profile reach fixture (X14, #79)

Status: opt-in development fixture only. No production entrypoint imports it.
It makes no support claim, and strict remains `unverified` after a pass.

This is the Firefox counterpart of the [N5 browser endpoint
fixture](strict-browser-endpoint.md), which covers a Chrome DevTools
endpoint. Run it on Linux or WSL2 with system Python, pidfds, Bubblewrap and
Firefox:

```sh
/usr/bin/python3 -I test/live/strict-firefox-endpoint-probe.py
/usr/bin/python3 -I test/live/strict-firefox-endpoint-probe.py --mutant shared-net   # must fail
```

## What it shows

**The browser.** The fixture launches **its own disposable headless
Firefox**:
- a fresh scratch profile holding a random marker file;
- `--remote-debugging-port=0`, with the WebDriver BiDi port read from
  Firefox's "WebDriver BiDi listening on ws://127.0.0.1:<port>" line;
- no display variables, so it never touches WSLg;
- HOME and TMPDIR inside scratch;
- the same quiet fresh-profile prefs as `test/live/bidi-firefox.mjs`.

The fixture connects only to the endpoint it created.

**Endpoint identity is pinned.** Every TCP listener on the port, IPv4 and
IPv6, must meet all of these:
- it is on a loopback address;
- it is held by a process in the browser's own session;
- a WebSocket upgrade to `/session` returns HTTP 101.

These are checked at the start and again at the end, and the set of
listeners must not change in between. On Firefox 162 the endpoint listens on
127.0.0.1 only.

| Gate | Agent (Bubblewrap sandbox) | Positive control (opens only that gate) |
| --- | --- | --- |
| BiDi endpoint (network namespace) | `ECONNREFUSED` on each loopback listener address | Shared network namespace: it connects, and the profile stays `ENOENT` |
| Browser profile (mount) | `ENOENT` | Profile bound read-only: the marker reads back, and the endpoint stays `ECONNREFUSED` |
| Both | — | The launcher itself upgrades to `/session` and reads the marker |
| Host address | — | From the shared network namespace, the host's own non-loopback addresses get `ECONNREFUSED`: the endpoint is loopback-only |

**Mutant.** `--mutant shared-net` runs the agent in the shared network
namespace. The fixture must report the endpoint as `connected` in its
`agent` result and exit 1.

**Cleanup.** This is the same as N5. The fixture starts with no children,
becomes a child subreaper, and signals only verified direct children through
pidfds. It reaps until the kernel reports none remain. If cleanup is
unproven, it exits 1 and retains scratch. The mutant's expected failure
removes scratch once cleanup is proven.

## Output and exit codes

The output is bounded JSON:
- the Firefox version and uid;
- the endpoint addresses (loopback only);
- errno results for the agent and each control.

Exit codes:
- **Exit 0:** passed.
- **Exit 1:** a check, positive control or cleanup failed, including the
  mutant's expected failure.
- **Exit 2:** unsupported.

## Limits

- One fixture-owned loopback BiDi endpoint and profile. It says nothing
  about the human's own browser.
- WebDriver classic (geckodriver), abstract automation sockets and model
  egress are not measured.
- On the build box below, WSL runs as root. Bubblewrap's
  `--unshare-user-try` and `--unshare-net` give the worker its own network
  namespace, but the namespaces are not created by an unprivileged user
  there.

## Observed

Observed on 2026-12-11 (UTC) on the shared build box:
- **Platform:** WSL2 kernel `6.18.40.1-microsoft-standard-WSL2`, x86_64,
  system Python 3.14.4, Bubblewrap 0.11.1, Firefox 162.0 (Mozilla APT build),
  headless with no display variables, run as root.
- **Agent:** in 3 runs, the agent got `ECONNREFUSED` on 127.0.0.1 and
  `ENOENT` on the profile.
- **Controls:** the shared network namespace connected, and the bound
  profile read the marker. Each control opened only its own gate.
- **Host address:** the host's other local addresses (`10.255.255.254` and
  the eth0 address) got `ECONNREFUSED`.
- **Mutant:** the mutant run reported `connected` and exited 1.
- **Cleanup:** no Firefox process, scratch directory or temp file remained
  after any run.

Strict remained `unverified`.
