# Isolated real TLS lab

The [combined relay fixture](strict-relay-tls.md) adds an actual pinned CLI in a
separate sibling namespace. The eight TLS cases remain independent regression
controls; this lab also has a files-resolver transition case (sts-4icm).

This disabled opt-in fixture exercises actual Node TLS and HTTP against a local
HTTPS server inside a fresh disposable user/network namespace. It uses only a
fixed dummy upstream key and performs no external DNS, internet or model call.
Every result retains `strictState: "unverified"`. No production command imports
the lab transport; there is no production adapter or strict-mode activation.

```sh
/usr/bin/python3 test/live/strict-tls-lab.py \
  --node /home/mitch/.nvm/versions/node/v20.20.0/bin/node \
  --node-sha256 d01614ef369e36eee9ab8d86fbfa93ddf44931010add45e5262a63e3ddda784e
```

Requires system `/usr` Python on Linux/WSL, Bubblewrap, `/usr/sbin/ip`, OpenSSL,
enabled user/network namespaces and namespace-local NET_ADMIN/NET_BIND_SERVICE.
The supplied absolute regular executable is SHA256-checked before launch; leaf
symlinks and mismatches refuse. That check followed by path bind is not protection
against concurrent executable replacement. Missing capabilities or namespace
support refuse; there is no host-network or localhost fallback.

The Python host creates a private temporary CA, unrelated CA, and correctly named,
wrong-name and expired server certificates using fixed OpenSSL commands. No
certificate or key is installed in OS trust stores, browser profiles or settings.
Only fixture server keys and public CA certificates enter the read-only fixture
bind; CA signing keys remain outside. All temporary files are removed afterward.

Before changing an address or launching Node, the inner supervisor checks its
network namespace differs from the host's, its only interface is `lo`, and every
existing IPv4/IPv6 route is on `lo`. It brings up that interface and assigns
`8.8.8.8/32` locally, then rechecks there is no outside interface route or default
route. This public-looking address exists only in the new namespace. Namespace
UID/GID 0 map to the caller; the two added networking capabilities apply inside
the disposable namespace. No host network configuration is modified.

`lib/strict-model-tls-lab.mjs` is a lab-only trusted transport for the disabled
mock broker. The original eight cases supply fixed host-owned resolver answers.
The additional case uses actual OS files lookup as described below; it is
**not wire-DNS rebinding evidence or a production resolver**. Connection settings are
guarded at construction and again before connecting: a required host namespace
identifier must differ from current procfs, `/proc/net/dev` must show only lo,
and procfs IPv4/IPv6 route tables must have no outside/usable default route.
Linux's non-UP reject-only `::/0` sentinel on lo is allowed. These
trusted-harness checks prevent accidental use on an ordinary network; they do
not authenticate hostile same-user code. Connection settings are
restricted to the fixture literal `8.8.8.8`, port 443, fixed SNI/certificate name
`api.anthropic.com`, HTTP/1.1 ALPN, and `rejectUnauthorized: true`. The private CA
is passed explicitly to this connection. The transport uses Node's default
`tls.checkServerIdentity`; it never installs a permissive verifier or disables
verification through an environment/global setting. Application HTTP starts only
after `secureConnect`; the broker compares the actual remote address and TLS
observations before attaching its dummy key or sending request bytes. The
already-verified TLS socket is used for exactly one HTTP request, with no pool,
retry or redirect follow. Close and abort destroy that socket and its agent.

The matrix requires these exact outcomes, each with one connection attempt:

| Case | Required code | Server application requests |
|---|---|---:|
| Correct chain/name and JSON | success, exact response bytes | 1 |
| Wrong certificate name | BROKER_TLS | 0 |
| Untrusted certificate chain | BROKER_TLS | 0 |
| Expired certificate | BROKER_TLS | 0 |
| Actual peer differs from broker-selected address | BROKER_PEER | 0 |
| Redirect toward loopback | MODEL_REDIRECT_REFUSED | 1, no second request |
| Stalled TLS handshake | BROKER_TIMEOUT | 0 |
| Stalled response | BROKER_TIMEOUT | 1 |

The peer mismatch case is a host-selected fault: its resolver reports another
public address while a wrapper deliberately connects to the actual fixture
address. The returned peer is read from the real TLS socket, not fabricated.
The broker must refuse the mismatch before HTTP. TLS rejection cases cannot
satisfy the test through an unrelated parser failure because the valid request
and working server configuration are shared controls and exact codes/counts are
asserted. Successful HTTP cases assert the server saw the fixed SNI and dummy key;
failure-before-send cases assert zero application requests. Both timeout cases
also require an observed transport abort.

The files-resolver case uses one broker and one fixture-controlled hostname,
`api.anthropic.com`, across three sequential requests. A private namespace tmpfs
at `/etc` contains read-only `nsswitch.conf` with exactly `hosts: files` and an
empty read-only `resolv.conf`. No host resolver files are bound or modified.
After checking both namespace identities and the isolated routes, the supervisor
creates a fresh owner-private resolver directory under namespace-local `/tmp`.
It exclusively creates `/etc/hosts` as a symlink to an initially absent entry in
that directory; an existing `/etc/hosts` is never replaced. Node requires private
writable `/etc` and `/tmp` tmpfs mounts, only the two read-only resolver-config
child mounts, the expected symlink and an empty owner-private resolver directory.
It holds that directory open with no-follow. Each snapshot is written through a
new exclusive staging descriptor and atomically renamed inside the pinned
directory. Node never writes `/etc/hosts` or follows an existing target for
writing. Failed exclusive creation never removes an entry it did not create.
The layout and symlink are rechecked before selection and lookup, and cleanup
closes the directory descriptor. Each broker request calls actual
`node:dns/promises.lookup` (`getaddrinfo`, IPv4, all answers); neither that API nor
the transport's guarded connect method is replaced. There is no DNS server,
external query, query utility or hostname-to-address answer stub in this case.

The required lookup sequence is `8.8.8.8`, `127.0.0.1`, `8.8.8.8`. Both provider
requests must complete verified TLS and return the exact JSON body. The middle
request must return `MODEL_DNS_NONPUBLIC_OR_UNSUPPORTED` before any connect call.
All six counters must remain unchanged across that refusal: connect calls,
transport connections, accepted server sockets, secure server sockets, transport
requests and server requests. The final report requires exactly three OS lookups
and exactly two of each connection/request count, plus the fixed provider peer,
SNI and dummy credential on the successful controls. This detects reuse of the
previous answer and an attempted connection hidden by the transport's own guard.
The recovery request also prevents a permanently broken positive path from
satisfying the refusal case.

This is per-request re-resolution and address-policy evidence for a files-backed
OS resolver in an isolated namespace. It does not exercise DNS packets, TTLs,
DNS caches, upstream resolvers, multiple-answer races, or a production DNS adapter.
The broker being the only egress path (X14) remains unproven. This opt-in fixture
retains `strictState: unverified`, including the observed run below.

Broker handshake and total request deadlines are lowered to 200/250 ms. The
files-resolver case uses 500/1000 ms connect/request deadlines. The
supervisor bounds Node runtime to 30 seconds, CPU to 30 seconds and output files
to 16 KiB. The outside wrapper bounds namespace runtime to 45 seconds and kills
its process group on timeout. Node destroys accepted server sockets during each
case's cleanup, including incomplete TLS handshakes. No arbitrary subprocess,
worker, browser or hostile runtime is exercised by this lab.

An actual WSL run on 2026-11-12 with the pinned Node 20.20.0 passed all eight
rows. Earlier missing namespace-local capabilities refused before serving TLS;
the fixture did not relax its isolation. These observations are not production
qualification and do not witness the new files-resolver case. Wire-DNS
resolution/pinning, launcher crossings, credential storage,
streaming/backpressure, durable monetary reservations, human authentication,
completion, publication and rollback protection remain separate gates.

On 2026-12-12, an operator-run WSL trial of commit `1d5bddc` with pinned Node
22.23.2 (SHA-256
`3517c2df0b2f8cd7f422b4b8450ef81c6889f08eb03e281d6de9079b15e6a327`)
passed all eight original rows and the files-resolver case. The latter recorded
exactly three provider/loopback/provider lookups, codes `null`,
`MODEL_DNS_NONPUBLIC_OR_UNSUPPORTED`, `null`, and exactly two for all six
connection/request counters. The 41 offline matrix, broker and policy checks
also passed. This witnesses files-backed OS lookup only, not wire DNS or X14.
The subsequent exclusive symlink and descriptor-pinned snapshot hardening needs
its own integrated namespace rerun; the recorded result applies to `1d5bddc`.

Offline controls (no lookup or network activity):
`node --test test/strict-model-broker.test.mjs test/strict-model-policy.test.mjs`.
