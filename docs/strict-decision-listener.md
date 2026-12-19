# Prototype protected decision listener (#77)

Status: **prototype.** The opt-in [namespace admission fixture](strict-namespace-admission.md)
starts the listener from an owned process and checks a read-only view from
its selected stored capture. Only the #75 launcher's
[unattached listener worker](strict-protected-bootstrap.md#listener-phase)
imports `lib/strict-decision-listener.mjs`, and nothing in `skel` starts it.
It has **no decision route**: no approve, reshape, finalize, Recapture or
submit. It authenticates no human. Strict stays disabled.

It implements the request checks from
[docs/strict-decision-page.md](strict-decision-page.md) section (b), so they
can be tested over raw HTTP and in a real browser. It also serves the
read-only capture view from [docs/strict-capture-view.md](strict-capture-view.md).

## Pieces

| File | Runs in | Job |
| --- | --- | --- |
| `lib/strict-decision-listener.mjs` | host (Node) | Loopback HTTP server: request checks, nonce/tab binding, fixed assets, view reads |
| `lib/strict-decision-app.mjs` | browser | Consume the fragment nonce, bind the tab, fetch and render the view, Re-read. A network failure, or a response without a valid MAC, clears the page, holds Re-read and sends the human to the control window (R7); `test/strict-decision-app.test.mjs` runs it against a fake DOM |
| `lib/strict-decision.css` | browser | Fixed, project-independent styles |

```js
createDecisionListener({ provider, now?, observe? })
  -> { start() -> Promise<{ origin }>, mintNavigation() -> url, close(), origin }
```

- `provider.read()` returns `{ binding, capture }`: the registered V2 binding
  and the persisted capture it names. In production this must come from the
  protected V2 authority store and the immutable capture store (#76). The
  prototype takes whatever it is given, so a mock provider proves plumbing
  only.
- `mintNavigation()` stands in for the launcher control channel's
  open/reopen. It returns `http://127.0.0.1:<port>/#n=<nonce>`. Each mint
  invalidates every earlier nonce and the live tab.
- `mintWindowNavigation(expectedBinding)` is a host-only handoff. It returns
  the one-time URL and `takeView()`. Only a completed `/api/view` response
  to the bound tab for the exact selected capture binding makes `takeView()`
  succeed once. A failed or mismatched view before the observation is taken,
  a replacement navigation or listener shutdown invalidates it. The
  launcher still needs to prove browser and profile ownership independently.
- `observe` receives `{ method, url, status, code }` per request, for probes.
  It never receives headers or bodies.

## Request rules

Every request:

- **Server checks:**
  - HTTP/1.1 only.
  - There must be exactly one `Host` header, and it must be exactly
    `127.0.0.1:<port>`. Any other host gets 421, including `localhost`,
    `0.0.0.0`, `[::1]`, other loopback addresses and rebinding names.
  - The request header limit is 1 MiB (`MAX_HEADER_BYTES`). Cookies ignore
    the port, so any `127.0.0.1` origin can plant cookies that reach this
    listener. Browsers allow about 180 cookies of 4 KiB per host, so Node's
    16 KiB default would let a cookie bomb from the review origin take the
    page down.
- **Fetch Metadata is required:**
  - A request without `Sec-Fetch-Site` gets 403. There is no fallback to
    `Origin`.
  - The document (`GET /`) needs `Sec-Fetch-Site: none`, `Sec-Fetch-Mode:
    navigate` and `Sec-Fetch-Dest: document`. So framing, same-site
    navigation, links from the review origin and reloads are refused. A
    refused document gets a static, script-free 403 page that says to reopen
    from the control window, with the same headers.
  - Every other request needs `same-origin`. A fixed asset also needs the
    right `Sec-Fetch-Dest` (`script` or `style`).
- **POST rules:** the only POST route is `POST /api/bind`. It needs exactly
  `Origin: http://127.0.0.1:<port>` and an `application/json` body of at most
  1 KiB, `{ "nonce": … }` with no other keys.
- **Methods and CORS:**
  - No CORS headers are ever sent.
  - `OPTIONS` (preflight) and every method other than GET/POST are refused.
  - Unknown paths get 404, including traversal and project-looking paths.
- **Cookies** are ignored and grant nothing, up to the header limit.
- **Failure handling:** token comparisons check the 43-character base64url
  shape before the constant-time compare, so a non-ASCII value can't throw.
  An unexpected error in a handler becomes a 500, never a process exit.
- **Response headers:**
  - the CSP from the design doc, with `require-trusted-types-for 'script'`
    and `frame-ancestors 'none'`;
  - `X-Frame-Options: DENY`;
  - `Cache-Control: no-store`;
  - `Referrer-Policy: no-referrer`;
  - `Cross-Origin-Resource-Policy: same-origin` and
    `Cross-Origin-Opener-Policy: same-origin`;
  - `nosniff`.

**Binding.** `POST /api/bind` consumes the one-time nonce. A nonce is valid
for 2 minutes, only the latest minted one is valid, and comparison is
constant-time. A successful bind returns `{ tab, key }`: a fresh tab binding
and a per-tab view key. The page keeps both only in module memory. It sends
the tab as `x-skel-tab` and never sends the key. It imports the key as a
non-extractable WebCrypto HMAC key. Only the latest bound tab is live: a new
bind or mint revokes the old one. The tab is a bearer read token for this
listener instance only. It is worthless once the instance stops or is
closed, and it is never a decision credential.

**Response authentication (#77/C14).** Every `/api/view` and `/api/state`
response for a well-formed tab carries `x-skel-mac`: HMAC-SHA256 under that
tab's view key over `"<status>\n<path>\n<tab>\n<request>\n"` followed by the
exact body bytes. `<path>` is the route answered (`/api/view` or
`/api/state`), so a state answer can't pass as a view answer. `<request>` is a fresh 32-byte random nonce that the page generates
for each load and sends as `x-skel-req`. The listener checks only its shape
(43 base64url characters) and echoes nothing; a missing or malformed nonce
gets an unauthenticated `400 request-nonce`.
This covers 200 views, `503` provider failures and the `403` for a replaced
tab. A malformed tab gets an unauthenticated `403`. The page verifies the MAC
before it reads the status or the body. A missing, malformed or wrong MAC is
handled like a network failure (R7): nothing is shown, Re-read is held, and
nothing is retried. This matters when a request outlives the listener. A
browser can resend it (Firefox does, see B22 on #430), and whoever has taken
the freed port then answers. That process sees the tab header but never the
key, so it can't produce a view, a `503` that re-enables Re-read, or codes
that the page accepts. View keys are derived from a per-instance secret, and
`close()` replaces it.

Scope and limits:

- **Only a page loaded from the real listener is protected.** The bind
  response is trust on first use, because it carries the key. A process that
  already holds the port when the browser navigates serves its own page and
  script, so the MAC can't help. That case is out of scope here, and it
  depends on the launcher opening the page right after the listener binds.
- **Per-request freshness.** The MAC covers the load's own request nonce, so
  a response verifies only for the load that asked for it. An authenticated
  response recorded from an earlier load, for example an old view replayed
  after a recapture, gets the R7 copy. The nonce is chosen by the page, so
  freshness depends on the page's random source (`crypto.getRandomValues`).
  The page takes the nonce from what it sent, never from the response, and a
  unit test checks that the sent nonce is the bytes `crypto.getRandomValues`
  returned and that `Math.random` is never called.

**`close()`** stops the server and forgets the window navigation, the live
tab, every pending nonce and the key secret. A `start()` after `close()`
accepts no tab or nonce minted before it, and the old view key verifies none
of its responses.

**Should Firefox ever be supported**, the launcher-owned profile must also set
`network.http.request.max-attempts=1` so that Necko doesn't resend a request
whose connection dropped. Response authentication already keeps such a
resend from changing the page. The preference removes the resend itself, but
it doesn't cover resends on a reused keep-alive connection.

**Reads.** `GET /api/view` returns `{ view, codes }`: the host-built view model and any decision codes (below). `GET /api/state`
returns `{ binding }`. Both need the live tab binding, and both are MACed as above. A provider failure
returns `503 { error: "unavailable" }`, or the `VIEW_*` code for a capture or
pair refusal. Exception text is never echoed.

**The page.** The app reads `#n=<nonce>` and replaces history with `/`
before any request, then binds. History and the browser's history store no
longer hold the nonce. The page's own navigation timing entry
(`performance.getEntriesByType("navigation")`) still names the original URL.
Only same-origin script can read it, and by then the nonce is spent. A reused, expired or missing link shows
"Reopen the decision page from the terminal tab showing the SKELETON STRICT CONTROL banner." and nothing
else. A revoked tab says it is no longer the live decision page. A malformed
model leaves the view empty. Re-read is a GET that leaves stored state unchanged.
While it is pending, the page clears the previous capture and its decision
panel and shows a loading status.

## Evidence

- **`test/strict-decision-listener.test.mjs`** is in `npm test` and makes raw
  HTTP requests against an ephemeral loopback port. Its 12 tests cover:
  - Host variants, a duplicate `Host`, HTTP/1.0 and absolute-form targets;
  - Fetch Metadata combinations, the static refusal page, asset destinations
    and traversal;
  - Origin and content-type refusals;
  - nonce reuse, supersession and expiry, and tab revocation;
  - an oversized body cut off without consuming the nonce;
  - non-ASCII tab and nonce values refused without crashing the process;
  - a cookie bomb of about 700 KiB still served;
  - provider failures without leaks;
  - absent decision routes, preflight, other methods, CORS headers and
    cookies;
  - a check that nothing in `lib/` or `bin/` loads the listener or the app.

  A mutation check confirmed that the cookie-bomb and non-ASCII tests fail
  against the pre-fix code.
- **`node test/live/strict-decision-listener-browser.mjs`** is an opt-in
  probe that needs a local Chrome. It passed on headless Chrome 143 (Linux
  WSL, Node 20.20):
  1. The minted URL binds and renders the capture. The hostile fence title
     stays text, with no `<img>`.
  2. The same URL again is refused, and nothing is shown.
  3. A hostile page on another loopback port tries a CORS bind, a no-cors
     bind, `sendBeacon`, CORS and no-cors view reads, an iframe and finally a
     top-level navigation onto the listener, using a fresh valid nonce. Every
     request that reached the listener was refused. The listener log shows
     both the iframe and the navigation documents refused (`document-site`),
     and the nonce was still unconsumed afterwards.
  4. Another `127.0.0.1` origin plants about 160 KB of cookies. The real page
     in the same browser profile still binds and renders.

## Decision codes (H3 proposal, prototype)

This section prototypes the page side of
[strict-human-channel.md](strict-human-channel.md). That design is **not
adopted**, and the control window that would accept codes doesn't exist. No
code is derived, verified or sent here.

- **Response shape.** `GET /api/view` returns `{ view, codes, codesDropped }`.
  `provider.read()` may return `codes`: `{ approve | reshape: { code,
  revision, reviewVersion, captureVersion } }`. Because they come from the
  same read as the capture, codes always travel with the capture they bind.
- **Checks.** `lib/strict-decision-codes.mjs` is browser-safe, has no imports
  and is used by both the listener and the page.
  - The codes must be canonical Crockford `XXXX-XXXX`.
  - Only phase-allowed actions are accepted: approve in scaffold, reshape in
    fill, none in done. Finalize is out of v1.
  - Approve binds the selected (rendered) pair and is never accepted while the
    binding says notes are pending.
  - Reshape binds the approved pair, and is accepted only when the rendered
    (selected) pair *is* the approved pair. Its binding line says "approved
    shape … · approved capture …".
    A fill capture that includes filled bodies has a different capture
    version, so in a normal fill state no reshape code appears. One appears
    only when the fill page renders the approved capture itself (the approved
    exteriors). This fail-closed outcome is intended, not a bug.
  - Every code names the same revision.
- **Dropped codes.** If the codes don't pass, the listener drops them and
  still serves the capture (`codes: {}`, `codesDropped: true`). The page then
  says that codes were withheld. The page also re-checks the codes against
  the capture it rendered, and shows none if they don't match.
- **The panel** sits in fixed chrome: sticky, double-bordered and outside
  `#view`.
  - The approve code appears only after "I have no unsent notes on this
    version". The reshape code appears only after "Show the reshape code" plus
    an acknowledgement.
  - Each code shows its version prefixes and revision, and the panel names
    the control window's banner (`SKELETON STRICT CONTROL`).
  - Every load empties the panel first, so a declaration never carries over
    and a failed load leaves no code.
  - A load counter drops stale responses.
  - A fixed line in the shell, which is always present and never
    agent-influenced, says real codes appear only in that panel.
- **Browser rows** in `test/live/strict-browser-matrix.mjs`:
  - **B13:** the code is hidden until the notes choice and sits outside the
    capture; a skeleton lure stays inside the capture.
  - **B14:** a Re-read with a different capture resets the declaration.
  - **B15:** the reshape steps.
  - **B16:** a failed Re-read clears the panel.
  - **B17:** dropped codes and the done phase show no panel.
  - **B18:** the page's own re-check against a fake server that sends
    mismatched codes as valid.
- **Mutations killed:**

  | Mutation | Fails |
  | --- | --- |
  | Approve code shown without the declaration | B13, B14 |
  | Reshape acknowledgement ignored | B15 |
  | The page's re-check removed | B18 |
  | Panel clearing removed | B16 |

## Not shown (still open)

- **Agent reachability.** The prototype binds `127.0.0.1` in whatever network
  namespace runs it. That the agent can't reach it depends on the #75
  launcher.
- **The control channel and browser opening:** a fresh profile, remote
  debugging off and reopen (#75).
- **The source of truth:** the binding and capture must come from the
  protected stores (#76). The provider is trusted here.
- **Browser coverage:**
  - reload as a user experiences it (the raw response is covered);
  - double-click and focus-steal arming;
  - Fetch Metadata on other browser versions.

  These are the #79 browser rows.
- **Decisions.** There is no decision route, so a click can't be called human.
  Adding one needs the protected human channel reviewed first (#99).
