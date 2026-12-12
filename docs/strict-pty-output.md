# Strict PTY output prototype

The N6 prototype in [lib/strict-pty-output.mjs](../lib/strict-pty-output.mjs) accepts raw bytes from one agent PTY stream and returns plain text. The opt-in WSLg witness prototype uses filtered output for its agent pane. Production launcher integration remains open. The only emitted characters are ASCII space through tilde and LF. CR, tabs, non-ASCII characters, and formatting are discarded. CRLF becomes LF. This lossy output is suitable for a plain transcript. It cannot reproduce an interactive TUI, cursor position, or inline progress updates that depend on CR.

Use a fresh `createStrictPtyOutput()` instance for each stream. Each `push(chunk)` accepts up to 16 KiB in a `Uint8Array` or Node.js `Buffer` and returns an independent string of at most that many characters. The filter snapshots each accepted byte view, keeps only fixed-size parser state across reads, and never buffers a pending control string. Invalid input closes the instance and throws. Subsequent pushes throw even if the input is corrected. `end()` closes the instance, discards unfinished framing, and returns an empty string.

- OSC ends at BEL or ST. DCS, APC, PM and SOS end at ST. Each introducer can use the ESC sequence or the raw C1 byte. ST can be ESC followed by backslash or a raw C1 ST. Inside DCS, doubled ESC is consumed as a pair. A DCS beginning with `tmux;` discards raw C1 ST as wrapped content and waits for the outer ESC-backslash terminator.
- CSI is discarded through its final byte in the range 0x40–0x7E. Ordinary ESC sequences are discarded through a final byte in the range 0x30–0x7E. While either is pending, unsupported bytes are discarded and a new recognized introducer takes precedence. CAN and SUB do not end a string. A stray raw C1 string introducer can hide the rest of a transcript if no matching terminator arrives before EOF.
- UTF-8 prefix state distinguishes continuation bytes from raw C1 bytes, including across reads. A byte in a recognized continuation position is discarded as Unicode. A byte that breaks the continuation is classified afresh. For example, UTF-8 encoding of U+009D is discarded as a character. Since it does not open an OSC string, printable bytes following it can appear. Ambiguous or malformed input may also hide adjacent text. Do not use this filter to redact content.

## Withheld output

An unterminated control string hides everything after it, and the transcript alone can't show that anything is missing. `withheld()` returns `null`, or a frozen `{ kind, bytes }` while a sequence is unfinished: `kind` is `osc`, `dcs`, `apc`, `pm`, `sos`, `csi` or `escape`, and `bytes` counts the bytes consumed inside sequences since the last emitted character. Bytes dropped as plain text (CR, tabs, non-ASCII) aren't counted. Only emitted text resets it; a new introducer doesn't, so repeated unfinished sequences can't keep it small. It stays readable after `end()`, so it also reports a sequence left open at EOF. A pending CSI or escape ends at the next final byte, so any letter ends it. Until then it hides digits, spaces, punctuation, LF and controls, so a stray CSI can hide numeric output such as progress lines or counters. Unlike real terminals, CAN and SUB don't abort it. A pending CSI is also normal for a moment when a sequence is split across reads, so `bytes` and the threshold matter more than a non-null result.

The opt-in witness launcher can show the host filter's kind and count after the driver stops. The launcher shows it in its own controls. It must never insert the indication into the transcript text, where agent output could imitate it. Checking `withheld()` after pushes for an idle-time indication and showing the notice in each real terminal emulator remain open for N6 acceptance (#78). The options for an idle-time notice are compared in the [idle-time withheld-output notice design note](strict-idle-output-notice.md). The [terminal-emulator fixture](strict-terminal-emulator-fixture.md) renders the advisory and hostile pane output in xterm on a private Xvfb display, and evaluates the idle-time notice. It is fixture evidence, not that acceptance.

The witness relay sends filtered text to the pane and finalization status on
a separate host-only pipe. An operator who cannot
observe the expected reply should record the transcript as incomplete and
inspect the final JSON. If it lists `leftover` directories, follow the
[leftover guidance](strict-human-desktop.md#operator-run-for-the-real-wslg-window).
A missing notice leaves transcript completeness unverified. The report is
advisory and the expected reply and final result still determine the witness.

This filter treats plain ASCII as data and makes no claims about the text's origin or trustworthiness. N6 still requires manual acceptance in each real terminal emulator before deployment. That acceptance must cover the full output path and confirm that downstream rendering treats the result as plain text.

Run the focused tests with `node --test test/strict-pty-output.test.mjs`.
