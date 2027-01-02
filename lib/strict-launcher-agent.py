"""Disabled #75 adapters for one supervised fill, and a same-selection restart
or, once the person ended the session, a finalizing stop.

Use one make_phases() result per launcher run. The trusted host supplies the
stored-capture copier, last runtime/window check, namespace owner and durable
writer retirement. None of those capabilities comes from the project or CLI.
"""
from collections import namedtuple
import os
from pathlib import Path
import runpy
import time

_LIB = Path(__file__).resolve().parent
_ADMISSION = runpy.run_path(str(_LIB / "strict-launch-admission.py"))
_HANDOFF = runpy.run_path(str(_LIB / "strict-supervisor-handoff.py"))
_selection_ok = runpy.run_path(str(_LIB / "strict-launcher-history.py"))["_valid_selection"]
_ENDED = "strict-launcher-ended-authority/v1"
_worker_identity = runpy.run_path(str(_LIB / "strict-launcher-init.py"))["worker_identity"]
WorkerPin = namedtuple("WorkerPin", "pid pidfd started namespace_pid")
_STATE = ("phase", "revision", "reviewVersion", "captureVersion")


def _result(context, code=None):
    if code:
        return {"phase": context.phase, "ok": False, "code": code}
    return {"phase": context.phase, "ok": True}


def _alive(process):
    # Leave reaping to the phase that owns the child.
    try:
        return (process.returncode is None
                and os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None)
    except OSError:
        return False


def _started(pid):
    # Field 22. comm may contain spaces, newlines and parentheses.
    fields = Path(f"/proc/{pid}/stat").read_bytes().rsplit(b") ", 1)[1].split()
    return int(fields[19])


def _kill_all(helpers):
    for process in helpers:
        process.kill()  # Does nothing to one that was already reaped.


def _all_gone(helpers):
    return all(process.poll() is not None for process in helpers)


class GatedNamespace:
    """The stop owner's handle, including while the wrapper is still starting."""
    def __init__(self, wrapper, gate):
        self.wrapper, self.gate = wrapper, gate
        self.wrapper_started = self.init = None
        self.release_attempted = False
        self._worker = self._worker_init = None

    @property
    def worker(self):
        return self._worker

    def pin_worker(self, pid, pidfd):
        """Borrow a waiting worker from the host. Keep the original pin through teardown."""
        if (self._worker is not None or self.release_attempted is not False
                or self.wrapper_started is None or self.init is None):
            return False
        observed = _worker_identity(self.init, pid, pidfd)
        if observed is None:
            return False
        self._worker_init = self.init
        self._worker = WorkerPin(pid, pidfd, observed["started"], observed["namespacePid"])
        return True

    def worker_current(self):
        pin = self._worker
        return (pin is not None and self.init is self._worker_init
                and _worker_identity(self.init, pin.pid, pin.pidfd) == {
                    "pid": pin.pid, "started": pin.started, "namespacePid": pin.namespace_pid})

    def release(self):
        if (self.release_attempted is not False or self.wrapper_started is None
                or not self.worker_current()):
            raise RuntimeError("agent gate unavailable")
        self.release_attempted = True  # A lost reply may mean the client ran.
        return self.gate.release()


def _binding(selection):
    return {**{k: v for k, v in selection.items() if k != "authorityInstanceId"},
            "protocolVersion": 2, "approvedVersion": selection["reviewVersion"],
            "approvedCaptureVersion": selection["captureVersion"]}


def _matches(binding, selection):
    return (type(binding) is dict and type(binding.get("revision")) is int
            and type(binding.get("protocolVersion")) is int and binding == _binding(selection))


def _selected(history, authority, generation, listener, readiness):
    selection, enrollment = history["selection"], history["enrollment"]
    if not _selection_ok(selection) or selection["phase"] != "fill":
        return None
    selected = {key: selection[key] for key in selection if key != "authorityInstanceId"}
    expected = {key: selected[key] for key in _STATE}
    expected["admissions"] = "live"
    binding = authority["binding"]
    if (generation.enrollment is not enrollment or generation.authority is not authority["process"]
            or enrollment["authorityInstanceId"] != selection["authorityInstanceId"]
            or enrollment["expectedContext"] != {key: selected[key] for key in ("projectId", "sessionId")}
            or enrollment["captureDirectory"] != history["captures"]
            or listener.generation is not generation or readiness.origin is not generation
            or readiness.sequence != -1 or type(readiness.requested_at) is not int
            or _ADMISSION["_live_state"](readiness.state) != _ADMISSION["_live_state"](expected)
            or not callable(authority.get("retire")) or not _matches(binding, selection)):
        return None
    return expected


def make_phases(host=None):
    """host.start returns a GatedNamespace immediately after spawn. host.verify
    must pin its init and waiting worker and verify isolation under the phase deadline.
    host.stop_store gives this launch's StopStore (strict-launcher-stop-store.py). host.exited
    must account for descendants independently, even on a failed start.
    host.retire settles the remaining writers after authority exit.
    Only history release closes the lease once every exit is proven.
    A stop finalizes only if the console reported the person's confirmed end AND the
    retiring authority finds the session revoked. Any other stop publishes nothing.
    """
    pending = None

    def agent(context):
        nonlocal pending
        if host is None:
            return _result(context, "prerequisite-unavailable")
        prior, pending = pending, None  # Even an unsuccessful launch uses the proof up.
        history, authority = context.published("history"), context.published("authority")
        generation, listener = context.published("console"), context.published("listener")
        browser, ready = context.published("browser"), context.published("readiness")
        directories = context.published("directories")
        expected = _selected(history, authority, generation, listener, ready)
        if expected is None:
            return _result(context, "evidence-invalid")
        selection = dict(history["selection"])
        if context.reopen_proof() is not (prior.token if prior else None):
            return _result(context, "evidence-invalid")
        peers = (generation.authority, generation.console, listener.process, browser.process)
        if (len({peer.pid for peer in peers}) != len(peers)
                or (prior is not None and not prior.matches(selection, history, generation, peers))):
            return _result(context, "evidence-invalid")
        workspace = directories["workspaceStage"]
        if (str(workspace.path) != directories["stagePath"]
                or str(workspace.scratch) != directories["storePlan"]["scratch"]
                or directories["history"]["captures"] != history["captures"]):
            return _result(context, "evidence-invalid")

        def live(owner):
            return (owner is generation and owner.enrollment is history["enrollment"]
                    and listener.generation is owner and all(_alive(p) for p in peers))

        gate = _ADMISSION["LaunchAdmission"](generation, expected, live)
        run = _Fill(generation, selection, history, peers, gate, authority["retire"], workspace)
        context.own_admission(run.close)
        copiers = []  # Owned before the copy: one that outlasts its kill may still write to the stage.
        context.own_child(lambda: copiers, _kill_all, _all_gone, lasting=False)

        def materialize(review, capture):
            manifest = host.materialize(context, history["captures"], review, capture, workspace.path, helpers=copiers)
            return workspace.materialized() and workspace.bind_capture(manifest, capture)

        def start(owner):
            if (host.current(context, owner) is not True or not live(owner)
                    or workspace.capture_ready() is not True):
                return None
            def spawn():
                # Remember the gate before own_child delivers a deferred interruption.
                run.namespace = host.start(owner, workspace)
                return run.namespace

            return context.own_child(spawn, host.terminate, host.exited)

        if not live(generation):
            return _result(context, "step-failed")
        # The browser has acknowledged the selected view. Read the dedicated
        # launch challenge now, never the readiness or refresh pipe.
        after = time.monotonic_ns()
        report = generation.launch_report()
        if (type(report.requested_at) is not int or not ready.requested_at < after <= report.requested_at
                or report.requested_at > time.monotonic_ns()):
            return _result(context, "evidence-invalid")
        ns = gate.admit(history["enrollment"], report, 0, materialize, start)
        if ns is None:
            return _result(context, "evidence-invalid")
        wrapper = ns.wrapper
        if (ns is not run.namespace or ns.release_attempted or ns.init is not None or ns.worker is not None
                or ns.wrapper_started is not None or any(wrapper.pid == p.pid for p in peers)
                or not _alive(wrapper) or not live(generation)):
            return _result(context, "step-failed")
        ns.wrapper_started = _started(wrapper.pid)

        def unready():
            return (ns.init is None or ns.worker is None
                    or ns.release_attempted is not False
                    or generation.reconcile_history(history["enrollment"]) is not True
                    or host.current(context, generation) is not True
                    or workspace.capture_ready() is not True or not gate.bound_to(generation)
                    or ns.wrapper is not wrapper or ns.wrapper_started != _started(wrapper.pid)
                    or not _alive(wrapper) or not live(generation) or not ns.worker_current())

        # No wait, inspection or release until the launcher owns the child.
        if host.verify(context, ns) is not True or unready():
            return _result(context, "evidence-invalid")
        run.stops = host.stop_store(context)
        # Owned before the first call. Until every helper is gone, teardown releases nothing.
        context.own_child(lambda: run.stops.helpers, _kill_all, _all_gone, lasting=False)
        # Every stop needs a registered generation. From the first byte sent until the
        # client is released, any other end may leave one active, for an operator to settle.
        with context.mutation():
            if (type(run.stops.register(context.remaining())) is not int or unready()
                    or context.release_agent(ns.release) is not True or not live(generation)):
                raise RuntimeError("registered without a release")
        context.publish(run)
        return _result(context)

    def stop(context):
        if host is None:
            return _result(context, "prerequisite-unavailable")
        run = context.published("agent")
        ending = context.session_end()
        if not run.closed or run.handoff is not None or ending not in ("absent", "ended"):
            return _result(context, "evidence-invalid")

        path = proof = None

        def request(namespace, started, deadline):
            nonlocal path
            path = host.request_stop(namespace, started, deadline)
            if path not in ("graceful", "forced"):
                raise RuntimeError("unproven stop disposition")
            return path

        def evidence(namespace, deadline):
            nonlocal proof
            proof = host.prove_finalization(namespace, deadline, _HANDOFF["FinalizationProof"],
                                            _HANDOFF["FinalizationMember"])
            if (type(proof) is not _HANDOFF["FinalizationProof"] or proof.namespace is not namespace
                    or proof.outer_pid != namespace.wrapper.pid):
                return None
            # The registered owner must reap and latch group exit first.
            # StopHandoff.wait() can then only read the cached return code.
            # None isn't an answer yet: the wrapper may be dead while the rest
            # of its group is still ending. It can also be final, if other code
            # reaped the wrapper. Nothing here can tell, so both wait.
            while time.monotonic() < deadline:
                exited = host.exited(namespace)
                if exited is not False and exited is not None:
                    return proof if exited is True and type(namespace.wrapper.returncode) is int else None
                time.sleep(min(0.01, max(0, deadline - time.monotonic())))
            return None

        def retain(namespace):
            found = host.final_capture(context, host.exited(namespace), run.workspace.descriptor(),
                                       run.captures, run.selection["captureVersion"], helpers=run.stops.helpers)
            return found["captureVersion"] if found["outcome"] == "captured" else None

        def close(_):
            # The agent still runs here, so drain() caps this wait. Any answer
            # but True is a fault stop at once. Either stop gets its share of
            # what is left now.
            try:
                return run.drain(context, ended=True)
            finally:
                handoff.limit_stop(context.remaining() * 2 / 3)

        # The writers may still be committing. If physical stop fails, forced
        # teardown cannot tell us what landed. Reserve a third of the budget
        # for retirement without extending the launcher's absolute deadline.
        with context.mutation():
            handoff = run.handoff = _HANDOFF["StopHandoff"](
                host.terminate, lambda ns, deadline: evidence(ns, deadline) is not None, context.remaining() * 2 / 3,
                helpers=run.stops.helpers)
            if ending == "ended":
                handoff.own(run.namespace, run.namespace.wrapper,
                            finalization=_HANDOFF["FinalizationEnrollment"](*run.stops.enrollment()))
                receipt = handoff.record_finalization(
                    run.namespace, close_admissions=close, request_stop=request,
                    prove_stopped=evidence, retain_capture=retain,
                    retain_request=lambda _, sent: run.stops.retain(sent, context.remaining()))
            else:
                handoff.own(run.namespace, run.namespace.wrapper)
                receipt = handoff.stop_planned(run.namespace, request)
                # Check before intentional retirement. Peer loss forbids restart.
                run.can_restart = all(_alive(peer) for peer in run.peers)
                observed = _HANDOFF["generation_retirement"](
                    run.stops.context, run.stops.sequence, path, proof, run.namespace.wrapper.returncode,
                    time.clock_gettime_ns(time.CLOCK_BOOTTIME))
                # The tombstone follows the worker's settled history: it lets the next launch register.
                if not run.drain(context) or run.stops.retire(observed, context.remaining()) is not True:
                    raise RuntimeError("unsettled history")
            if (host.retire(context, run.generation) is not True
                    or context.remaining() <= 0):
                raise RuntimeError("unsettled history")
        context.publish(receipt)
        return _result(context)

    def restart(context):
        nonlocal pending
        if host is None:
            return _result(context, "prerequisite-unavailable")
        # Only called after the launcher has independently proved every exit
        # and released the first launch's resources. Never stage a peer here.
        run = context.published("agent")
        if (pending is not None or not run.closed or not run.can_restart or run.handoff is None
                or not run.handoff.consume_restart(run.namespace, context.published("stop"), time.monotonic_ns())):
            return _result(context, "evidence-invalid")
        pending = _Reopen(run)
        context.publish(pending.token)
        return _result(context)

    return {"agent": agent, "stop": stop, "restart": restart}


class _Fill:
    def __init__(self, generation, selection, history, peers, gate, retire, workspace):
        self.generation, self.selection, self.peers, self.gate = generation, selection, peers, gate
        self.retire, self.workspace = retire, workspace
        self.project = dict(history["projectIdentity"])
        self.captures = history["captures"]
        self.closed, self.can_restart = False, False
        self.handoff, self.namespace, self.stops = None, None, None

    def drain(self, context, *, ended=False):
        # A cached acknowledgement belongs to this worker only. Compare to
        # the selection copied at admission, never to the worker's live dict.
        given = context.published("authority")
        worker = self.peers[0]
        # An ended session's agent is still running: a stuck authority may hold its stop only this long.
        seconds = context.remaining() / 3 if ended else context.remaining()
        if (worker is not self.generation.authority or worker is not given["process"]
                or given["retire"] is not self.retire or seconds <= 0):
            return False
        # A live proof never settles an ended session, nor the other way round.
        proof = self.retire(seconds, ended=True) if ended else self.retire(seconds)
        return (context.remaining() > 0 and type(proof) is dict
                and set(proof) == {"schema", "settled", "binding", "code"}
                and proof["schema"] == (_ENDED if ended else "strict-launcher-authority-retirement/v1")
                and proof["settled"] is True and proof["code"] is None
                and _matches(proof["binding"], self.selection)
                and type(worker.returncode) is int and worker.returncode == 0)

    def close(self):
        if self.namespace is None:
            # A refused reconciliation may already have invalidated this gate.
            self.gate.invalidate()
            return True
        self.closed = self.gate.close_for_stop(self.generation)
        return self.namespace.gate.close() is True and self.closed


class _Reopen:
    def __init__(self, run):
        # Other phases only get the opaque token, never old process controls.
        self.token = object()
        self.selection, self.project, self.captures = run.selection, run.project, run.captures
        self.generation, self.enrollment, self.peers = run.generation, run.generation.enrollment, run.peers

    def matches(self, selection, history, generation, peers):
        return (self.selection == selection and self.project == history["projectIdentity"]
                and self.captures == history["captures"] and generation is not self.generation
                and generation.enrollment is not self.enrollment
                and all(p is not old for p in peers for old in self.peers))
