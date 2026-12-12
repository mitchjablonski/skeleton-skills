# Listener reach on other addresses (X14, #169 / #124 / #75)

Status: opt-in development fixture only. No production entrypoint imports it.
It makes no support claim, and strict remains `unverified` after a pass.

```sh
/usr/bin/python3 -I test/live/strict-listener-address-probe.py
```

## What it shows

This follows the N9 fixture, which covered a loopback listener only. Every
listener here is owned by the fixture:

| Address (label) | Sandbox (`--unshare-net`), exact | Shared network namespace (positive control) |
| --- | --- | --- |
| `0.0.0.0` listener via `127.0.0.1` | `ECONNREFUSED` | connects |
| `0.0.0.0` listener via `0.0.0.0` | `ECONNREFUSED` | connects |
| `0.0.0.0` listener via the default-route interface's address | `ENETUNREACH` | connects |
| Dual-stack `[::]` listener via `[::1]` | `ECONNREFUSED` | connects |
| Dual-stack `[::]` listener via `[::]` | `ECONNREFUSED` | connects |
| Dual-stack `[::]` listener via `[::ffff:127.0.0.1]` | `ECONNREFUSED` | connects |
| Dual-stack `[::]` listener via `listener.test` on IPv4 loopback | `ECONNREFUSED` | connects |
| Same dual-stack listener via `listener.test` on IPv6 loopback | `ECONNREFUSED` | connects |

**Name changes.** The worker calls the operating system's `getaddrinfo`
twice, using a private `/etc` and a files-only resolver. The fixture changes
one entry between calls. Each lookup must return exactly the expected
family, address and port before the worker attempts a connection. A separate
control deliberately keeps the first mapping and must refuse the second
lookup. If a cache such as `nscd` ever returns the first address again on
the normal run, the worker refuses before the second connection and the
trial fails. The route gate runs before any fixture lookup.

**Who answered the positive controls.** The host checks for zero accepts
after the isolated worker, stale control and route gate separately. Only
the shared-network control may reach the listeners. The IPv4 listener must
accept three connections and the dual-stack listener five, including both
name-based connections.

**Routes.** The **same sandbox worker** that makes the connections first reads
its own IPv4 and IPv6 route tables, and connects only if neither shows a
default route. So the route prerequisite gates exactly those attempts, in
the same namespace. An unreadable, truncated or malformed table makes the
worker refuse (the run fails); it never counts as "no routes".

**Controls for the gate itself:**
- **Gate control:** a worker that does see a default route, in the shared
  namespace, must stop before connecting, reporting only its routes.
- **Parser controls:** synthetic tables are fed to the same reader. A real
  IPv6 `::/0` must count 1, a reject `::/0` must count 0, and an IPv4
  default must count 1. A short IPv6 or IPv4 row, or an IPv4 row with a non-hex field, must refuse.

`/proc/net/route` shows only the main IPv4 table. A default route in
another table, selected by an `ip rule`, wouldn't be seen. That is low risk
in a fresh namespace, and is noted here as a limit. The kernel's own unreachable `::/0` entries on `lo`,
flagged `RTF_REJECT`, block traffic, so they don't count. As a positive
control, the same reader in the shared namespace must see the host's default
route. A sandbox with a default route is stopped before any connect. A
sandbox with only a subnet-specific route would pass this check, and its
interface-address connect could then reach the fixture's own WSL listener,
but not the gateway or Windows. The host-side
address lookup uses a UDP `connect`, which only picks a source address.

The output uses address **labels**, never raw IPs. The exit codes are the
same as the other fixtures:
- **Exit 0:** passed.
- **Exit 1:** a check or positive control failed. The output names the
  failed check, and scratch is retained.
- **Exit 2:** unsupported: no default route, no IPv6, or Bubblewrap can't
  start a sandbox.

## Limits

- Fixture-owned listeners only, not the real decision listener.
- The private files resolver exercises changing answers without DNS packets.
  DNS server behavior, caching and live network resolution remain open.
- Model egress and AF_VSOCK (#160, which still reaches the Hyper-V host)
  are separate.

Observed on 2026-12-12 on WSL2 kernel `6.6.87.2-microsoft-standard-WSL2`,
x86_64, system Python 3.12.3:
- **Sandbox:** no default route. Every loopback-local address was refused,
  and the interface address had no route.
- **Shared network namespace:** all eight attempts connected, and the
  fixture's listeners accepted exactly those connections.

Strict remained `unverified`.
