"""Opt-in host-only Python producer for the cross-language finalization test."""
import json
from pathlib import Path
import runpy
import signal
import subprocess
import sys


def main():
    node, capture_script, root, stage_arg, capture_directory, raw_context, mode = sys.argv[1:]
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
        prepare = fixture["finalization_producer"](lifecycle, namespace)

        def retain_capture(owned):
            assert owned is namespace and owned["process"].returncode is not None
            result = subprocess.run([node, "--input-type=module", "--eval", capture_script,
                                     stage_arg, capture_directory],
                                    stdout=subprocess.PIPE, check=True, timeout=5, env={})
            return result.stdout.decode("ascii")

        request = prepare(json.loads(raw_context), 1, retain_capture)
    finally:
        signal.alarm(0)
        if not lifecycle.cleanup_run(run):
            raise RuntimeError("producer fixture cleanup unproven")
    sys.stdout.buffer.write(request)


if __name__ == "__main__":
    main()
