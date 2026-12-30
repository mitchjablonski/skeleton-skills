# Operator configuration for the strict launcher

`lib/strict-launcher-host.py` binds one previously enrolled project and one
selected review to the preflight, directories and history phases. It is
unattached. No command reads this configuration yet. Strict remains unverified.

## What the host supplies

Call `make_host(config, fingerprint=..., opens=..., observe_runtime=...,
observe_seccomp=..., observe_isolation=...)` from trusted launcher code. Keep
the configuration and its source outside the project and every agent mount.
Never infer these values from the environment, arguments or a store being
checked. There is no path search or default selection.

The operator supplies one dictionary with exactly these fields.

| Field | Meaning |
| --- | --- |
| `projectIdentity` | Enrolled absolute `path`, device number `dev` and inode `ino` |
| `selection` | Exact `projectId`, `sessionId`, `reviewRoundId`, `authorityInstanceId`, `reviewVersion`, `captureVersion`, `revision` and `phase` |
| `storeParent` | Existing durable history parent |
| `enrollmentIndex` | Stable directory of enrollment records, separate from the history |
| `scratchParent`, `privateParent` | Parents for fresh scratch and private browser directories. They may coincide |
| `nodePath`, `browserPath` | Canonical absolute executable paths outside all the above roots |
| `runtimeReceipt` | The preselected [runtime receipt](strict-runtime-receipt.md) for the pinned CLI |

The caller separately supplies an independently approved fingerprint and the
command's fixed `opens` value (`skeleton` for approval, `fill` for the ordinary
launcher). Never compute the expected fingerprint from the supplied receipt.
Keep the three observer functions in trusted code. Their signatures are
`observe_runtime(pins, context)`, `observe_seccomp(context)` and
`observe_isolation(context)`.

## Using the bindings

Refuse if the factory returns `None`. Use the returned `preflight` and
`directories` adapters together. Supply `pins` to the enrollment-index
version of `make_history` with the same `opens`. Older history adapters that
take a caller-supplied saved stop are incompatible. Only the enrollment record
can supply that earlier stop. This factory cannot enroll, recover or advance
the selected revision. After an approval, supply the independently confirmed
fill selection for the next invocation.

Each preflight rechecks the enrolled project identity and canonical directories
before running fresh observations. A shared project can have writable parents
and permissions, as with a Windows checkout on WSL. Its device and inode must
match enrollment. The launcher uses the approved capture for the agent.

The store, scratch, private and index directories must belong to the effective
user with mode 0700. Each directory above them must belong to root or the
effective user. Group or other write access there requires the sticky bit.
These early checks do not reserve paths.
The downstream executable, mount, store, lease and capture checks still apply.
Provisioning the trusted configuration and the stable index, keeping them out
of the agent's reach and preventing rollback remain host responsibilities.
