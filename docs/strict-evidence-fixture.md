# Offline runtime evidence fixture

This fixture exercises the [#76 evidence agreement](https://github.com/mitchjablonski/skeleton-skills/issues/76#issuecomment-7757258022).
Strict stays `unverified`. The CLI and its default verifier are unchanged.
No command creates keys, opens an endpoint or reads evidence from a workspace.

## Outside host lifecycle

1. Create one `createEvidenceHost` per supervisor lifetime. Pin the public
   Ed25519 key, project and session on the host. Inject the trusted synchronous
   verifier. Each host draws a fresh 32-byte generation and starts at floor 0.
2. Bind exactly one signer to that generation, project and session and the
   matching private key. Never replace a signer in the same generation.
   The fixture uses disposable keys. Only the trusted producer
   may select a kind and observation from actual enforcement state.
3. Call `issue()` before the observation. It generates a random 32-byte
   challenge and records the issue time. Issuing again discards the prior
   challenge. The host keeps the generation, clock and floor outside the agent.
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
failure for **every** kind. It must reject observations before issuance or
after the supplied clock time and enforce the expiry and lifetime limits in
`strict-status.mjs`. Only a successful synchronous return of the authenticated
payload can advance the floor. Classification alone cannot verify a generation.

The signature covers the UTF-8 bytes of `skel/strict-runtime-evidence/v1`,
one NUL byte and the exact canonical UTF-8 JSON payload. Both payload and
signature use standard padded base64. The sequence counts evidence responses
and is separate from the authority revision in an active observation.

Run `node --test test/strict-evidence-signer.test.mjs` for independent byte
and lifecycle checks. Isolated host tests use a signature-only test double.
The host currently takes a parsed envelope. Future transport must enforce
the 8192-byte envelope limit before parsing and reject duplicate keys.
Production key custody, trusted observation, authenticated transport and
qualification remain open. No test result here grants launch or restart.
