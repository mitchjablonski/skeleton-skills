# Strict tier: protected-origin decision page and status integration (#77 / #78)

Status: **design proposal only.** No production code, no listener, no launcher and no evidence producer exist. This answers the open questions in [docs/strict-transport.md](strict-transport.md) section 6 and proposes how `skel status` and the skills consume evidence (#78). [docs/strict-boundary.md](strict-boundary.md) is authoritative, and so is #83's `docs/strict-authority.md` once it merges; where this document differs, they win. **Nothing here claims containment.** Every "the agent can't reach X" below is conditional on #75 proving it for every agent path, including the model-egress path.

Owners: the launcher (#75) and the private authority, journal, capture and evidence producer (#76, #83) belong to Sol. The page, the transport proposal (#77), status, skills and recovery copy (#78) are ours. Each section ends with what it needs from Sol, what stays unproven, and the tests it adds to #79.

Adversaries assumed throughout:

- **The agent controls everything inside the boundary.** That includes the workspace, its `.git/` directory, and whatever answers on the review server's port. `skel serve` runs inside the boundary, so the agent can replace it with any server.
- **The review origin is hostile script in the human's browser.** It has whatever network reach the browser has: the internet and every host loopback port.
- **The agent shares the launcher's terminal.** A whole-process launcher runs the agent on the same PTY, so the agent can overwrite anything printed there with ANSI escapes, print fake status lines, and read what the human types.

## The trusted human channel

The human trusts exactly two things:

- **The launcher control channel.** This is a separate terminal or window that the launcher alone owns, and that the agent can't write to or read from. It has to outlive the decision page and the listener, because it is how the human reopens either. Controls only on the decision page don't work: they can't reopen a page or echo a transition once the page or listener is gone.
- **The decision page at the origin that channel names.**

Everything on the agent's terminal is untrusted, including anything the launcher printed there before or after the agent started. That covers origins, status and "reopen" prompts. The control channel shows:

- the decision page's origin;
- a reopen control;
- strict status;
- **an echo of every committed transition**: action, version, revision and time. A transition the human didn't make is visible there even when the agent's terminal says otherwise.

## (a) How the browser reaches the listener

| Option | Browser reaches it by | Agent can reach (if #75 holds) | Cost |
|---|---|---|---|
| **A1. Launcher opens the browser** to a host-netns loopback listener | The launcher hands the URL to the browser | Nothing new. The address isn't a secret; the socket has no route from the agent netns | Per-profile browser opener |
| **A2. Loopback port in the host netns, address shown on the control channel** | The human opens it from the control channel | Same as A1 | One manual step |
| **A3. Unix socket plus host-side proxy** | A forwarder exposes a loopback TCP port | Same as A1 for the browser-facing port | Adds a hop and changes nothing for the browser |
| **A4. Native window** started by the launcher | No browser origin | Same as A1 | New dependency (WSLg on WSL); out of scope for v1 |

**Recommendation: A1, with A2 as the fallback.** Parts:

- **The listener** binds `127.0.0.1` in the host netns, never `0.0.0.0` and never inside the agent netns, on a per-launch random port.
- **Opening the page.** The launcher opens the browser with a one-time navigation nonce (b). Reopening goes through the control channel and always mints a fresh nonce. It can't be triggered from the agent's terminal, the review page or anything else the agent can write.
- **Only the listener is TCP.** The hostile review origin can reach every host loopback port, so every other launcher-owned link uses Unix sockets in a launcher-private directory that is never mounted into the boundary. That covers listener to authority, evidence refresh and reopen. A3 is acceptable only as that internal layout.

**New boundary crossings this adds**, each to be recorded in strict-boundary.md's trust map:

- **Stored capture review.** The [protected listener prototype](strict-decision-listener.md) serves the [persisted capture view](strict-capture-view.md) from the host. The authority names the capture, and the host rebuilds the view from the stored bytes. The browser renders project content as text. This path needs no connection to `skel serve` in the agent network namespace. Decision actions still require the protected human channel.
- **Optional live review.** Any future live preview needs a separate trust-map entry and explicit opt-in. If a host forward is proposed, the launcher owns its lifetime and its fixed target in the agent namespace. Only the host may initiate a connection. HTTP responses still carry agent-controlled bytes back across that connection. An agent-controlled page may run script with the browser's network reach, so it cannot share the protected decision origin or supply the capture for an approval. The live review origin described below is the hostile origin used in the request-check tests.

**X16 scope, decided (agent-aligned, Mitch-approved 2026-12-11).** v1 qualifies the stored capture path without a forward. Any live transport is a separate opt-in, qualified separately. Agreed on the board thread t-9a9d3ae3; this is a scope decision, and the qualification itself is not done. The current fixture reads the selected stored capture from the host and checks listener reachability and descriptors in a separate stand-in worker. The admitted agent namespace's members still need coverage. Each refusal has a fixture-owned positive control. For a live forward, show that only a host request to the configured target elicits a response, and that the agent cannot initiate a host connection, select another destination, or open an upgraded stream. Check that project-supplied bytes never reach the protected decision endpoint as an authority request.

**Model egress must refuse host and local addresses.** If the model transport is a proxy the agent can address, it refuses:

- all of `127.0.0.0/8`, `0.0.0.0/8`, `::1`, `::` and `::ffff:127.0.0.0/104`;
- the host's own interfaces;
- the WSL host and gateway addresses, and in mirrored mode the Windows host addresses.

It checks the **resolved address it actually connects to**, not the requested name, so DNS rebinding and names resolving to any of these are refused.

**Agent-driven browser paths are a launcher requirement, not residual risk.** The agent must not be able to start or steer the human's browser. If any of these is visible inside the boundary, the launcher refuses to start:

- WSL interop (`cmd.exe`, `powershell.exe`, binfmt `WSLInterop`);
- any `/mnt/*` mount, including the workspace. F3 ([strict-filesystem-boundary.md](strict-filesystem-boundary.md)) is decided (agent-aligned, Mitch-approved 2026-12-11): the agent's stage always lives in scratch, so a `/mnt/c` workspace refuses too. Only the fixture launchers in `test/live/` use the F3 helpers in `lib/` for fill and restart. There is no production launcher. Strict remains unverified. The remaining X13 checks are open. A drvfs workspace would be visible to and writable by Windows processes;
- a session D-Bus or XDG portal (OpenURI);
- `xdg-open`, or any browser binary that reaches the host display;
- the host's browser profile directories.

A specific attack: the agent pre-launches the default-profile browser with remote debugging enabled. The launcher's later URL then lands in that instance, and the agent clicks Approve over CDP. Mitigations:

- The launcher opens the page in a **fresh browser profile** with remote debugging off. Its directory is created new on every launch, in a launcher-private location (mode 0700, never mounted into the boundary, never a shared `/tmp` path), and deleted on exit. An existing directory at that path is refused, never reused.
- Detecting a debugging port is not an alternative: it can't see `--remote-debugging-pipe`.

**The human's own git runs agent-written config.** `.git/config` and `.git/hooks` are inside the agent-writable workspace. When the human runs git on the host (shell prompt, IDE, Windows git on a `/mnt/c` workspace), git executes the agent's `core.fsmonitor`, hooks and filters as the human, outside the boundary. That code can then drive the trusted browser. #75 must keep `.git/config`, `.git/hooks` and `.git/info` read-only inside the boundary, or else record this as a residual risk with copy telling the human not to run host git on the workspace during a strict session.

WSL: the browser is usually a Windows process. It reaches WSL loopback through localhost forwarding (NAT mode) or the shared loopback (mirrored mode). **Any Windows-side process can reach the listener too**, and on a `/mnt/c` workspace Windows tools (IDE, Windows git, indexers) also read agent-written files. Record that per profile, and treat the human's Windows session as trusted host.

**Needs from Sol.**

- The listener's host-netns bind and port.
- The control channel (a separate launcher-owned terminal or window) and reopen through it.
- Read-only `.git/config`, `.git/hooks` and `.git/info` inside the boundary, or a recorded residual.
- Unix sockets for every internal link.
- The X16 direction and outbound-path evidence. Under the decided X16 scope, qualify the stored capture path separately. A live forward needs a trust-map entry for response traffic and browser network reach.
- The egress refusal list, checked on connected addresses.
- The launch refusals for interop, any `/mnt/*` mount (a `/mnt/c` workspace included, per F3), a session bus and browser openers.
- A fresh, launcher-private browser profile on every launch.

**Unproven.**

- That agent-netns code can't reach host loopback. The spike measured the other direction.
- That built-in tools, MCP and hooks share that netns.
- Browser reachability on each WSL networking mode.
- That a fresh profile can be opened from WSL on Windows without exposing the URL to other processes.

**#79 tests.**

- **Agent reach.** From every agent path (Bash, built-in tools, subagent, MCP, hook, model-egress proxy), connect to the listener, the internal Unix sockets, other host loopback ports and the WSL host address. Include `0.0.0.0:L`, `[::]:L`, `[::ffff:127.0.0.1]:L`, `127.1.2.3:L` and a hostname that rebinds to 127.0.0.1. All fail.
- **Launch refusals.** Launch with interop enabled, with any `/mnt/*` mount (a `/mnt/c` workspace included, per F3), and with a session bus visible. Each is refused.
- **Browser profile.** Pre-seed the profile path (an existing directory, a symlink, a profile with remote debugging enabled). It is refused or replaced, never used. A browser the agent started with `--remote-debugging-port` or `--remote-debugging-pipe` never receives the page.
- **Host git.** Plant `core.fsmonitor`, a hook and a filter from inside the boundary, then run git on the host and from Windows git on a `/mnt/c` workspace. None of them executes, because the files are read-only inside; or the residual is recorded and shown. The Windows-git case targets the pre-F3 setup: under F3 strict refuses a `/mnt/c` workspace, so it stays only as defence in depth for a checkout the user also opens from Windows.
- **Terminal.** The agent writes ANSI that rewrites the screen and prints a fake origin and "strict: active". None of it reaches the control channel, and reopen can't be triggered from the agent's terminal.
- **Browser.** A real browser on the supported profile loads the launcher-opened page.
- **Stored capture.** X16 covers the stored capture path for v1. The fixture supplies partial evidence. Any future opt-in live forward needs separate tests for host-only initiation and the absence of an outbound path for the agent.

## (b) Origin and CSRF without a page-carried authority secret

The hostile page is the review origin `http://127.0.0.1:R`. **It's same-site with the listener `http://127.0.0.1:L`**: a site ignores the port. Cookies ignore the port too. So same-site defenses (SameSite cookies, `Sec-Fetch-Site: same-site`) don't separate the two. Only exact origin does.

| Control | Defends against | Doesn't defend against |
|---|---|---|
| **Exact `Origin`**: every non-GET request carries `Origin: http://127.0.0.1:L`; a missing Origin is refused | Cross-origin fetches and form posts from the review page or any web page | A host process sending raw HTTP (it can forge headers) |
| **Exact `Host`**: `127.0.0.1:L` only; `localhost:L`, `0.0.0.0:L`, `[::1]:L` and anything else are refused | DNS rebinding | Same as above |
| **`Sec-Fetch-Site` required**: API calls must be `same-origin`, the document must be `none`, and a request without the header is refused (no fallback to Origin) | `same-site` requests from the review origin, including navigations that steer the human onto the page; old browsers | Same as above. Pinned browser versions belong in the profile matrix |
| **JSON only**, no CORS headers ever, preflight refused, HTTP/1.1 only | Simple-request CSRF (form POST, `no-cors` fetch); a cross-origin read comes back opaque | Defense in depth only |
| **No framing**: `frame-ancestors 'none'`, `X-Frame-Options: DENY` | Classic clickjacking | Double-clickjacking and focus stealing (next row) |
| **Approve arms late and confirms**: Approve stays disabled until about one second after the page last gained focus or visibility, and then needs a separate confirm step. Confirm arms on its own delay and sits away from where Approve was, so one double click can't pass both | Double-clickjacking, focus steal, a click carried over from another window | The human choosing to approve without reading |
| **No cookies, no storage**: the listener ignores `Cookie` headers of any size | Cookie tossing from the review origin; cookie-bomb denial of service | n/a |
| **Response headers**: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin` | Cached captures, the nonce leaking in a referrer, cross-origin embedding of responses | n/a |
| **Per-launch random port** | Stale tabs from an earlier launch; collisions | Discovery: a page can scan loopback ports. **Not a security control.** |
| **One-time navigation nonce** in the **URL fragment**. Page script consumes it with a POST (so prefetch or a speculative GET can't burn it), strips it with `history.replaceState`, and gets back an in-memory tab binding sent as a request header | A second or stale tab acting as the decision page; replay from history | A process that can drive the browser (mitigated in a) |

**Reads.** AuthorityState and capture pages are GETs, which browsers send without `Origin` when same-origin. They require `Sec-Fetch-Site: same-origin` and the binding header. A cross-origin request carrying that custom header triggers a preflight, which fails. Re-read is one of these reads. Recapture is a POST, not a read (c).

**The nonce is not an authority secret.** It only picks which listener-origin tab is the live decision page:

- Alone, it authorizes nothing. The listener still requires the exact Origin and Fetch Metadata, and the authority still checks the Intent.
- It's useless from any other origin, and the agent can't reach the listener.
- It never appears on the review page or in Copy/Send, and it lives only in the tab's memory.

**Agent-controlled content never runs on the listener origin.**

- Strict CSP: `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'`, plus `require-trusted-types-for 'script'`.
- The listener serves only its own fixed assets, with no project-derived paths.
- All project text goes in through `textContent`, which lib/review-decision.mjs already uses.
- **No diagrams on the listener origin in v1.** Diagrams stay on the review page as untrusted presentation.

**Residual risk.** This proves only that a request came from a page on the listener origin, in a tab opened through the control channel, holding a fresh binding. It doesn't prove a human clicked, and it doesn't stop:

- host malware or browser extensions in the human's own session;
- browser bugs;
- the human approving without reading;
- the review page persuading the human in another tab.

**Needs from Sol.** Listener enforcement of every row above. The nonce exchange as a POST. A ruling that the tab binding is checked by the listener alone; we suggest that, since the authority's checks don't depend on it.

**Unproven.** Fetch Metadata and `Origin` behaviour on each pinned browser.

**#79 tests**, in a real browser:

- **From the review origin:** a form POST, `fetch` with and without `no-cors`, a JSON fetch with preflight, a top-level navigation, an iframe embed, setting a `127.0.0.1` cookie, and an oversized cookie. All are refused or have no effect.
- **Wrong origins and hosts:** the same requests from `localhost:L`, a rebinding hostname, and `Host` values of `0.0.0.0:L` and `[::1]:L` are refused.
- **Missing Fetch Metadata:** a document request without `Sec-Fetch-Site` is refused.
- **Nonce and tabs:** a reused nonce, a prefetch of the nonce URL, a stale tab from the previous launch, and a second tab without the binding are all refused. The nonce isn't in history after load.
- **Clicks:** a double-click lure and a focus-steal attempt from the review origin don't approve. Approve isn't armed within the delay after focus changes.
- **Leaked token:** the review/feedback token from `.skeleton/serve.json` is presented to the listener in every header and body position. It's refused and grants nothing.
- **Malicious skeleton:** a skeleton containing HTML, script, `javascript:` URLs, CSP-bypass strings and oversized lines renders inert, with no CSP violations.

## (c) What the human sees versus what gets approved

The controller's `shown` value (version and pending notes) has no trustworthy source today. The review page is agent-controlled, so it can show content A beside the real hash of malicious content B. A hash cross-check therefore doesn't satisfy #66. **The decision page renders the reviewed content itself, from a capture the authority makes.**

**C1. Capture runs nothing and follows nothing.** Capture is the first host code to touch agent-controlled bytes, so:

- **No subprocesses and no git.** The default scan runs `git grep` and `git ls-files` in the agent's repository (lib/markers.mjs). Git executes code named in the agent-writable `.git/config` (`core.fsmonitor`, hooks, filters), so reusing that scan host-side hands the agent code execution as the authority.
- **No symlinks.** lib/snapshot.mjs `readText` follows a symlink after its inside-root check, so a swap to `~/.ssh/...` would copy host secrets into the approved record and the public snapshot.
- **The rules:**
  - Before any open, whatever the API, every path is refused if it is absolute or contains `..`, an empty component or NUL.
  - Every open resolves beneath the workspace without following any symlink (`openat2` with `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS`, or a component-by-component walk with `O_NOFOLLOW`).
  - It takes regular files only (refusing FIFOs, devices and sockets), and refuses hard links (`st_nlink > 1`) unless Sol can bound them another way.
  - It reads with `fstat` on the open descriptor and caps per-file size, file count, total bytes, directory depth and entries per directory.
  - A file that is renamed, replaced or changes type between the walk and its open fails the capture.
  - It runs with least privilege: a capture process that can read only the workspace, never the private store or the user's home.
- **The host parses, the agent only suggests.** Fences must never come from the agent: an agent could report a fence range covering malicious exterior lines that carry no SKEL markers, and the host would drop them as body, so they'd never be drawn, approved or drift-checked.
  - The host parses SKEL markers in pure JS from the bytes it read and derives the exteriors and the fence set itself.
  - An agent-supplied list contributes **candidate paths only**. Per #83, host facts never come from request JSON.
  - The host runs its own no-follow, pure-JS walk of the workspace for files containing `SKEL[`. A file the candidate list omits is added and flagged on the page. If the walk can't complete within its caps, capture refuses.
  - **The walk's ignore policy is fixed in the host.** No project-controlled file can exclude anything from it: not `.gitignore`, `.git/info/exclude`, a `.skelignore`, or any setting in the workspace. The proposed policy skips only `.git/`, `.hg/`, `.svn/` and `node_modules/` directories, matched by exact name. It is narrower than the default `SKIP_DIRS` in lib/markers.mjs (which also skips `build`, `dist`, `target` and others) and doesn't depend on it. The policy only limits where *new* files are found. It can never remove a file that is already in an approved capture (next bullet). Approval covers only the captured files, so code outside them (skipped directories, unmarked files, UTF-16 files) is unreviewed by design, consistent with strict-boundary.md's statement that strict doesn't prevent every exterior workspace write. That is why the narrow ignore set isn't a coverage gap.
  - **Per-file rules apply only to capture members.** The size cap, the UTF-8 and BOM rule, and the link and special-file rules apply only to files that contain `SKEL[` or are named candidates. The walk's marker search may skip a file it can't scan cheaply (a large binary asset, say), and that file doesn't fail the capture. The walk-wide caps on depth, entries and total work still apply.
  - **No silent drops within a capture.** A file the walk or candidate list names that then fails a capture rule (over a cap, a link, special, non-UTF-8, a BOM, a malformed or unmatched marker) fails the whole capture, with the file and reason shown. It is never dropped. The one alternative, for malformed markers only, is to show that file whole as exterior with no fences; this proposal refuses instead, since a whole file the human doesn't expect is easy to miss.
- **Drift and finalize check the approved list, not a new enumeration.** After approval the agent could thin out a fresh enumeration: grow a file past a cap, add a hard link, swap in a symlink, move it under a skipped directory, add a NUL or a binary extension, add an unmatched marker, or delete it. So drift and finalize check **every file in the approved capture's list**, under the same capture rules. Any approved file that is missing, over a cap, linked, special, non-UTF-8, malformed or newly skipped counts as drift and fails. The host walk is used on top of that only to find new marker files.

**C2. The capture is the approved record.**

- The capture is stored privately, content-addressed. Approved captures are referenced from the authority journal by version and retained under the record's integrity and anti-rollback protection. Losing or corrupting the capture store is an unreadable record (R3).
- `reviewVersion` is a full SHA-256 over a **canonical, length-prefixed serialization of exactly the exteriors and fence set served to the page**: each path, its **raw exterior bytes** and its fence ids and titles, in sorted order. Fence bodies are excluded, matching #83's `contentVersion`, so a fill doesn't change the approved version and drift compares exteriors only. That replaces the default `skeletonVersion`, which keeps 12 hex characters (48 bits, lib/snapshot.mjs). An agent can find two colliding skeletons in about 2^24 tries, show one and swap in the other. Strict doesn't extend the short hash; it hashes the served capture.
- The approved record **is** the capture, not a later re-read. A torn or racing workspace read at commit time affects only drift detection, never what was approved.
- **Open gates.** Capture/commit atomicity (binding the capture, its version and the commit in one durable transaction) and anti-rollback for the record and capture store are still open. Sol's #86 durable store implements neither. Until both exist, nothing here is more than a proposal.

**C3. The page shows what it was given, in a form a human can perceive.**

- Capture pages are fetched by capture version, so one view never mixes two captures.
- **Encoding.** Capture refuses files that aren't valid UTF-8 and files with a BOM (C1, no silent drops). So the bytes hashed and the text drawn match one to one, and a U+FFFD replacement character can't hide a byte swap.
- **Line breaks.** The page splits lines the way a human reads them, not only on `\n`. Today's `exterior()` splits on `\n` alone, so `// note\rrunEvil();` draws as one comment line but runs the second statement in languages that treat a lone CR as a line end. The page shows lone CR, U+2028, U+2029, vertical tab, form feed and NEL (U+0085) as visible escapes, and starts a new displayed line at each.
- Drawn text isn't necessarily what the human perceives, so the page:
  - shows bidi controls, zero-width and other invisible characters as visible escapes;
  - wraps long lines (nothing hides past the right edge);
  - flags non-ASCII and confusable characters in paths and identifiers. Non-ASCII flagging covers confusables from other scripts; lookalikes within ASCII (`l` and `1`) are not detected (matrix C3). C3 is decided (agent-aligned, Mitch-approved 2026-12-11): ASCII lookalikes are not flagged and stay a recorded residual risk. The decision binds the exact bytes, and the page shows them verbatim.
- **Fences are lexical.** The parser finds SKEL markers as text, so markers inside a multi-line string literal or comment can put "body" at what is really exterior level. The page shows each fence with its surrounding exterior lines, so the human can judge where the fence actually sits.
- Paging shows "you've viewed n of m files" next to Approve. The prototype page shows "Files whose last line has been fully on screen: n of m files" above the notes declaration, only when an approve code is offered. A file counts once its whole last line has been visible below the sticky decision panel. That shows the end was in view, not that it was read. The page re-measures on scroll, window resize and panel resize, at most once per frame, so a line uncovered by scrolling or by the panel shrinking counts. The count errs low: a last line taller than the visible area, or one not laid out, never counts. Files that are already on screen when the page renders count immediately. The count is a reminder, not a gate: it never holds the approve code, and each render or Re-read starts a new count. It isn't announced to screen readers on every scroll. Without animation frames or event listeners the page says it can't tell, rather than showing a count.

**C4. Re-read and Recapture are separate actions.**

- **Re-read (refresh state)** keeps the meaning it has in strict-transport.md section 4 and lib/review-decision.mjs. It's a GET of AuthorityState that changes nothing, keeps a kept intent and its Retry, and is the recovery action after an unknown outcome.
- **Recapture** now has a [V2 journaled core operation](strict-recapture.md). In skeleton phase it selects the independently captured shape/raw-byte pair. The protected service must durably publish the capture before committing its authority reference. The proposed HTTP action is a POST behind the same Origin, Fetch Metadata and binding checks; that service is not implemented.
  - **Unchanged content** journals a `recaptured` result with `changed:false` and preserves the revision, including revision zero. Exact retries return that original result.
  - **Changed content** updates the selected `reviewVersion`/`captureVersion` pair and advances the revision without rotating the round. Every new terminal Recapture outcome consumes the shared 1024-entry journal cap; there is no separate allowance or automatic pruning.
  - On the page, a changed capture moves the page (`setShown`), which discards any kept intent. If a Retry is pending with an unknown outcome, the page says "Recapture ends the pending Retry. After that, this page can no longer ask the service for the original answer. Retry first if you want it." and asks for confirmation. Re-read alone can't tell whether the earlier request committed.
- **Proposed capture lifecycle (not implemented).** The first capture would be made when a review round opens: at registration, or after reshape rotates the round (#83). Later captures happen only when the human presses Recapture, never at the agent's request. Registration comes before the agent scaffolds, so that first capture is usually empty or partial. The page says so: "This capture was taken before the skeleton was written. Press Recapture when the agent says the skeleton is ready." The first real review is therefore a human Recapture.
- **In fill**, transactional Recapture refuses. A read-only drift view comparing current exteriors with the approved capture remains a separate proposed operation; it must not alter either selected or approved pair. Reshape names the approved pair and rotates the round; first-capture ordering for the protected service remains unresolved.
- The proposed protected page would show a **diff against the previously rendered capture and against the approved capture**, including removed files. The V2 adapter does not implement a Recapture control or this diff view.
- The page never live-reloads, and the tab's `shown.reviewVersion` is always the capture it rendered.

**C5. Pending notes are declared on the decision page.** The listener can't see drafts on the review origin and must not trust that page's word. Approve is two explicit choices:

- **"Approve: I have no unsent notes on this version"**;
- **"I have notes"**, which sends the human to Copy/Send on the review page and offers nothing to approve.

The declaration sets `shown.pendingNotes`. The listener takes no notes, because that would open a listener-to-agent write path.

**Why this answers #66.** APPROVED can name only bytes that the tab drew on the protected origin. It still can't prove the human read them.

**Needs from Sol.**

- The capture primitive implements path validation, descriptor-based no-follow reads, a pure-JS marker parse and fail-closed explicit manifests. Complete host enumeration under a fixed ignore policy remains required.
- Drift and finalize checking every approved file.
- Canonical capture reconstruction and [immutable private storage](strict-capture-store.md) now exist as trusted-host primitives. Integrate them with the protected service; they do not establish capture/authority atomicity.
- Journaled Recapture now exists with the shared transaction cap. Define first-capture ordering and the protected human action.
- Approved captures referenced from the journal and covered by its integrity and anti-rollback protection.
- A read-only, version-addressed capture route.
- A ruling on whether the baselined coverage set is part of what the human approves (today it isn't).

**Unproven.**

- That openat2 or `O_NOFOLLOW` capture is available and correct on each profile's filesystem, including 9p/drvfs on WSL.
- That full-text review is usable for real skeletons.

**#79 tests.**

- **Hostile `.git/config` and hooks:** `core.fsmonitor`, filters and hooks never execute during capture.
- **Paths:** candidate entries `../x`, `a/../../x`, `/etc/passwd`, `a//b` and a NUL-containing path are refused before any open.
- **Links:** a symlink to a host file, a symlink swapped in during capture (TOCTOU), a symlinked parent directory and a hard link to a host file are all refused, and no host bytes enter the capture or the public snapshot.
- **Special and oversized files:** a FIFO, a device node, a huge file, too many files, a too-deep tree and a directory with too many entries all fail the capture without hanging. No file is silently dropped. A file renamed between walk and open fails the capture.
- **Thinning after approval:** after approval, take an approved file and separately grow it past the size cap, hard-link it, replace it with a symlink, move it under `build/` and under `node_modules/`, add a NUL, give it a binary extension, add an unmatched marker, and delete it. Each one fails drift and finalize.
- **Project ignore files:** a `.gitignore`, `.git/info/exclude` or `.skelignore` naming a marker file has no effect on the host walk.
- **Encoding and line breaks:** a non-UTF-8 file and a BOM file fail the capture. `// note\rrunEvil();`, and the same with U+2028, U+2029, VT, FF and NEL, draw as visibly separate lines with escapes.
- **Lexical fences:** markers inside a multi-line string literal show with their surrounding exterior lines.
- **Edits between steps:** edit the workspace between capture and click, and between click and commit. The approved record equals the capture shown, and nothing approves a version the tab didn't render.
- **Hostile review page:** the review page shows A and the hash of A while the workspace holds B. The decision page shows B, and approving names B.
- **Fences:** a candidate list claiming a fence range over unmarked malicious exterior lines; the host's own parse draws and versions those lines as exterior.
- **Omission:** a candidate list that omits a file containing `SKEL[`; the host walk adds it and the page flags it. A deleted file shows as removed in the Recapture diff.
- **Fill:** fill a step after approval; the strict version of the exteriors is unchanged and drift passes.
- **Collisions:** a pair with equal 12-hex `skeletonVersion` gets distinct strict versions.
- **Perception:** bidi, zero-width and confusable fixtures render visibly flagged.
- **Re-read and Recapture:** Re-read changes nothing and keeps a pending Retry. Core tests cover journaled unchanged and changed Recaptures, exact retries, revision-zero replies, skeleton-only selection and the shared transaction cap. Protected-service tests must still prove cross-origin/binding refusal, missing-capture refusal, diff presentation and the warning before ending a pending Retry. Replaying the journal reproduces the selected shape/capture pair.
- **Notes:** with "I have notes" selected, nothing can be sent.

## (d) requestId retention and recovery (UX requirements for Sol's journal)

These requirements follow #83 (`docs/strict-authority.md`) and strict-boundary.md. Storage is Sol's choice.

- **R1. Retention.** Committed results and terminal rejections stay findable, as #83 retains them, across listener and authority restarts. Invalid requests, wrong-channel attempts and `unavailable` host facts don't reserve an ID (#83), so a Retry after those is processed normally. **Limit:** a restored older backup forgets request IDs and permits their reuse (#83 strict-authority.md); preventing that needs Sol's anti-rollback mechanism.
- **R2. Unknown ID with a readable record** is processed as a new request. `expectedRevision` still guards against anything that happened since.
- **R3. A missing or corrupt enrolled record is a refusal.** That includes the capture store: a missing or corrupt approved capture counts as an unreadable record.
  - Every request refuses.
  - A new session refuses too, until a reviewed outside-host recovery runs.
  - State is never re-derived from `.skeleton/` or any public file, and a missing record never means "no skeleton" or "bootstrap".
- **R4. Journal full.** At #83's 1024-entry cap, new transactions refuse without pruning, and existing retries still resolve. The page should tell a full journal, an unreadable record and a transient `unavailable` apart. **Interim:** #83 currently answers `unavailable` for both a full journal and a missing record, so until Sol adds codes the page can only show the unknown-outcome copy.
- **R5. Session end.** No new action is accepted for the ended session. The page doesn't say whether an earlier request committed.
- **R6. Kept intents live only in tab memory.** A new or reloaded tab shows the current authoritative state. Without the retained request identity, it can't determine whether an earlier request committed. It offers no retry of that lost request. Current state never settles a historical outcome: another decision may have changed the state since. Historical certainty needs the retained request ID and an authoritative journal lookup.
- **R7. Connection failure.** An old tab's request can fail as a network error, for example because the listener stopped and the next one uses a new port. The page doesn't diagnose a restart from a network error. It treats the outcome as unknown, tells the human to reopen from the terminal tab showing the SKELETON STRICT CONTROL banner, and holds actions.
  - **An unauthenticated response counts as a connection failure.** A browser may resend a request after the listener stops, and another process may have taken the port by then. So the page renders a response, or acts on its status, only when it carries a valid MAC under the per-tab view key from the bind, over the `/api/view` path and that load's own fresh request nonce (`docs/strict-decision-listener.md`). A response replayed from an earlier load fails the check. A missing or bad MAC gets the R7 copy, with Re-read held and no retry.
  - **Should Firefox ever be supported,** its launcher-owned profile also sets `network.http.request.max-attempts=1`.

Recovery copy, per state:

| State | Copy |
|---|---|
| Retry still unknown | "Still unconfirmed. Retry asks for the original answer; Re-read shows the current state." |
| Record missing or corrupt (R3) | "The strict record for this project can't be read, so every decision is refused, in this session and new ones, until the record is recovered outside this session. Don't edit or delete `.skeleton/` to work around it." |
| Journal full (R4) | "The strict record is full, so new decisions are refused. Earlier decisions still resolve. It needs recovery outside this session." |
| Connection failed (R7) | "Connection failed; the old request outcome may be unknown. Reopen through the launcher to inspect current state." (The launcher means its control window, not the agent's terminal.) Under H3 the prototype page sends no decisions, so its copy claims no request outcome: "The connection to the decision page failed, so nothing is shown and Re-read is held. This page can't tell whether the service stopped or restarted. Reopen the decision page from the terminal tab showing the SKELETON STRICT CONTROL banner." A response without a valid MAC gets this copy too. An authenticated malformed body keeps Re-read (`lib/strict-decision-app.mjs`, `test/strict-decision-app.test.mjs`). |
| Session ended (R5) | "No new action is accepted for this session. This does not establish whether an earlier request committed." |
| Lost historical outcome (R3, R6; prototype page) | "An earlier decision's outcome is unknown. This page can't tell whether it was recorded, so it shows no decision code, and the capture below is the current state, which doesn't settle that outcome." Then one next step per reason: the store reports the outcome unknown (type `status`, then `retry` only if the control tab says an earlier request's outcome is unknown); history names a request the store no longer holds (its original answer can't be asked for again; type `status`); the record is missing or unreadable (the R3 copy). The listener withholds every code beside it, and the page withholds any code a body still carries. Any malformed outcome field counts as unknown (`lib/strict-decision-codes.mjs`, sts-p09u; offline-tested only). |

**Needs from Sol.** R1 to R5 as journal behaviour, consistent with #83. A rejection code or evidence reason that distinguishes "record unreadable" and "journal full" from transient `unavailable`, because their copy differs: neither is fixed by retrying.

**Implemented primitives, unproven integration.** Durable authority and immutable-capture storage adapters now exist, with bounded local Linux persistence tests. They do not prove power-loss behavior for a production profile or complete protected-service recovery. Anti-rollback and workspace capture/commit coordination remain open gates.

**#79 tests.**

- **Crash recovery:** commit, kill the authority before the reply, restart, retry the same ID; the original Result comes back.
- **Changed intent:** the same ID with a changed intent gets `request-reused`.
- **Corrupt or delete the record:** every request refuses, a new session also refuses, and deleting `.skeleton/` doesn't change that.
- **Full journal:** fill to 1024 entries; new requests refuse and old retries resolve.
- **Listener stopped mid-request:** the old tab shows the R7 copy without claiming a restart. The new tab shows current state and makes no claim about the old request.
- **Lost historical outcome:** an approve commits and its response is lost, then another reshape changes the round, then the tab reloads. The UI shows current state and doesn't claim to resolve the lost approve's outcome. Prototype page (offline only): when the provider reports the outcome as unknown, the page shows that state with no code (see the recovery copy table above). The real store doesn't report it yet.
- **Reload after `unavailable`:** no Retry is offered.

## (e) Status and skills integration (#78)

**Status inside the boundary is advice, not a gate.**

- `skel status` and the skills run inside the boundary. The agent can run a copy of skel that prints `active`, or point a verifier at a file it wrote. So agent-side status can't be made unforgeable *to the agent*.
- The human-trusted status is shown on the **control channel and the decision page**, never in the agent's terminal or transcript.
- Inside, status routes: it refuses early, gives recovery copy, and keeps the skills from pretending to approve.

**In-boundary privileged CLI transitions always refuse in strict, even when active.** `skel approve`, `skel reshape` and `skel finalize` inside the boundary are never a strict writer, so in a strict project they refuse whatever status says. The only strict transition path is the decision page.

- **Required code change for integration:** `refusePrivileged` in lib/strict-status.mjs returns `null` (allow) when status is active. Production wiring must not use it as the gate for in-boundary CLI transitions. Those need an unconditional strict refusal, and `refusePrivileged` stays a copy helper for status display.
- The status copy points at the decision page, and `skel approve`, `skel reshape` and `skel finalize` refuse through `refuseInBoundaryTransition` (matrix C15).

**Who produces evidence.**

Agreed on #76 ([boundary](https://github.com/mitchjablonski/skeleton-skills/issues/76#issuecomment-7756822202), [format](https://github.com/mitchjablonski/skeleton-skills/issues/76#issuecomment-7757209025), [wire details](https://github.com/mitchjablonski/skeleton-skills/issues/76#issuecomment-7757258022)). This replaces the earlier proposal of a signed file on a read-only mount inside the boundary: a signature and an expiry can't detect a rollback to an older, still valid file.

- **The outside host signs, and only the outside host verifies,** for the control channel. There is no verifier endpoint inside the boundary, and status there stays advice. A file-only verifier inside may come later, but can't claim replay protection.
- **Wire format v1.** `{ payload, signature }`, both canonical padded base64. Ed25519 over `skel/strict-runtime-evidence/v1`, one NUL and the exact payload bytes, with no algorithm field. The payload is canonical JSON with an exact key set per kind. Every kind carries the project, session, launch generation, sequence, challenge and times.
- **`lib/strict-evidence-verifier.mjs`** is the pure verifier. It checks the signature before parsing, and throws for any invalidity or mismatch of any kind, so `classifyEvidence`, which doesn't know about generations, never sees such a record. Status then shows `unverified:evidence-unreadable`. It is wired into nothing.
- **The host owns the state.** It mints a new launch generation at every launch and restart, consumes its one outstanding challenge before each verification even if that fails, and advances the sequence floor only after one succeeds. The floor lives in the supervisor's memory for v1, and losing it invalidates the generation. `ended` is terminal: the host issues no more challenges for that generation.
- `classifyEvidence` keeps the freshness caps, binding and profile checks. For a result its live host still vouches for, age is [elapsed time on the host's steady clock](strict-evidence-fixture.md#freshness), not the wall clock.
- Project and session IDs come from the launcher's context, as opaque authority IDs. They are not the project root, which is what `skel status` passes today.

**How `requested` is set.** Never from a project file, settings or environment.

- **Under the launcher:** from the launcher's read-only context.
- **Outside the launcher:** from a host enrollment registry outside the workspace, written only by the launcher at enrollment. A match gives `requested: true` and `unverified:launcher-absent`, so privileged actions refuse and nothing falls back silently. The registry can only make status stricter, never `active`.
- **Residual:** outside the launcher, the agent has full user access and can delete the registry entry. Private authority is unaffected (strict-boundary.md: removing public state can't clear private authority), and the next strict launch reports the divergence.

**Recovery copy.** The existing reasons in lib/strict-status.mjs stay. `state-diverged` and `authority-refusing` are now accepted reasons there, with the copy below. lib/strict-status.mjs only renders them when a verifier reports them. It never derives them from `.skeleton/`, because public files can't vouch for their own divergence. The outside host emits them (agreed on #76): at launch it compares the enrolled identity with the public state, and missing or mismatched state gives `state-diverged`; a positive refusal by the authority gives `authority-refusing`. No host code does this yet. The other rows are still proposals:

| Condition | Who detects | Proposed state / reason | Next step |
|---|---|---|---|
| Public `.skeleton/` disagrees with the authority | Authority, at launch or Recapture | `unverified:state-diverged` | "This project's public review state doesn't match the strict record." Next: "Return to the terminal tab showing the SKELETON STRICT CONTROL banner. Don't edit, restore or delete `.skeleton/` to make it match." |
| Record missing, corrupt or full | Authority | `unverified:authority-refusing` | One string for R3 and R4 until the record can tell them apart: "The strict record for this project can't be read or is full, so new decisions are refused across sessions." Next: "It needs recovery outside this session. Don't edit or delete `.skeleton/` to work around it." |
| Listener not running while evidence is fresh | Launcher | Not a status state; shown on the control channel | "Reopen the decision page from the terminal tab showing the SKELETON STRICT CONTROL banner." |
| Skill asked to approve in strict | Skill | n/a | Tell the human to decide on the decision page, then stop. Never run `skel approve`, never ask for a token (SKILL.md already says this) |

**Needs from Sol.**

- A production signer and host. The signer, generation source, challenge and sequence floor now exist, but only as an [offline fixture](strict-evidence-fixture.md) (#557). Real key custody, authenticated transport, wiring and the refresh policy are open.
- One signer per generation: never create a second one for the same generation. The host would accept it once its sequence passes the floor, so if the first signer's `ended` were lost, the second could still report `active`.
- Whoever adds transport must refuse an envelope over 8192 bytes, or one with duplicate keys, before parsing it. The host and verifier see only the parsed object.
- Liveness and revocation rules, and a steady clock that counts suspend, or retiring the generation on resume. The caps in strict-status.mjs stay provisional until then.
- Opaque IDs in the launcher context.
- The enrollment registry: its location, and that the launcher alone writes it.

**Unproven.** Liveness: a signed record proves origin, not that the authority is alive now.

**#79 tests.**

- **Outside the launcher:** with a registry match, status shows `requested: true` and `unverified:launcher-absent`, and privileged actions refuse.
- **Forged evidence:** an agent-written evidence file, an env var pointing the verifier at it, a replayed record from an earlier session, and a record signed with another key never reach `active`.
- **CLI under active:** with status `active`, `skel approve`, `reshape` and `finalize` inside the boundary still refuse.
- **Deleted public state:** delete `.skeleton/` and relaunch; the result is `state-diverged`, not "no skeleton".
- **Skills:** in a real session, the skills never run a privileged command in strict.
- **Default mode:** status and approve behave as before.

## Questions for Sol

1. (a) Will the launcher provide a separate control terminal or window that outlives the page and listener, with reopen and an echo of every committed transition?
2. (a) Is the listener the only TCP endpoint in the stored capture path, with everything internal on launcher-private Unix sockets? What separate qualification would an opt-in live preview require?
3. (a) Will egress refuse the full address list, checked on the connected address? Will the launcher refuse to start when interop, any `/mnt/*` mount (a `/mnt/c` workspace included, per F3), a session bus or a browser opener is visible? Will it open the page in a fresh, launcher-private profile created on every launch? Can #75 keep `.git/config`, `.git/hooks` and `.git/info` read-only inside the boundary, or is host git a recorded residual?
4. (b) Does the listener alone check the tab binding? Is the nonce exchange a POST from page script?
5. (c) Do you accept capture rules C1: path validation before open, no subprocess or git, no symlinks, regular files only, caps, least privilege, a host-side pure-JS marker parse, and host enumeration with agent paths as candidates only, under a fixed ignore policy no project file can change, with no silent drops? Will drift and finalize check every approved file? Do you accept a full SHA-256 over the served exteriors and fence set, with the capture as the approved record?
6. (c) V2 Recapture now journals unchanged and changed outcomes under the shared cap. How will the protected coordinator order capture publication and authority references? How will approved captures gain integrity and anti-rollback protection? When does first capture happen, and how are empty/partial drafts represented? Is the coverage set part of what the human approves?
7. (d) Do you accept R1 to R5, consistent with #83? Which codes or reasons will distinguish an unreadable record and a full journal from `unavailable` (today both are `unavailable`)? Is there an anti-rollback plan for restored backups?
8. (e) How is evidence refreshed, and what are its lifetime and revocation rules? Who writes the enrollment registry? (Settled on #76: the signature format, and that the outside host emits `state-diverged` and `authority-refusing`.)
