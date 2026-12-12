"""Offline contract checks. No real browser, load generator or signals."""
import importlib.util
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
        for change in [{"chromeSha256": "b" * 64}, {"node": "v20.0.0"}, {"files": 1},
                       {"bytes": 0}, {"lines": 64}, {"freshProfile": False}, {"sandbox": False},
                       {"strictState": "verified"}, {"browser": "private/path"}]:
            self.assertEqual(decode({**row, **change}), {"code": "invalid-output"})
        del row["servedToDomObservedMs"]
        self.assertEqual(decode(row), {"code": "invalid-output"})
        for value in [True, "1", None, float("inf"), float("nan"), -1, 15000]:
            self.assertEqual(decode(dict(row, servedToDomObservedMs=value)), {"code": "invalid-output"})
        for raw in [b"[]", b"{", b"\xff", b" " * 4097]:
            self.assertEqual(pairs.decode(raw, 0, PIN), {"code": "invalid-output"})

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
