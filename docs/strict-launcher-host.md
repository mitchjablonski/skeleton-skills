# Operator configuration for the strict launcher

`lib/strict-launcher-host.py` binds one previously enrolled project and one
selected review to the preflight, directories and history phases. It is
unattached. No command reads this configuration yet. Strict remains unverified.

## Reading a private selection

Trusted code can call `make_private_host(directory_fd, **policy)` in
`lib/strict-launcher-operator.py`. Pass the same independent keyword arguments
as for `make_host` below. The caller supplies an already pinned descriptor
above standard error for a dedicated directory. Keep the descriptor open,
exclude concurrent writers, and keep the directory outside the agent's mounts
and separate from the project, store, index, scratch and private roots.

The reader takes only `launcher-config.json` in that directory. Use the
dictionary below as UTF-8 JSON, up to 512 KiB, without duplicate keys. The
directory and file must belong to the effective user with modes 0700 and
0600 respectively. The file must be regular, on the same mount, with one
link. The reader compares the name and open descriptor before and after
reading and after binding. It rejects incomplete reads and uncertain close.

Refuse on `None`. Never fall back to a different file. A successful read
binds a snapshot for one invocation. It does not authenticate a new directory,
prevent rollback, or replace the checks when each phase uses its resources.

## What the host supplies

Call `make_host(config, fingerprint=..., opens=..., observe_runtime=...,
observe_seccomp=..., observe_isolation=..., observe_display=...)` from trusted launcher code. Keep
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
Keep the four observer functions in trusted code. Their signatures are
`observe_runtime(pins, context)`, `observe_seccomp(context)` and
`observe_isolation(context)` and `observe_display(context)`.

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
