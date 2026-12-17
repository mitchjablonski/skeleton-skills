# Offline runtime evidence fixture

This fixture exercises the [#76 evidence agreement](https://github.com/mitchjablonski/skeleton-skills/issues/76#issuecomment-7757258022).
Strict stays `unverified`. The CLI and its default verifier are unchanged.
No command creates keys, opens an endpoint or reads evidence from a workspace.

## Outside host lifecycle

1. Create one `createEvidenceHost` per supervisor lifetime, with the project and
   session. Give its generation to the signer, then pin the signer's public
   Ed25519 key once with `pinPublicKey()`. The host issues nothing before that.
   Inject the trusted synchronous verifier. Each host draws a fresh 32-byte generation and starts at floor 0.
2. Bind exactly one signer to that generation, project and session and the
   matching private key. Never replace a signer in the same generation.
   The fixture uses disposable keys. Only the trusted producer
   may select a kind and observation from actual enforcement state.
3. Call `issue()` before the observation. It generates a random 32-byte
   challenge and records its own steady-clock reading, which it never shares.
   Issuing again discards the prior challenge. The host keeps the generation,
   clock and floor outside the agent.
4. The producer signs one observation. Its sequence starts at 1 and advances
   with each successful signature. A lost response can leave a gap.
5. Call `accept(envelope)` once. The host consumes the outstanding challenge
   before verification, even when verification fails. A delayed reply can
   consume a newer challenge but cannot advance the floor. Issue a fresh
   challenge after any failure. Never retry an old response.
6. A signed `ended` closes the signer. An accepted `ended` closes the host.
   Call `close()` when retiring a host, including on a restart or lost end
   response. Discard both handles. Losing the floor requires a new generation.

## Verifier boundary

The verifier receives the envelope and the host's frozen pins. It must throw
on any signature, schema, identity, generation, challenge, sequence or timing
failure for **every** kind. For times that means their form, their order and the
lifetime cap in `strict-status.mjs`; the host judges their age (below). Only a successful synchronous return of the authenticated
payload can advance the floor. Classification alone cannot verify a generation.

The signature covers the UTF-8 bytes of `skel/strict-runtime-evidence/v1`,
one NUL byte and the exact canonical UTF-8 JSON payload. Both payload and
signature use standard padded base64. The sequence counts evidence responses
and is separate from the authority revision in an active observation.

Run `node --test test/strict-evidence-signer.test.mjs` for independent byte
and lifecycle checks. Isolated host tests use a signature-only test double.
The host takes a parsed envelope. Transport must enforce the 8192-byte limit
before parsing and reject duplicate keys; the frame codec below does both.
Production key custody, trusted observation, authenticated transport and
qualification remain open. No test result here grants launch or restart.

## Freshness

Elapsed time on the host's steady clock decides freshness. The wall clock can
step, by seconds on one WSL machine, so it decides nothing for a live exchange.

- **Reply.** Refused at or past the exchange deadline (30 seconds, or less if the
  host sets `exchangeMs`), from issuing the challenge to the end of verification.
  This bounds the age of the facts only if the trusted source samples them after
  the challenge arrives.
- **Held result.** Stale at the earliest of the host's age cap (`maxAgeMs`), the
  classifier's cap and the signed lifetime, all measured from issuing the
  challenge. The host vouches only for its latest accepted result. A refused
  reply, `ended` or a close ends that at once.
- **Bad clock.** A missing, non-finite or backward reading closes the host.
- **Status.** `classifyEvidence` and `refusePrivileged` read the same host clock
  for a live result, and the status shows the time left instead of `expiresAt`.
  A copy or a standalone record keeps the stricter wall-clock rules.

**Required before production: suspend.** This clock can stop while the machine
sleeps, so old evidence could look fresh after a resume. The host must use a
clock that counts suspend, or retire the generation on resume. Neither exists.

## Channel frames

`lib/strict-evidence-frame.mjs` is a pure codec for the private channel agreed
on [#76](https://github.com/mitchjablonski/skeleton-skills/issues/76#issuecomment-7792081205).
No transport uses it yet. A frame is a 4-byte big-endian length, then 1 to 8192
bytes of canonical JSON. The length is refused before the body is allocated.

| Frame | Direction | Exact fields |
|---|---|---|
| key | signer to host, first and once | `format`, `kind`, `launchGeneration`, `publicKey` (raw 32 bytes, base64) |
| request | host to signer | `format`, `kind`, `projectId`, `sessionId`, `launchGeneration`, `challenge` |
| reply | signer to host, after the key | `payload`, `signature` (the verifier's envelope, unchanged) |

`format` is `skel/strict-evidence-channel/v1`. Each side expects one kind at a
time, so a second key, a reply before the key or a frame sent the wrong way is
refused. So are bytes after a complete frame in the same chunk, because each
side waits for the other. Any refusal closes the decoder for good, and a stream
that ends inside a frame is a refusal.

The codec checks shape only. Its caller must match the generation, allow one
outstanding request, retire the channel on late bytes or a deadline, and verify
every reply. Run `node --test test/strict-evidence-frame.test.mjs`.

## Two-process lifecycle fixture

`test/fixtures/strict-evidence-lifecycle.mjs` runs the host in one process and a
signer in a child. It lives under `test/` and is not an isolation boundary: both
processes have the same user, so a same-user process could still inspect them.

- **Keys.** The child makes its own key pair. Only the public key is sent, in the
  key frame. The child's arguments hold the project, session and generation, and
  its environment is empty.
- **Channel.** On Linux, Node's extra `"pipe"` descriptor is an unnamed Unix
  socketpair, with no listener. Each process holds one end, close-on-exec. The
  fixture's host is also its launcher, so it keeps its end; a child started later
  has neither. The production launcher must still close both before the agent.
- **Exchange.** One request at a time, under one monotonic deadline that partial
  data does not extend. The key frame has its own deadline.
- **Retirement.** A timeout, partial frame, lost reply, peer exit, refusal or
  unexpected bytes close the host and the channel, and kill the child, for good.
  After an accepted `ended` the child exits by itself. A replacement is a new
  host, generation, child and key.
- **Facts.** The fact source is fake and cannot report `active`.
