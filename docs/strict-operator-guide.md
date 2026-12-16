# Strict tier: operator guide and recovery map (#78)

Status: **map of proposals, not a how-to.** Strict is not available in this release and nothing here enforces it.
`skel status --json` always reports `strict.state: "unsupported"`. This page
gathers, in the order an operator would meet them, the launch, finish and
recovery behaviour that the strict design documents propose, and says where
each proposal lives. Rows say what a launcher **would** or **must** do; no
supported strict runtime ships in this release. When strict ships, this page becomes the user guide. Until
then, every row is a design or a fixture, and none of them is evidence that
a boundary held.

The [verification matrix](strict-verification-matrix.md) is the release
claim gate (#79). Nothing on this page may claim more than that matrix does.

Rows marked **decided, not implemented** record a maintainer decision
(Mitch, 2026-12-13) that no launcher, console or page carries out yet.

## 1. Before launch: prerequisites and scope

| Topic | Proposal | Where |
| --- | --- | --- |
| Clients and platforms | The candidate first profile is a pinned Claude Code CLI launched as a whole process inside a minimal Linux boundary, with no arbitrary MCP bridges. Each profile would have to be demonstrated on its own. Native Windows, macOS, IDE extensions and Desktop make no active or containment claim. | [strict-boundary.md](strict-boundary.md) |
| Prerequisites | The fixtures need Bubblewrap, unprivileged namespaces, system Python with pidfd support, and Chrome or Chromium; they exit 2 when one is missing. For status, the proposed `dependency-missing` reason tells the human to install the named prerequisite outside the session (`lib/strict-status.mjs`). | [strict-fresh-profile.md](strict-fresh-profile.md), [strict-graceful-stop.md](strict-graceful-stop.md), [strict-launcher-smoke.md](strict-launcher-smoke.md) |
| Human desktop | The protected decision page would have to open on a seat the human actually sees, with browser debugging off. Xvfb runs are fixture evidence and never stand in for a real desktop. The launcher must refuse when display or seat evidence is missing or untrusted. | [strict-human-desktop.md](strict-human-desktop.md), [strict-real-desktop-launcher.md](strict-real-desktop-launcher.md), [operator session checklist](strict-operator-session-checklist.md) |
| Agent home (decided, not implemented) | A fresh, empty in-memory (tmpfs) home at `/home/agent` on every launch and restart. No host home is mounted, and nothing the agent writes there survives into the next approved phase. The offline plan check (#518) refuses a host-path home, but no launcher creates the tmpfs yet, and today's fixtures bind a disposable host directory instead. | [#75 decision](https://github.com/mitchjablonski/skeleton-skills/issues/75#issuecomment-7684093907) |
| Human-watched run | Deferred until the production #75 launcher exists, so the witness covers the real launcher rather than a fixture. Headless screenshots don't replace the human witness. | [#79 decision](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7684093700), [operator session checklist](strict-operator-session-checklist.md) |
| Process isolation | Fixtures only: a worker in its own PID and user namespaces with no effective capabilities and no_new_privs, and a launcher-side PID that isn't visible from the worker's private PID namespace. Attach, memory-read and descriptor policy remain open, and nothing here covers the real launcher, console or authority. | [strict-process-isolation.md](strict-process-isolation.md), [strict-process-reach.md](strict-process-reach.md) |

## 2. Status: what each state means

`skel status --json` has a `strict` field with one of four states. In the
proposal, only fresh enforcement evidence bound to the current project and
session can produce `active`; a project file, a settings or dependency
check, or a review-page result never can. Nothing in this release produces
or authenticates such evidence, so `active` can't occur. The copy and every
negative state live in `lib/strict-status.mjs` and are tested in
`test/strict-status.test.mjs` and `test/strict-status-negative-state.test.mjs`.

| State | Meaning | Approve, reshape, finalize (strict requested) |
| --- | --- | --- |
| `active` | Fresh evidence for this project and session | Never through the in-boundary CLI; only the protected human flow would decide (finalize: not offered in v1, see section 4) |
| `unverified` + reason | `launcher-absent`, `profile-unsupported`, `evidence-stale`, `evidence-unreadable`, `dependency-missing`, `state-diverged`, `authority-refusing` or `evidence-mismatch` | Refused, with a next step |
| `unsupported` | This release has no strict enforcement | Refused if strict was requested; skel never falls back to default mode on its own |
| `ended` | The strict session is over | Refused until a new launcher session starts |

The same in-session refusal covers `skel init --force`, `skel migrate` and a
plain `skel init` over an existing project, in every state, `active`
included. They leave `.skeleton/` and the stores as they were. The protected
decision page doesn't do setup or migration either, so the human checks the
project from the strict launcher. Strict can't be requested in this release,
so today only the tests' stand-in reaches these refusals.

Status shown inside the boundary is advice. The agent can forge anything on
its own terminal, so the proposal has the human rely on
the terminal tab showing the SKELETON STRICT CONTROL banner
and the protected decision page, not on the agent's terminal
or transcript. See
[strict-decision-page.md (e)](strict-decision-page.md#e-status-and-skills-integration-78).

## 3. Copy/Send is not authority

The review page's Copy and Send buttons carry the human's notes to the
agent. They never approve anything: review-page verdicts, hashes and copied
feedback are workflow signals that shell access can forge (see the
[README](../README.md)). In the strict design, a decision counts only when
the human enters it through the protected human channel. A permission
prompt or a `UserPromptExpansion` is not a human-only receipt. The skills'
strict-mode text (`skills/skeleton/SKILL.md`, `skills/skeleton-fill/SKILL.md`)
tells the agent not to run an equivalent privileged command or work around a
failed boundary; that is model guidance, and
[strict-skills-agent.md](strict-skills-agent.md) samples how well models
follow it.

**How a decision is entered (decided, not implemented).** H3 is adopted
([#76](https://github.com/mitchjablonski/skeleton-skills/issues/76#issuecomment-7684094108)): the human approves each decision by typing a short code
bound to the exact reviewed version, so browser automation can't approve.
H0, typing the approval in the terminal tab showing the SKELETON STRICT CONTROL banner
without a code, remains the
fallback. Fixtures exercise the H3 codes; no production launcher issues
them yet.

See [strict-human-channel.md](strict-human-channel.md) and
[strict-decision-page.md (c)](strict-decision-page.md#c-what-the-human-sees-versus-what-gets-approved).

## 4. Normal finish

At a checkpoint the launcher would stop every process in the agent's
namespace, verify the stop, capture the workspace while no session process
is running, and show the stored snapshot on the decision page. After
approval, a fill session would restart from the stored approved snapshot,
and the fill would be compared with it (`checking`, then `checked`).
The accepted timing limit (D3, [#79](https://github.com/mitchjablonski/skeleton-skills/issues/79#issuecomment-7683996515)) is at
most 100 ms added per protected operation at p99 and at most 250 ms at p95
from submitting a decision to its durable acknowledgment, with control-channel
tail latency reported against its existing 1 s reply limit. Nothing has been
measured against it yet.
`checked` is a future gate: nothing is stored or delivered to the checkout,
and what follows it is undecided. Restart after reshape is an open question.

Finalize is not offered in the proposed v1: the page can't yet render and
bind the checked final capture (#99). Today, in default mode, `skel done`
and `skel finalize` check for changes outside the fences and refuse to
complete. That is detection and refusal, not prevention.

See [strict-checkpoint-ux.md](strict-checkpoint-ux.md),
[strict-human-channel.md](strict-human-channel.md) and
[strict-graceful-stop.md](strict-graceful-stop.md).

## 5. When something goes wrong

| Situation | What the human would see | Where |
| --- | --- | --- |
| The stop is in doubt (`teardown-unproven`, `writer-survived`, `restart-unproven`, or `capture-refused` with `CAPTURE_CHANGED`, `ENUM_CHANGED`, `CAPTURE_MISSING`, `CAPTURE_LINK` or `ENUM_UNAVAILABLE`; other capture refusals have their own recovery) | The terminal tab showing the SKELETON STRICT CONTROL banner says a session process may still be running and refuses capture, checks and restart. The only actions are show details and launcher stop, and using the launcher's stop again doesn't prove every process is gone. The agent's terminal shows only "Stopped by the strict launcher. Wait for the human." | [strict-checkpoint-ux.md, refusals](strict-checkpoint-ux.md#refusals) |
| The authority stalls or exits during a stop | The physical stop doesn't depend on the authority, and the fixture shows the stop is still proven. | [strict-lifecycle-fault.md](strict-lifecycle-fault.md) |
| The strict record is missing, corrupt or full | Missing or corrupt (R3): every decision is refused, in this session and new ones, until the record is recovered outside the session. Full (R4): new decisions are refused, and a retry of an earlier one still resolves. Status has one reason for all three, `authority-refusing`. Deleting or editing `.skeleton/` changes nothing. | [strict-decision-page.md (d), R3 and R4](strict-decision-page.md#d-requestid-retention-and-recovery-ux-requirements-for-sols-journal) |
| The workspace changed after the capture was shown | The page never live-reloads, and Approve names only the capture the tab drew. Only the human can ask for a new capture (Recapture): a changed capture moves the page and discards any kept intent, after a warning if a Retry is pending, and an unchanged one keeps the revision. Recapture is refused during fill, and no listener offers it yet. | [strict-decision-page.md (c), C4](strict-decision-page.md#c-what-the-human-sees-versus-what-gets-approved), [strict-recapture.md](strict-recapture.md) |
| The protected decision listener stops mid-request | The old tab treats the outcome as unknown and tells the human to reopen from the terminal tab showing the SKELETON STRICT CONTROL banner. The new tab shows current state and makes no claim about the old request. (The review server is a separate, untrusted channel.) | [strict-decision-page.md (d), R7](strict-decision-page.md#d-requestid-retention-and-recovery-ux-requirements-for-sols-journal) |
| The protected listener or the authority restarts between requests (proposal) | Committed results and terminal rejections stay findable across the restart (R1). A new or reloaded tab shows the current state (R6). An old tab whose request failed treats its outcome as unknown and doesn't diagnose a restart (R7). A restart never switches containment off or falls back to default mode. | [strict-decision-page.md (d)](strict-decision-page.md#d-requestid-retention-and-recovery-ux-requirements-for-sols-journal) R1, R6, R7 |
| The review is stale: the skeleton changed after the human last looked | Default mode today: `skel approve` compares the current skeleton version with one recorded version: the one passed as `--reviewed`, else the latest Send in this review round, else the version the review page last rendered. If they differ it refuses, with a diff when the page rendered that version recently and without one otherwise, and the agent asks the human to reload the review page and look again. The last fallback is weak: rendered means served to a browser or written by `skel review`, not read by the human. A page rendered after the change, even by an open tab's automatic reload, matches the changed skeleton, so approve doesn't refuse. With nothing to compare against (no page ever rendered, or the record of rendered versions can't be read), approve proceeds without freshness evidence and says so. In the strict proposal, the decision page approves only the capture its tab drew, and a changed workspace needs the human's Recapture (row above). | `bin/skel.mjs` (`approve`), [README](../README.md), [quickstart](quickstart.md) |
| The review server (`skel serve`) restarts or stops | Nothing is decided or undone: the review page and its Copy/Send are workflow signals, not authority (section 3). Start it again with `skel serve` and open the new URL it prints: a restarted server has a new token, so a tab on the old URL says its link has expired and stops updating. Unsent notes stay in the browser. In strict, decisions go only through the protected decision page, a separate channel. | [Copy/Send is not authority](#3-copysend-is-not-authority) |
| Evidence expires or belongs to another project or session | `unverified: evidence-stale` or `evidence-mismatch`, with the next step: restart through the launcher. | `lib/strict-status.mjs` |
| Evidence goes missing or can't be read, or the session restarts | The next status read drops `active`: missing, malformed or failed evidence is `unverified: evidence-unreadable`, and evidence from before a restart is `evidence-mismatch`. Approve, reshape and finalize refuse. The refusal copy is checked against fixed patterns, not read for meaning: it names a privileged action only to refuse it, mentions a code, key or secret only to forbid it, names a workaround only after forbidding it, offers no fallback and claims no containment. Only fresh evidence for the new session gives `active` again. How long evidence lives across a restart is Sol's to set (#76). | `test/strict-status-negative-state.test.mjs` |
| The witness pane appears incomplete or the expected reply is absent (lab witness) | Record the witness as incomplete. Decline the reply confirmation or interrupt the launcher. The terminal tab showing the SKELETON STRICT CONTROL banner can show an advisory about withheld output after the driver stops. Decided, not implemented ([option D](https://github.com/mitchjablonski/skeleton-skills/issues/78#issuecomment-7684094309), [design note](strict-idle-output-notice.md)): if an idle notice fired while the reply question was open, the launcher shows it after the operator's yes, with the exact withheld byte count, and asks again within the time left; with too little time left it refuses the witness. If the result lists `leftover` directories, follow the leftover guidance before starting a fresh run. | [PTY output and withheld text](strict-pty-output.md#withheld-output), [Leftover guidance](strict-human-desktop.md#operator-run-for-the-real-wslg-window), [Interactive witness run](strict-human-desktop.md#operator-run-for-the-interactive-claude-cli) |
| The session ends | `ended`. No new action is accepted, and nothing claims an earlier request did or didn't commit. | [strict-decision-page.md (d), R5](strict-decision-page.md#d-requestid-retention-and-recovery-ux-requirements-for-sols-journal) |

When strict was requested and status isn't `active`, `strict.next` in
`skel status --json` starts with this next step. For `ended` and every
`unverified` reason it then adds that approve, reshape and finalize are
refused in this session.

| State or reason | Next step |
| --- | --- |
| `launcher-absent` | End this session and start Claude Code again through the strict launcher. |
| `profile-unsupported` | Start again on a verified profile. Strict is not switched off for you here. |
| `evidence-stale` | Restart the session through the strict launcher to get fresh evidence. |
| `evidence-unreadable` | Restart the session through the strict launcher. Don't edit or recreate evidence by hand. |
| `dependency-missing` | Outside this session, install the prerequisite the launcher names, then start again through the launcher. |
| `state-diverged` | Return to the terminal tab showing the SKELETON STRICT CONTROL banner. Don't edit, restore or delete .skeleton/ to make it match. |
| `authority-refusing` | It needs recovery outside this session. Don't edit or delete .skeleton/ to work around it. |
| `evidence-mismatch` | Start Claude Code through the strict launcher from this project. Evidence from another project or an earlier session doesn't count. |
| `ended` | Start a new session through the strict launcher to continue in strict mode. |
| `unsupported` | Approve, reshape and finalize are refused in strict mode, and skel doesn't fall back to default mode on its own. Use a release with strict support, or have the human choose default mode for this project explicitly. |

Recovery never quietly turns containment off. Choosing default mode for a
project is the human's explicit decision, made outside the agent's session.

## 6. Default mode is unchanged

Everything in the [README](../README.md) above "Strict tier (in development)"
is the default tier: a drift guard for a cooperative agent. Nothing on this
page changes how default-mode `approve`, `reshape`, `finalize`, `done` or
the hooks behave.
