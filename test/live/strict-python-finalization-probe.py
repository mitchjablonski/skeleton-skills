"""Opt-in host-only Python producer for the cross-language finalization test."""
import json
from pathlib import Path
import runpy
import signal
import subprocess
import sys
from types import SimpleNamespace


def record_with_supervisor(fixture, lifecycle, namespace, node, capture, context, stop_directory):
    lib = Path(__file__).resolve().parents[2] / "lib"
    handoff = runpy.run_path(str(lib / "strict-supervisor-handoff.py"))
    admission_type = runpy.run_path(str(lib / "strict-launch-admission.py"))["LaunchAdmission"]
    enrollment = handoff["FinalizationEnrollment"](
        node, stop_directory, context["projectId"], context["sessionId"], context["reviewRoundId"], 1)
    generation = SimpleNamespace(enrollment=enrollment, reconcile_history=lambda candidate: candidate is enrollment)
    admission = admission_type(generation, {
        "phase": "fill", "revision": 1, "reviewVersion": "a" * 64, "captureVersion": "b" * 64,
        "admissions": "live",
    }, lambda _: True)
    supervisor = handoff["StopHandoff"](lifecycle.stop_namespace, lambda *_: False, lifecycle.STOP_BOUND)
    supervisor.own(namespace, namespace["process"], finalization=enrollment)
    pinned = namespace["pinned"]

    def proof(owned, deadline):
        assert owned is namespace and owned["pinned"] is pinned
        observed = lifecycle.prove_stopped(owned, deadline, extra=(("wrapper", pinned.outer_fd),))
        member_type = handoff["FinalizationMember"]
        return handoff["FinalizationProof"](
            owned, *observed[:5], tuple(member_type(*member) for member in observed.exited_members))

    def close_admissions(owned):
        assert owned is namespace
        return admission.close_for_finalization(generation)

    def request_stop(owned, started, deadline):
        assert not admission.close_for_finalization(generation)
        return fixture["request_stop"](vars(lifecycle), owned, started, deadline)["stopPath"]

    reply = supervisor.record_finalization(namespace, close_admissions=close_admissions,
                                           request_stop=request_stop, prove_stopped=proof, retain_capture=capture,
                                           retain_request=fixture["retain_fixture_request"])
    return json.dumps(reply, separators=(",", ":")).encode("ascii")


def main():
    node, capture_script, root, stage_arg, capture_directory, raw_context, mode, *writer = sys.argv[1:]
    assert not sys.flags.optimize and sys.platform.startswith("linux")
    fixture = runpy.run_path(str(Path(__file__).with_name("strict-graceful-stop-probe.py")))
    lifecycle = fixture["load_lifecycle"]()
    run = lifecycle.Run(Path(root))

    def deadline(_signum, _frame):
        raise RuntimeError("producer fixture deadline")

    signal.signal(signal.SIGALRM, deadline)
    signal.alarm(15)
    try:
        namespace = lifecycle.start_namespace(run, "producer", stage=Path(stage_arg), stop_mode=mode)
        def retain_capture(owned):
            assert owned is namespace and owned["process"].returncode is not None
            result = subprocess.run([node, "--input-type=module", "--eval", capture_script,
                                     stage_arg, capture_directory],
                                    stdout=subprocess.PIPE, check=True, timeout=5, env={})
            return result.stdout.decode("ascii")

        context = json.loads(raw_context)
        if writer:
            output = record_with_supervisor(fixture, lifecycle, namespace, node, retain_capture, context, *writer)
        else:
            prepare = fixture["finalization_producer"](lifecycle, namespace)
            output = prepare(context, 1, retain_capture)
    finally:
        signal.alarm(0)
        if not lifecycle.cleanup_run(run):
            raise RuntimeError("producer fixture cleanup unproven")
    sys.stdout.buffer.write(output)


if __name__ == "__main__":
    main()
