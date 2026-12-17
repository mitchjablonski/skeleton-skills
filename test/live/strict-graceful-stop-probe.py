#!/usr/bin/python3
"""Opt-in Linux graceful-to-forced namespace stop fixture (#185)."""
import importlib.util
import json
import os
import pathlib
import re
import runpy
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = pathlib.Path(__file__).resolve().parent
GRACE_SECONDS = 0.5
SCRATCH_PREFIX = "strict-graceful-stop-"


def retain_fixture_request(enrollment, request):
    """Disposable private fixture only. No F5 enrollment or rollback claim."""
    store = pathlib.Path(enrollment.stop_directory)
    target = store.with_name(f"{store.name}-{enrollment.generation_sequence}.request")
    pending = target.with_suffix(".pending")
    with os.fdopen(os.open(pending, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as stream:
        stream.write(request)
        stream.flush()
        os.fsync(stream.fileno())
    os.link(pending, target)
    pending.unlink()
    directory = os.open(target.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)
    return target.read_bytes() == request


def load_lifecycle():
    spec = importlib.util.spec_from_file_location(
        "strict_lifecycle_fault", HERE / "strict-lifecycle-fault-probe.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def request_stop(lifecycle, namespace, started, stop_deadline):
    """Request graceful shutdown and escalate within the supervisor's deadline."""
    lifecycle['alive_at_fault'](namespace)
    unproven = lifecycle['Unproven']
    exited = lifecycle['exited']
    pinned = namespace["pinned"]
    member_fds = {member.role: fd for member, fd in pinned.member_handles}
    worker_fd = member_fds["worker"]
    grace_deadline = min(started + GRACE_SECONDS, stop_deadline)
    if time.monotonic() >= grace_deadline:
        raise unproven({"termLate": True})
    signal.pidfd_send_signal(worker_fd, signal.SIGTERM)
    term_sent_at = time.monotonic()
    if term_sent_at >= grace_deadline:
        raise unproven({"termLate": True})

    forced_at = None
    worker_alive_at_grace_end = None
    wrapper_exited = exited(pinned.outer_fd, max(0, grace_deadline - time.monotonic()))
    observed_at = time.monotonic()
    if wrapper_exited:
        if observed_at > grace_deadline:
            raise unproven({"graceObservationLate": True})
    else:
        if observed_at < grace_deadline:
            raise unproven({"graceIncomplete": True})
        worker_alive_at_grace_end = not exited(worker_fd)
        if time.monotonic() >= stop_deadline:
            raise unproven({"forceLate": True})
        try:
            signal.pidfd_send_signal(member_fds["init"], signal.SIGKILL)
        except ProcessLookupError as exc:
            raise unproven({"forceNotConfirmed": True}) from exc
        forced_at = time.monotonic()

    observation = {
        "stopPath": "forced" if forced_at is not None else "graceful",
        "termMs": lifecycle['ms'](term_sent_at - started),
    }
    if forced_at is None:
        try:
            worker_status = lifecycle['read_record_raw'](namespace["workerStatus"], stop_deadline)
        except RuntimeError as exc:
            raise unproven({"workerGracefulExitUnproven": True}) from exc
        if worker_status != b"worker-term\n" or namespace["process"].poll() != 0:
            raise unproven({"workerGracefulExitUnproven": True})
        observation["workerAcknowledgedTerm"] = True
    else:
        observation.update(forceMs=lifecycle['ms'](forced_at - started),
                           workerAliveAtGraceEnd=worker_alive_at_grace_end)
    return observation


def finalization_producer(lifecycle, namespace):
    """Prepare one private writer request for an already verified fixture namespace.

    The host owns the verified namespace and holds admission closed through
    retained capture. The returned callable is single use and opens no transport.
    Its context and generation come from the host enrollment, and its trusted
    capture callback fixes both the stopped stage and its durable capture.
    """
    handoff = runpy.run_path(str(HERE.parents[1] / "lib" / "strict-supervisor-handoff.py"))
    unproven = handoff["StopUnproven"]
    pinned = namespace["pinned"]
    wrapper = namespace["process"]
    if wrapper.pid != pinned.outer_pid:
        raise unproven("finalization-wrapper-unavailable")

    proof = None

    def prove(owned, deadline):
        nonlocal proof
        if owned["pinned"] is not pinned:
            return False
        proof = lifecycle.prove_stopped(owned, deadline, extra=(("wrapper", pinned.outer_fd),))
        return isinstance(proof, lifecycle.NamespaceStopProof)

    def planned(owned, started, deadline):
        return request_stop(vars(lifecycle), owned, started, deadline)["stopPath"]

    gate = handoff["StopHandoff"](lifecycle.stop_namespace, prove, lifecycle.STOP_BOUND)
    gate.own(namespace, wrapper)

    def prepare(context, generation_sequence, retain_capture):
        context_keys = ("projectId", "sessionId", "reviewRoundId")
        if set(context) != set(context_keys) or any(
                type(context[key]) is not str or re.fullmatch("[A-Za-z0-9][A-Za-z0-9._:-]{0,255}", context[key]) is None
                for key in context_keys):
            raise unproven("finalization-context-unavailable")
        if type(generation_sequence) is not int or not 1 <= generation_sequence <= 1_000_000:
            raise unproven("finalization-generation-unavailable")
        expected_context = {key: context[key] for key in context_keys}
        observation = gate.stop_for_finalization(namespace, planned)
        _, request = handoff["prepare_finalization_request"](
            expected_context, generation_sequence, observation, proof,
            lambda: gate.bind_finalization_capture(namespace, observation, retain_capture))
        return request

    return prepare


def bounded_stop(lifecycle, namespace, *, expire_before_proof=False):
    """Return observations only after exact stop proof within one total bound."""
    started = time.monotonic()
    stop_deadline = started + lifecycle.STOP_BOUND
    observation = request_stop(vars(lifecycle), namespace, started, stop_deadline)
    try:
        namespace["process"].wait(timeout=max(0, stop_deadline - time.monotonic()))
    except subprocess.TimeoutExpired as exc:
        raise lifecycle.Unproven({"wrapperWaitTimedOut": True}) from exc
    if expire_before_proof:
        # Exercise the same proof gate after the exact wrapper has exited.
        time.sleep(max(0, stop_deadline - time.monotonic()))
    lifecycle.prove_stopped(namespace, stop_deadline, extra=[("bwrap", namespace["outerFd"])])
    stopped_at = time.monotonic()
    if stopped_at > stop_deadline:
        raise lifecycle.Unproven({"late": True})
    observation.update(stopMs=lifecycle.ms(stopped_at - started), wrapperReaped=True, namespaceEmpty=True)
    return observation


def main():
    result = {"ok": False, "strictState": "unverified", "code": "unsupported"}
    exit_code = 2
    root = run = None
    lifecycle = load_lifecycle()

    def wall(signum, frame):
        raise RuntimeError("wall bound")

    try:
        args = sys.argv[1:]
        assert args in ([], ["--inject-expired-deadline"])
        assert not sys.flags.optimize and sys.platform.startswith("linux")
        assert pathlib.Path(sys.executable).resolve() == pathlib.Path("/usr/bin/python3").resolve()
        assert pathlib.Path("/usr/bin/bwrap").is_file() and lifecycle.HELPER.is_file()
        assert hasattr(os, "pidfd_open") and hasattr(signal, "pidfd_send_signal")
        root = pathlib.Path(tempfile.mkdtemp(prefix=SCRATCH_PREFIX)).resolve()
        run = lifecycle.Run(root)
        signal.signal(signal.SIGALRM, wall)
        signal.alarm(lifecycle.WALL_SECONDS)

        namespace = lifecycle.start_namespace(run, "cooperative", stop_mode="cooperative")
        exit_code = 1
        result["code"] = "fixture-failed"
        cooperative = bounded_stop(lifecycle, namespace, expire_before_proof=bool(args))
        if args:
            raise RuntimeError("expired proof returned a receipt")
        assert cooperative["stopPath"] == "graceful"
        namespace = lifecycle.start_namespace(run, "stubborn", stop_mode="stubborn")
        stubborn = bounded_stop(lifecycle, namespace)
        assert stubborn["stopPath"] == "forced" and stubborn["workerAliveAtGraceEnd"]
        result.update(ok=True, code="graceful-stop-fixture-passed", cooperative=cooperative,
                      stubborn=stubborn, graceMs=lifecycle.ms(GRACE_SECONDS),
                      stopBoundMs=lifecycle.ms(lifecycle.STOP_BOUND))
        exit_code = 0
    except lifecycle.Unproven as exc:
        exit_code = 1
        result.update(code="stop-unproven", stopUnproven=exc.args[0])
    except (AssertionError, OSError, ValueError, TypeError, RuntimeError, KeyError,
            subprocess.SubprocessError):
        if run is not None and run.recorded:
            exit_code = 1
            result["code"] = "fixture-failed"
    finally:
        if run is not None:
            signal.alarm(0)
            if not lifecycle.cleanup_run(run):
                exit_code = 1
                result["cleanupFailed"] = True
                if result["code"] != "stop-unproven":
                    result["code"] = "cleanup-failed"
        if root is not None and exit_code != 1:
            try:
                assert root.parent == pathlib.Path(tempfile.gettempdir()).resolve()
                assert root.name.startswith(SCRATCH_PREFIX) and not root.is_symlink()
                shutil.rmtree(root)
            except (OSError, AssertionError):
                exit_code = 1
                result.update(code="cleanup-failed", cleanupFailed=True)
        if exit_code == 1:
            result["ok"] = False
            if root is not None and root.exists():
                result["retainedScratch"] = str(root)
        print(json.dumps(result, sort_keys=True))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
