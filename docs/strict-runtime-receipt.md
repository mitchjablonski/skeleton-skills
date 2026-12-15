# Strict runtime receipt

`test/live/strict-runtime-receipt.py` exports `capture_runtime_receipt(client, node, root)` for invocation only after pin validation and owned fixture admission. It returns schema `strict-runtime-receipt/v1`, an exact descriptor, and `fingerprint_sha256`. `ReceiptUnavailable` means required observations could not be collected; callers must refuse that receipt rather than substitute a supported profile.

The fingerprint is SHA-256 of ASCII JSON containing schema and descriptor, with sorted keys and compact separators. It binds Linux kernel release and machine, UID/GID, the client role and entrypoint hash, client/Node/Bubblewrap executable hashes and reported versions, filesystem type, hashed filesystem source and mount options, namespace names, and observed user namespace sysctl values. Every field is required; strings are bounded to 4096 UTF-8 bytes. Source paths are hashed rather than disclosed. The descriptor intentionally excludes credentials and personal configuration.

The collector passes the four resolved role paths to `lib/strict-runtime-digests.py` before running any metadata command. One isolated Python helper hashes each distinct path once per observation, holds the descriptors open and checks each descriptor and pathname again before returning up to 128 bytes on a pipe. It refuses nonregular files, final symlinks, changes during the pass and files over 512 MiB. It runs no selected executable and creates no temporary file. The terminal worker uses a separate single-file pass.

Each digest pass has a five-second budget shared by its files. The caller kills a timed-out helper and allows two seconds to confirm exit. Failure to confirm exit must preserve the cleanup-unproven outcome. The helper has no children. Process creation itself can block, and this budget does not cover earlier path resolution, later version checks or changes after the final identity checks. The launcher still needs a trusted selection source and an overall supervisor deadline.

Version and filesystem metadata commands use argument arrays, no shell, five-second deadlines, a further two-second cleanup deadline, and 64 KiB regular-file output limits. Tools are resolved from `/usr/bin:/bin` and receive a minimal environment. Timeout cleanup signals the still-unreaped helper process group before reaping it. The collector performs no installation or host setting changes. Missing required metadata or unreadable sysctls makes collection unavailable. A kernel without the optional clone-policy file records exactly `not-exposed`. Namespace names and sysctl observations describe prerequisites. They do not prove namespace creation succeeds.

This identifies an observed candidate configuration. It does not qualify runtime support, authenticate a receipt, establish active enforcement, or eliminate executable/mount/kernel TOCTOU changes. No production status integration is included.

Run `python test/live/strict-runtime-receipt.py --self-test` for injected-observation schema, ordering, fingerprint sensitivity, malformed, missing, oversized and unsupported-platform checks.

The default client role is `pinned-cli`. An inherited-channel fixture can explicitly use `node-channel-control` with its fixed worker entrypoint; it never labels that helper as the actual Claude CLI. The fingerprint covers these selected observations, not every library, mount, configuration or executable replacement race. The collector itself does not authenticate its inputs or return a support boolean.

Observed on 2026-11-14: receipt self-tests and the pinned durable-fill fixture passed on the measured WSL2 Linux kernel/ext4 setup with Bubblewrap 0.9.0, Node 20.20.0 and CLI 2.1.323. This kernel's optional clone-policy file was not exposed and was recorded as such. Both fill cases still returned `strictState: unverified` and `completionVerified: false`.
A metadata helper that cannot be reaped after timeout raises ReceiptCleanupFailed; the integrated fixture reports unproven cleanup and retains its scratch rather than claiming cleanup succeeded. These deadlines bound the direct helper; they do not establish descendant quiescence. The collector issues no network requests itself, but executes pinned binaries' version commands unsandboxed. These bounds apply to receipt collection, not to every earlier prerequisite check or later fixture action.

## Private host selection (#75)

`lib/strict-private-runtime.py` exposes `select_private_runtime` for the
supervisor. Supply an already pinned, dedicated directory descriptor, an
independently trusted fingerprint, a trusted observer and the required
role. The launcher owns the descriptor and must keep the directory outside
the project, agent mounts and scratch. Its provisioning and overall
deadline remain supervisor responsibilities.

On every call the reader opens only `runtime-receipt.json` relative to that
descriptor. The directory and file must belong to the effective user with
modes 0700 and 0600 respectively. The file must be regular, single-link,
on the same mount and at most 512 KiB. The reader checks identity before
and after reading, verifies the approved fingerprint and role before
observation, and rechecks the selection before accepting success. Any
uncertainty about helper cleanup or closing the owned file requires
preserving scratch.

Mode checks cannot authenticate an operator choice. Never take the pin
from the receipt being checked. The diagnostic probe's path option remains
fixture-only. No ordinary command selects or provisions a private receipt.

## Launcher selection policy (#193)

The host policy in `lib/strict-runtime-policy.py` has no file or process
access. `parse_runtime_selection(data, *, required_role)` accepts up to
512 KiB of UTF-8 JSON and rejects duplicate decoded keys at any depth.
The namespace probe requires `node-channel-control` for its worker and
pins the interactive CLI separately. A receipt cannot choose its own role.

`select_runtime(expected, observe, *, required_role)` checks the role
again before calling the observer and compares a trusted, preselected
receipt with one current observation. It validates both receipts by
recomputing their canonical fingerprints. The selector passes the four
client, entrypoint, Node and Bubblewrap digests from the selected receipt to
the trusted observer, which must check them before running version commands.
An invalid selection skips observation. A changed, invalid or unavailable
observation yields a fixed refusal. A separate cleanup-unproven refusal
tells the launcher to preserve scratch when helper cleanup is uncertain.
Use `observe_pinned_runtime(client, node, root, pins, ...)` as the trusted
observer. It hashes the selected client, entrypoint, Node and Bubblewrap
using the bounded digest helper, and requires all four hashes to match
before starting any version command. It then reads current metadata and
returns a canonical receipt. It translates its own `ReceiptCleanupFailed`
into `{'kind': 'cleanup-unproven'}`, so the selector and observer can load
their modules independently.

An exact match returns the selected fingerprint and leaves process creation
to the launcher. The launcher must source the expected receipt from its
trusted profile configuration and must collect a fresh observation on each
attempt. Synthetic self-tests cover selected receipt comparison, the
pre-version pin ordering, and cleanup refusal. Preflight uses trusted host
paths while observing the runtime. An executable or path replacement
between hashing and execution remains outside the fixture's proof.

## Record the protected fixture candidate (#216)

Use preselected digests for Node, system Bubblewrap, and the fixed
`test/live/strict-launcher-binding-worker.mjs` entrypoint. Use the existing
directory on the same mount where the namespace fixture will create its
scratch directory. This example observes the system temporary directory.

```sh
/usr/bin/python3 -I test/live/strict-runtime-receipt.py observe-node-channel \
  --node "$NODE" --node-sha256 "$NODE_SHA256" \
  --bwrap-sha256 "$BWRAP_SHA256" \
  --binding-worker-sha256 "$BINDING_WORKER_SHA256" \
  --scratch-root /tmp > observed-receipt.json
```

Exit 0 writes a canonical v1 receipt. Exit 2 writes a typed refusal for
missing or mismatched observations, or for unproven metadata-helper
cleanup. The command creates no fixture scratch and starts no namespace.
Keep trusted runtime selection separate from recording. The protected
namespace fixture also requires its own terminal entrypoint pin.

## Passive terminal metadata for #79

Run `/usr/bin/python3 -I test/live/strict-terminal-profile-evidence.py` on
the Linux host that supplies the receipt. Record the result as a separate
observation alongside the receipt for that run. The helper reads
`dev.tty.legacy_tiocsti` without terminal input or a settings change. It
reports `0` (legacy behavior disabled), `1` (legacy behavior enabled) or
`not-exposed` (the active procfs view exposes no setting). A missing setting
leaves the effective behavior unknown. The helper checks that procfs reports
the running kernel and requires the terminal sysctl directory to exist before
recording absence. An unavailable, unreadable or malformed value refuses.
Run the same command with `--self-test` for synthetic value, absence and
read-failure checks. This leaves the v1 receipt and selected fingerprint
unchanged.

On 2026-11-21, the WSL2 host reported `0` on kernel
`6.6.87.2-microsoft-standard-WSL2` (`x86_64`). This kernel setting is
passive evidence. N2 and C18 still need the selected terminal's behavioral
evidence before any qualification decision.
