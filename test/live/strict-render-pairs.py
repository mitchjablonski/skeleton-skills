"""Opt-in X8 diagnostic. Measure the synthetic 32-file page on a single CPU."""
import argparse
from collections import Counter
import json
import math
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import threading
import time

FIXTURE = Path(__file__).with_name("strict-render-gap.mjs")
LIMIT = 4096
CONDITIONS = ("idle", "load")
CLEANUP_ERRORS = ("cleanup-failed", "cleanup-unproven")


def decode(raw, exit_code, pin):
    """Never forward child output, even if it is valid JSON."""
    if len(raw) > LIMIT:
        return {"code": "invalid-output"}
    try:
        row = json.loads(raw.decode("utf-8"))
    except (ValueError, RecursionError):
        return {"code": "invalid-output"}
    if not isinstance(row, dict) or row.get("strictState") != "unverified":
        return {"code": "invalid-output"}
    if row.get("ok") is False:
        code = row.get("code")
        if ((exit_code == 2 and code in ("unsupported", "chrome-pin-mismatch")) or
                (exit_code == 1 and code in ("incomplete-view", "interrupted", "cleanup-failed", "fixture-failed"))):
            return {"code": code}
        return {"code": "invalid-output"}
    ms = row.get("servedToDomObservedMs")
    if (exit_code != 0 or row.get("ok") is not True or row.get("code") != "headless-dom-observed"
            or row.get("files") != 32 or row.get("lines") != 2048 or row.get("bytes") != 131040
            or row.get("freshProfile") is not True or row.get("sandbox") is not True
            or row.get("chromeSha256") != pin or type(ms) not in (int, float) or not 0 <= ms < 15000
            or not re.fullmatch(r"v22\.\d+\.\d+", str(row.get("node")))
            or not re.fullmatch(r"Chrome/\d+\.\d+\.\d+\.\d+", str(row.get("browser")))):
        return {"code": "invalid-output"}
    return {"code": "observed", "ms": ms, "node": row["node"], "browser": row["browser"]}


def spin(ready, stop):
    ready.set()
    while not stop.is_set():
        pass


def shutdown(child):
    child.terminate()
    try:
        child.wait(timeout=80)
    except subprocess.TimeoutExpired:
        # start_new_session makes this child the leader of its own group.
        # It has not been reaped, so its PID cannot have been reused.
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()
        return False
    return True


def run_child(node, pin, home, cancelled):
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": home, "TMPDIR": home}
    command = [node, str(FIXTURE), "--chrome-sha256", pin, "--files", "32"]
    with subprocess.Popen(command, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, start_new_session=True) as child:
        # A valid single result fits in one Linux pipe page. Drain only a
        # bounded prefix, without waiting for EOF from inherited handles.
        deadline = time.monotonic() + 70
        reason = None
        try:
            os.set_blocking(child.stdout.fileno(), False)
            raw = bytearray()
            while True:
                done = child.poll() is not None
                raw.extend(child.stdout.read(LIMIT + 1 - len(raw)) or b"")
                if len(raw) > LIMIT:
                    reason = "invalid-output"
                    break
                if cancelled() or time.monotonic() >= deadline:
                    reason = "interrupted" if cancelled() else "timeout"
                    break
                if done:
                    break
                time.sleep(0.05)
        finally:
            if child.poll() is None and not shutdown(child):
                reason = "cleanup-unproven"
        raw.extend(child.stdout.read(LIMIT + 1 - len(raw)) or b"")
        result = decode(raw, child.returncode, pin)
        if reason and result["code"] not in CLEANUP_ERRORS:
            result = {"code": reason}
        if any(Path(home).glob("skel-*")) or child.returncode < 0:
            result = {"code": "cleanup-unproven"}
        return dict(result, exitCode=child.returncode)


def sample(node, pin, mode, cancelled):
    ready, stop = threading.Event(), threading.Event()
    worker = threading.Thread(target=spin, args=(ready, stop), daemon=True)
    try:
        # Chrome's profile sockets need short paths. A nested caller TMPDIR
        # can exhaust the Unix socket name limit even with a fresh profile.
        with tempfile.TemporaryDirectory(dir="/tmp", prefix="skel-pair-") as home:
            if mode == "load":
                worker.start()
                if not ready.wait(5):
                    return {"code": "load-failed"}
            if cancelled():
                return {"code": "interrupted"}
            result = run_child(node, pin, home, cancelled)
            if mode == "load" and not worker.is_alive() and result["code"] not in CLEANUP_ERRORS:
                result = {"code": "load-failed"}
    except (OSError, RuntimeError):
        result = {"code": "runner-failed"}
    finally:
        stop.set()
        if worker.ident is not None:
            worker.join(timeout=5)
    return {"code": "load-failed"} if worker.is_alive() and result["code"] not in CLEANUP_ERRORS else result


def distribution(values):
    result = {"n": len(values), "median": statistics.median(values), "max": max(values)}
    if len(values) >= 30:
        result["p95"] = sorted(values)[math.ceil(.95 * len(values)) - 1]
    return result


def collect(count, measure, emit, cancelled):
    outcomes = {mode: Counter() for mode in CONDITIONS}
    matched = []
    runtime = None
    stopped = None
    attempted = 0
    for i in range(count):
        pair = {}
        for mode in CONDITIONS if i % 2 == 0 else reversed(CONDITIONS):
            if cancelled():
                stopped = "interrupted"
                break
            result = measure(mode)
            attempted = i + 1
            if result["code"] == "observed":
                runtime = runtime or (result["node"], result["browser"])
                if runtime != (result["node"], result["browser"]):
                    result = {"code": "runtime-changed", "exitCode": result["exitCode"]}
            if cancelled() and result["code"] not in CLEANUP_ERRORS:
                result = {"code": "interrupted", "exitCode": result.get("exitCode")}
            outcomes[mode][result["code"]] += 1
            emit({"type": "sample", "pair": i + 1, "condition": mode, **result})
            if result["code"] == "observed":
                pair[mode] = result["ms"]
            elif result["code"] != "incomplete-view":
                stopped = result["code"]
                break
        if stopped:
            break
        if len(pair) == 2:
            matched.append(pair)
    summary = {"type": "summary", "requestedPairs": count, "attemptedPairs": attempted,
               "healthyPairs": len(matched), "excludedPairs": attempted - len(matched),
               "outcomes": outcomes, "stopped": stopped}
    if matched:
        summary["ms"] = {mode: distribution([p[mode] for p in matched]) for mode in CONDITIONS}
        summary["ms"]["delta"] = distribution([p["load"] - p["idle"] for p in matched])
    emit(summary)
    return 0 if len(matched) == count else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--cpu", type=int, required=True)
    parser.add_argument("--pairs", type=int, required=True)
    parser.add_argument("--chrome-sha256", required=True)
    parser.add_argument("--revision", required=True, help="Operator-supplied source revision")
    args = parser.parse_args()
    node = shutil.which("node")
    if (sys.platform != "linux" or os.getuid() == 0 or not node or not 1 <= args.pairs <= 30
            or not re.fullmatch("[0-9a-f]{64}", args.chrome_sha256)
            or not re.fullmatch("[0-9a-f]{40}", args.revision)
            or args.cpu not in os.sched_getaffinity(0)):
        parser.error("requires non-root Linux, Node, allowed CPU, 1-30 pairs, revision and Chrome pin")
    interrupted = False

    def cancel(*_):
        nonlocal interrupted
        interrupted = True

    def emit(row):
        print(json.dumps({"strictState": "unverified", **row}, allow_nan=False), flush=True)

    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, cancel)
    os.sched_setaffinity(0, {args.cpu})
    emit({"type": "context", "declaredRevision": args.revision, "chromeSha256": args.chrome_sha256,
          "files": 32, "cpu": args.cpu, "pairs": args.pairs, "kernel": platform.release(),
          "load": "one Python busy thread", "python": platform.python_version()})
    return collect(args.pairs, lambda mode: sample(node, args.chrome_sha256, mode, lambda: interrupted),
                   emit, lambda: interrupted)


if __name__ == "__main__":
    sys.exit(main())
