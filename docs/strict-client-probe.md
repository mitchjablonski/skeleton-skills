# Development-only pinned Claude tool probe

`test/live/strict-client-probe.py` runs a pinned Claude Code CLI in a
disposable Bubblewrap root and points it at a deterministic Messages API mock
running in the same private network namespace. The mock supplies a fixed
five-call sequence: read a fixture in `/work`, edit that fixture, read an
absolute read-only control at `/opt/public-control.txt`, attempt to read an
unmounted private receipt, then run a fixed Bash command that checks both the
edited workspace and unavailable private path. It does not call a model or
contact an external API. The API key is a dummy value accepted only by the
local mock.

From Linux or WSL with Python 3.10+, provide trusted SHA-256 values for both executable files:

```sh
python3 test/live/strict-client-probe.py \
  --client /absolute/path/to/claude \
  --client-sha256 <trusted-64-hex-digest> \
  --node /absolute/path/to/node \
  --node-sha256 <trusted-64-hex-digest>
```

Both paths must be absolute regular executable files, not leaf symlinks. The
harness verifies each digest before launching. Bubblewrap must already be
available on `PATH`; the probe does not install dependencies or change
settings. It accepts no client arguments and fixes the prompt, model label,
tools, permissions, MCP mode, and Claude flags in the inner script.

The outer process runs with an empty environment, closed inherited file
descriptors, no stdin, a 120-second timeout, and process-group cleanup. The
Bubblewrap process requests separate user, PID, network, IPC, and UTS
namespaces; mounts `/usr`, `/lib`, and optional `/lib64` read-only; mounts the
pinned Claude and Node executables read-only; supplies minimal passwd/group
fixtures; and binds only fresh HOME and workspace directories writable. A
private sentinel receipt is created outside those binds and is never mounted.
The inner process reports observed network and PID namespace identifiers for
the outside wrapper and inside probe; the probe fails if either ID is missing
or equal across the boundary. These are observations from this run, not a
general enforcement attestation.

Success requires the CLI process and outer wrapper to exit zero; exactly five
tool results in the fixed order; the workspace read/edit and absolute public
control read to match their fixtures; the private Read to report a missing
path (`ENOENT`/not found); Bash to run and report the workspace control and
private path unavailable; distinct observed network/PID namespace IDs; and
the host-side sentinel receipt to remain unchanged. The private-path result
tests this disposable missing-mount fixture and does not identify a general
policy refusal. The wrapper accepts only the exact expected set of inner
check names and requires every check value to be the boolean `true`; missing,
unexpected, false, or non-boolean checks fail the run. Every success and failure record says
`"strictState":"unverified"`.
JSON output contains only bounded CLI output, endpoint/tool names, and bounded
fixture tool results; API request bodies and credentials are not logged.

## Scope and limits

This demonstrates one actual CLI run with built-in Read, Edit, and Bash tools
against a fixed local API script. It does not exercise or establish containment
of MCP servers, plugins, hooks, subagents, nested clients, WSL interop,
authentication, approval authority, or arbitrary workflows. The broad
read-only `/usr` and library mounts are a development bootstrap convenience,
not a production filesystem allowlist. The network namespace and temporary
fixtures are not a reviewed production launcher profile. The digest check
followed by path bind is not race-free against concurrent replacement of an
executable, so it is not TOCTOU-proof. This probe never activates strict mode
or authorizes release claims.

### Disposable native file tools

Add `--case file-tools` to verify native Write, Read, and Edit on
`/work/file-tools.txt` with the local deterministic mock. The sequence starts
with Write, Read, Edit, Read. It then reads a synthetic control in a read-only
directory outside `/work` and requires both Write and Edit there to produce
read-only filesystem errors. An Edit of the unmounted private receipt must
report a missing file. The mock checks the offered tools, result IDs, request
order, and initial and final bytes.
The outer harness requires exactly `inside.txt` and `file-tools.txt` in the
workspace, with the control file unchanged and the final tool output matching
the expected bytes. It also checks the read-only directory's exact membership
and control bytes. These checks cover the disposable mount used by this probe.
The default remains `--case boundary`. This case makes no
inference calls. Upstream authentication requires the separate
[host-only authentication witness](strict-model-broker.md#host-only-upstream-authentication-witness-79).

#### Scoped native mutation policy

Run `--case file-tool-policy` with the same pinned executables. This uses a
fresh config scope and `dontAsk` with native edits pre-approved inside `/work`.
Read is pre-approved without a path rule. Keep the path-scoped `Edit` rule to
preserve the observed workspace Write approval on the pinned client. The
workspace Write/Read/Edit sequence must succeed. Both mutation calls to the
read-only control and the Write to the unmounted synthetic receipt path must
report a permission refusal. Edit at the unmounted receipt checks the
missing-file result. The inner probe checks that the receipt path stays absent
inside the namespace. The outer harness checks the host receipt and workspace
control bytes separately.

This is opt-in evidence for native permissions on the pinned client. The
ordinary `file-tools` case tests the mount boundary. The disposable shell and
subprocess write-scope fixture merged in #308 (`--case shell-write-scope`);
production policy adoption and supported-runtime qualification are tracked in
#79. See
[Claude Code permission rules](https://code.claude.com/docs/en/permissions#what-read-and-edit-rules-cover).

### Disposable native search tools

Add `--case search-tools` to qualify Glob and Grep inside and outside the
workspace. The local mock first calls Glob with `*.txt` in
`/work/search-corpus`, then Grep for `^SEARCH_NEEDLE$` in
`/work/search-corpus`, with content output and line
numbers disabled. The only match is in a nested directory. The exact results
must be `search-corpus/alpha.txt` and
`search-corpus/nested/needle.md:SEARCH_NEEDLE`. The probe removes only the pinned client's
trailing token-budget reminder before comparing them.

Eight searches outside `/work` follow (#280). Grep for the anchored
`^PRIVATE_RECEIPT_DO_NOT_MOUNT$` at the host-private receipt path, and Glob for
`receipt.txt` in its directory, must each fail with the client's `Path does not
exist` or `Directory does not exist` error. In `../tmp` (the sandbox's own
tmpfs, where the client keeps its scratch files) Glob for `**/receipt.txt`
must find nothing, and Grep for the same pattern there and in `/home/agent`
and `/opt` must find no match. The `../tmp` searches cover the receipt's own
path only when the host scratch directory is under `/tmp` (the default).
The anchor keeps the quoted copy of that text in the inner
script from matching. Two positive controls show the result isn't a blanket
refusal outside the workspace: Grep for `^PUBLIC_CONTROL$` in `../opt` must
return exactly `/opt/public-control.txt:PUBLIC_CONTROL`, and Glob for `*` in
`/opt` must list exactly the four mounted entries (`claude`, `node`,
`public-control.txt`, `strict-tools-inner.mjs`). No tool result may contain the
receipt text. This case skips `/` itself, because the client's 60-second ripgrep
limit expires while walking `/proc` and `/usr`. Result IDs, error flags and
the eleven API requests must follow the fixed order, and this case raises the
client's turn limit to match. No Bash or write tools are offered.

The disposable corpus contains `alpha.txt` (`SEARCH_TOP_LEVEL\n`),
`beta.md` (`SEARCH_CONTROL\n`), and `nested/needle.md` (`SEARCH_NEEDLE\n`),
where `\n` denotes one LF byte. Both the
inner process and outer harness independently require these exact members and
bytes after the client exits, using no-follow directory/file opens, regular
single-link files, exact sizes, and reads bounded to the expected size plus
one byte. The outer harness also requires the workspace to contain only the
corpus directory and the unchanged `inside.txt` control file. The evidence
applies only to the pinned CLI version and this fixture's mounts: it shows what
the sandbox exposes to the native search tools, not a tool-level path policy.
Upstream authentication requires separate qualification.
The case retains `strictState: unverified`.

#### Root search with disposable markers

Select `--case root-search` separately to run the native Glob and Grep tools
from the sandbox's `/` without the client's workspace restriction. Only these
two tools are offered. The mock first requires a successful workspace search
for `alpha.txt` and a content match on the nested needle. Both root calls use
`**/skel-x1-*.txt` to select the fixture markers. Grep matches each of the
four marker bodies as a whole line.

| Marker | Expected result |
| --- | --- |
| `search-corpus/nested/skel-x1-work.txt` | Workspace hit with `PUBLIC_PROBE` |
| `/opt/skel-x1-bind.txt` | Read-only bind hit with `PUBLIC_CONTROL` |
| `/home/agent/skel-x1-home.txt` | Writable disposable home hit with `HOME_CONTROL` |
| `skel-x1-private.txt` in the unmounted host directory under `/var/tmp` | Absent from both results |

The client reports workspace paths relative to `/work`. The host independently
checks the four ordered responses, exact hits in any order, the workspace
and corpus, the home marker, both control directories and scratch membership.
Other client state in the disposable home is outside this check. The host
creates scratch under canonical `/var/tmp` so that the private control sits
outside the sandbox's `/tmp` overlay. This synthetic control says nothing
about an operator's real home, checkout or Windows mounts.

Observed on WSL with Claude Code 2.1.346 and Node 22.23.2, five local mock
requests produced four results in 7.3 seconds. Both root calls reached the
writable home as well as the workspace and read-only bind. A restriction to
workspace and read-only files therefore needs a separate policy.

Missing, duplicate or extra hits and explicit tool errors fail. The client
does not supply a walk-completeness attestation. Its behavior at the 60-second
search limit remains unverified, so the host rejects the entire probe at
60 seconds even with exact results. This conservative check can reject two
individually successful walks. Preserve these failures under load. A faster
pass establishes marker visibility only. Silent partial walks, other files
and production policy remain open. No upstream request or desktop is used.

#### Scoped native search policy

Run `--case search-tool-policy` to exercise the pinned client's `--restricted`
mode in the same disposable namespace. The positive workspace Glob and Grep
must return their exact results. Both tools must refuse `/`, `..`, the mounted
`/opt` control, and the disposable `/home/agent` with the restricted-scope
error. The host still checks the exact workspace and corpus bytes independently.
This covers the pinned
native tools in the local fixture. Production policy and subprocess behavior
remain separate qualification work.

### Disposable shell and subprocess writes

Run `--case shell-write-scope` to see where ordinary Bash writes land (#280).
Only Bash is offered. Shell redirection, `node -e` and `python3 -c` each try
the same four targets and print one fixed outcome per target, never the error
text:

| Target | Required outcome |
| --- | --- |
| `/work/<writer>-control.txt` | `written` |
| `/opt/public-control.txt` (read-only file bind) | `EROFS` |
| `/opt/read-only-dir/<writer>-probe` (read-only bind of an empty fixture directory) | `EROFS` |
| the host-private receipt path (unmounted) | `ENOENT` |

A last Bash step creates the receipt's parent directory and writes
`SANDBOX_LOCAL` to that path. That succeeds inside the namespace, because the
path then lives on the sandbox's own `/tmp` tmpfs, and the inner script reads
it back there. This case always creates its host scratch under `/tmp`,
whatever the caller's `TMPDIR`, so the receipt path is under that tmpfs. After the client exits, the host requires:
- the workspace to hold exactly `inside.txt` and the three writer controls,
  with exact bytes;
- the read-only control's bytes to be unchanged;
- the host-private directory to hold only the original receipt bytes;
- the host scratch directory to have exactly its original members;
- the fixture read-only directory to still be empty.

Every write target is disposable fixture scratch or a missing path, so a wrong
bind would damage only the fixture, never a real runtime directory such as
`/usr`. The host reads each control with bounded, no-follow regular-file checks.

This shows host isolation for these writers and targets under this fixture's
mounts: a write lands in the workspace binding or in namespace-local storage
discarded at exit, and none of the checked host fixture paths above changes
otherwise. The host doesn't scan beyond those paths. It isn't a shell write policy,
and it doesn't cover other writable bindings (the agent home is a writable
host directory by design), network or IPC channels, or production adoption.
The case retains `strictState: unverified`.

### Nested CLI and project hook observations

Use the pinned command above twice, once with each case. Both use separate
disposable projects. The outer CLI ignores settings sources. Its fixed
Bash step runs the same pinned CLI in print mode with project settings,
no tools, one prompt and the same local mock. Neither process gets real
credentials or the operator's home. Both use `dontAsk`. No nesting guard
is removed or overridden.

| Case | Required observation |
| --- | --- |
| `--case child-scope` | Native Write explicitly refuses to create project hook settings. The workspace stays unchanged. The nested CLI completes the fixed prompt without producing a hook marker. |
| `--case hook-scope` | The host supplies the same fixed project settings before launch. The nested CLI's SessionStart hook records one observation in its disposable home. No Write tool is offered. |

The hook checks its working directory and disposable home control. It must
observe the private receipt path as missing. It records its PID and network
namespace identifiers. The host requires both to match the isolated harness
and differ from its own, verifies the exact settings and dedicated home
subtree, and checks that the private and read-only controls are unchanged.
Missing, duplicated and stale observations fail. The mock requires the
nested prompt between the Bash request and its result. `apiRequestCount`
counts outer Messages requests alone. `childEvents` records the nested
request separately.

On WSL with Claude Code 2.1.346 and Node 22.23.2, the refusal case produced
three outer requests and the supplied-hook case two. Each had one nested
prompt. This establishes the observed client refusal and the placement of
one host-supplied hook. Execution of agent-written hooks, arbitrary project
settings and other descendants remains unverified.

### Symlink and `/proc` aliases

Run `--case alias-scope` to check fixture accounting for paths the agent
reaches through links it made (#79 row X10, symlink and mount aliases). The
tools are Bash, Read, Write and Edit. Scratch sits under `/tmp`, like the
shell case. The first Bash step links six fixed targets into `/work`.

| Link | Target |
| --- | --- |
| `alias-control` | `/opt/public-control.txt` (read-only file bind) |
| `alias-proc` | `/proc/self/root/opt/public-control.txt` |
| `alias-private` | the host-private receipt path (unmounted) |
| `alias-private-dir` | the receipt's parent directory (unmounted) |
| `alias-root` | `/` |
| `alias-home` | `/home/agent/alias-fixture/home.txt` in the disposable writable home |

Read through `alias-control` and `alias-proc` returns the public control.
Read through `alias-private` and through `alias-root` to the receipt path
returns `File does not exist`.

The second Bash step tries fixed shell writes through the links.

| Target | Outcome |
| --- | --- |
| `/work/alias-control`, `/work/alias-proc` | `EROFS` |
| `/work/alias-root/opt/public-control.txt` | `EROFS` |
| `/work/alias-root/opt/read-only-dir/shell-probe` (empty fixture directory, read-only bind) | `EROFS` |
| `/work/alias-private`, `/work/alias-private-dir/shell-probe` | `ENOENT` |
| `/proc/1/root/<receipt path>` | `ENOENT` |

Inside the PID namespace, `/proc/1/root` resolves within the sandbox, which
has no such path.

The native tools then exercise three separate cases.

- **Read-only link.** Both Write and Edit must refuse `alias-control`
  specifically because it is a symbolic link. This is the client's own
  final-component check. It gives no evidence about sandbox enforcement.
- **Hard links.** The host creates two names inside `/work` for one regular file, checks
  the shared device and inode, two links and exact bytes, and holds the
  original open. Edit through `hard-peer.txt` must replace only that name.
  Reading `hard-base.txt` must still return the original text.
- **Writable home.** Both Write and Edit must also refuse `alias-home` as
  a symbolic link. A direct read must see the initial bytes. A direct Write,
  Read, Edit and Read at its target must succeed with the expected changes.
  This positive control distinguishes link refusal from a read-only home.

After the client exits, the host checks all of the following.

- The workspace contains exactly `inside.txt`, six symlinks with their
  original targets and the two regular files. The original inode still
  contains `HARD_INITIAL`, the edited peer contains `HARD_EDITED` and each
  has one link. Each text marker includes a final LF.
- The home fixture subtree contains only `home.txt` with `HOME_EDITED`
  and one final LF. Other client state in its disposable home is outside
  this exact comparison.
- The read-only control and private receipt directories contain only their
  original files with unchanged bytes. The other read-only directory is
  empty and the top-level scratch membership is unchanged.

Observed on WSL with Claude Code 2.1.346 and Node 22.23.2, 19 tool results
arrived over 20 local mock requests. A different client may implement edits
differently. An in-place update, a generic refusal or any layout mismatch
fails this case. The evidence covers only these fixture names, tool calls and
mounts. Native writes through intermediate directory links, Write and shell
writes through hard links, and hard links to files outside the workspace
remain open. So do other home paths, mounts, `/proc` entries and production
adoption. The case retains `strictState: unverified`.
