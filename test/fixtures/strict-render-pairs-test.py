"""Offline contract checks. No real browser, load generator or signals."""
import importlib.util
import io
import json
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location(
    "pairs", Path(__file__).resolve().parents[1] / "live" / "strict-render-pairs.py")
pairs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pairs)
PIN = "a" * 64
RUNTIME = {"node": "v22.23.2", "browser": "Chrome/143.0.7499.192"}


def observed(ms):
    return {**RUNTIME, "ms": ms, "code": "observed", "exitCode": 0}


class Collector(unittest.TestCase):
    def test_child_reply(self):
        row = dict(RUNTIME, files=32, lines=2048, bytes=131040, strictState="unverified",
                   chromeSha256=PIN, ok=True, code="headless-dom-observed",
                   freshProfile=True, sandbox=True, servedToDomObservedMs=2.5)
        decode = lambda value: pairs.decode(json.dumps(value).encode(), 0, PIN)
        self.assertEqual(decode(row), {**RUNTIME, "ms": 2.5, "code": "observed"})
        padded = json.dumps(row).encode().ljust(4096)
        self.assertEqual(pairs.decode(padded, 0, PIN), decode(row))
        self.assertEqual(pairs.decode(padded + b" ", 0, PIN), {"code": "invalid-output"})
        for status in [-9, 1, 2]:
            self.assertEqual(pairs.decode(padded, status, PIN), {"code": "invalid-output"})
        for change in [{"chromeSha256": "b" * 64}, {"node": "v20.0.0"}, {"files": 1},
                       {"bytes": 0}, {"lines": 64}, {"freshProfile": False}, {"sandbox": False},
                       {"strictState": "verified"}, {"browser": "private/path"}]:
            self.assertEqual(decode({**row, **change}), {"code": "invalid-output"})
        del row["servedToDomObservedMs"]
        self.assertEqual(decode(row), {"code": "invalid-output"})
        for value in [True, "1", None, float("inf"), float("nan"), -1, 15000]:
            self.assertEqual(decode(dict(row, servedToDomObservedMs=value)), {"code": "invalid-output"})
        for raw in [b"[]", b"{", b"\xff"]:
            self.assertEqual(pairs.decode(raw, 0, PIN), {"code": "invalid-output"})

    def test_failure_code_must_match_exit_status(self):
        allowed = {1: ("incomplete-view", "interrupted", "cleanup-failed", "fixture-failed"),
                   2: ("unsupported", "chrome-pin-mismatch")}
        for code in (*allowed[1], *allowed[2], "unexpected"):
            raw = json.dumps(dict(ok=False, strictState="unverified", code=code)).encode()
            for status in [-9, 0, 1, 2, 3]:
                with self.subTest(code=code, status=status):
                    expected = code if code in allowed.get(status, ()) else "invalid-output"
                    self.assertEqual(pairs.decode(raw, status, PIN), {"code": expected})

    def test_idle_starts_no_worker(self):
        with patch.object(pairs.threading, "Thread") as thread, \
                patch.object(pairs, "run_child", return_value=observed(2)) as run:
            thread.return_value.ident = None
            thread.return_value.is_alive.return_value = False
            # A mistaken start must fail immediately, without waiting for ready.
            thread.return_value.start.side_effect = AssertionError("load during idle")
            self.assertEqual(pairs.sample("node", PIN, "idle", lambda: False), observed(2))
            run.assert_called_once()
            thread.return_value.start.assert_not_called()

    def test_argument_bounds_before_signals_affinity_or_sampling(self):
        valid = {"cpu": "3", "pairs": "30", "chrome-sha256": PIN, "revision": "b" * 40}

        def main(**changes):
            argv = ["pairs"]
            for key, value in {**valid, **changes}.items():
                argv.extend(["--" + key, value])
            with patch.object(pairs.sys, "argv", argv):
                return pairs.main()

        with patch.object(pairs.os, "getuid", return_value=1000), \
                patch.object(pairs.shutil, "which", return_value="/bin/node"), \
                patch.object(pairs.os, "sched_getaffinity", return_value={3}), \
                patch.object(pairs.os, "sched_setaffinity") as bind, \
                patch.object(pairs.signal, "signal") as install, \
                patch.object(pairs, "collect", return_value=0) as collect, \
                patch.object(pairs.sys, "stderr", io.StringIO()), \
                patch.object(pairs.sys, "stdout", io.StringIO()):
            for key, values in {"cpu": ["0", "4"], "pairs": ["0", "31"],
                                "chrome-sha256": [PIN[:-1], PIN + "0", "g" * 64],
                                "revision": ["b" * 39, "b" * 41, "g" * 40]}.items():
                for value in values:
                    with self.subTest(key=key, value=value):
                        with self.assertRaises(SystemExit) as exc:
                            main(**{key: value})
                        self.assertEqual(exc.exception.code, 2)
            bind.assert_not_called()
            install.assert_not_called()
            collect.assert_not_called()
            for count in [1, 30]:
                self.assertEqual(main(pairs=str(count)), 0)
                bind.assert_called_with(0, {3})
                self.assertEqual(collect.call_args.args[0], count)

    def test_child_isolation_deadline_and_leftover_profile(self):
        with pairs.tempfile.TemporaryDirectory() as home, \
                patch.object(pairs.subprocess, "Popen") as launch, \
                patch.object(pairs.os, "set_blocking"), patch.object(pairs.time, "sleep") as sleep, \
                patch.object(pairs.time, "monotonic", side_effect=[100, 169.9, 170, 200, 201]):
            child = launch.return_value.__enter__.return_value
            child.stdout.read.return_value = b""
            child.poll.side_effect = [None, None, None, 1, 1]
            child.returncode = 1
            result = pairs.run_child("node", PIN, home, lambda: False)
            self.assertEqual(result["code"], "timeout")
            sleep.assert_called_once()
            child.terminate.assert_called_once()
            options = launch.call_args.kwargs
            self.assertIs(options["start_new_session"], True)
            self.assertEqual(options["env"], {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8",
                                             "HOME": home, "TMPDIR": home})
            Path(home, "skel-profile").mkdir()
            self.assertEqual(pairs.run_child("node", PIN, home, lambda: False)["code"], "cleanup-unproven")

    def test_cancellation_reaps_child_and_stops_load(self):
        with patch.object(pairs.threading, "Thread") as thread, \
                patch.object(pairs.subprocess, "Popen") as launch, \
                patch.object(pairs.os, "set_blocking"):
            worker = thread.return_value
            worker.start.side_effect = lambda: thread.call_args.kwargs["args"][0].set()
            worker.is_alive.side_effect = [True, False]
            child = launch.return_value.__enter__.return_value
            child.poll.side_effect = [None, None, 1, 1]
            child.stdout.read.return_value = b""
            child.returncode = 1
            # Cancel only once the child is running.
            result = pairs.sample("node", PIN, "load", lambda: launch.called)
            self.assertEqual(result["code"], "interrupted")
            child.terminate.assert_called_once()
            child.wait.assert_called_once()
            self.assertTrue(thread.call_args.kwargs["args"][1].is_set())
            worker.join.assert_called_once()

    def test_order_and_exclusions(self):
        results = iter([observed(5), observed(3), {"code": "incomplete-view"}, observed(500),
                        observed(10), observed(20)])
        rows = []
        self.assertEqual(pairs.collect(3, lambda _: next(results), rows.append, lambda: False), 1)
        summary = rows.pop()
        self.assertEqual([r["condition"] for r in rows], ["idle", "load", "load", "idle", "idle", "load"])
        self.assertEqual(summary["healthyPairs"], 2)
        self.assertEqual(summary["excludedPairs"], 1)
        self.assertEqual(summary["outcomes"]["load"]["incomplete-view"], 1)
        self.assertEqual(summary["ms"]["idle"]["max"], 10)
        self.assertEqual(summary["ms"]["delta"], {"n": 2, "median": 4, "max": 10})

    def test_quantiles_and_paired_differences(self):
        data = iter([1, 4, 10, 2, 100, 101])
        rows = []
        self.assertEqual(pairs.collect(3, lambda _: observed(next(data)), rows.append, lambda: False), 0)
        # Deltas 3, 8, 1 have median 3. Subtracting the two medians gives 8.
        self.assertEqual(rows[-1]["ms"]["delta"], {"n": 3, "median": 3, "max": 8})
        self.assertEqual(pairs.distribution(list(range(30)))["p95"], 28)
        self.assertNotIn("p95", pairs.distribution(list(range(29))))
        self.assertEqual(pairs.distribution([-2, -1, 7, 10])["median"], 3)

    def test_first_failure_and_interrupted_pair(self):
        rows, measure = [], Mock(side_effect=AssertionError("sample after cancellation"))
        self.assertEqual(pairs.collect(2, measure, rows.append, lambda: True), 1)
        self.assertEqual(rows[-1]["attemptedPairs"], 0)
        self.assertEqual(rows[-1]["stopped"], "interrupted")
        for fault in ["fixture-failed", "load-failed", "cleanup-failed", "cleanup-unproven", "timeout"]:
            rows = []
            self.assertEqual(pairs.collect(2, lambda _: {"code": fault}, rows.append, lambda: False), 1)
            self.assertEqual(rows[-1]["stopped"], fault)
            self.assertEqual(rows[-1]["attemptedPairs"], 1)
            self.assertNotIn("ms", rows[-1])
        rows = []
        pairs.collect(2, lambda _: observed(1), rows.append, lambda: bool(rows))
        self.assertEqual(rows[-1]["stopped"], "interrupted")
        self.assertEqual(rows[-1]["excludedPairs"], 1)
        self.assertNotIn("ms", rows[-1])

    def test_runtime_change_and_no_healthy_pairs(self):
        replies = iter([observed(1), dict(observed(2), node="v22.23.3")])
        rows = []
        self.assertEqual(pairs.collect(1, lambda _: next(replies), rows.append, lambda: False), 1)
        self.assertEqual(rows[-1]["stopped"], "runtime-changed")
        self.assertNotIn("ms", rows[-1])
        rows.clear()
        self.assertEqual(pairs.collect(2, lambda _: {"code": "incomplete-view"}, rows.append, lambda: False), 1)
        self.assertEqual(rows[-1]["excludedPairs"], 2)
        self.assertNotIn("ms", rows[-1])

    def test_cleanup_precedes_cancellation_and_load_loss(self):
        for code in pairs.CLEANUP_ERRORS:
            polls = iter([False, True])
            rows = []
            pairs.collect(1, lambda _: {"code": code}, rows.append, lambda: next(polls))
            self.assertEqual(rows[-1]["stopped"], code)
            with patch.object(pairs.threading, "Thread") as thread, \
                    patch.object(pairs, "run_child", return_value={"code": code}):
                thread.return_value.start.side_effect = lambda: thread.call_args.kwargs["args"][0].set()
                thread.return_value.is_alive.return_value = False
                self.assertEqual(pairs.sample("node", PIN, "load", lambda: False)["code"], code)
                thread.return_value.join.assert_called_once()

    def test_hard_timeout_only_targets_the_owned_group(self):
        child = Mock(pid=222)
        with patch.object(pairs.os, "killpg") as kill:
            self.assertTrue(pairs.shutdown(child))
            child.terminate.assert_called_once()
            kill.assert_not_called()
            child.wait.side_effect = [pairs.subprocess.TimeoutExpired("node", 80), 0]
            self.assertFalse(pairs.shutdown(child))
            kill.assert_called_once_with(222, pairs.signal.SIGKILL)
            child.wait.assert_called_with()


if __name__ == "__main__":
    unittest.main()
