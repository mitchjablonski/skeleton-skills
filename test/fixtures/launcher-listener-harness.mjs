// Shared offline harness, without test registration.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const ROOT=fileURLToPath(new URL('../..',import.meta.url));
export const prelude = (chosen) => String.raw`
import json, os, runpy, signal, subprocess, sys, threading, time, traceback
m = runpy.run_path("lib/strict-launcher.py")
a = runpy.run_path("lib/strict-launcher-listener.py")
chosen = json.loads(${JSON.stringify(JSON.stringify(chosen))})
second = chosen.pop("second")
def fresh():
    """A new update pipe. The phase closes its read end, so each launch needs one."""
    global commits
    read, commits = os.pipe()
    chosen["updates"] = os.fdopen(read, "rb", buffering=0)
fresh()
def commit(state):
    os.write(commits, json.dumps(state).encode() + b"\n")
generation = chosen["generation"] = object()
Report = runpy.run_path("lib/strict-protected-generation.py")["Report"]
seen = {**{k: chosen["state"][k] for k in ("phase", "revision", "reviewVersion", "captureVersion")}, "admissions": "live"}
def report(origin=generation, requested_at=1, sequence=-1, **changes):
    return Report(origin, {**seen, **changes}, sequence=sequence, requested_at=requested_at)
page = {**chosen["state"], "phase": "scaffold", "pendingNotes": True}
del page["revision"]
pids, started = [], a["_start"]
def start(*args):
    child = started(*args)
    pids.append(child.pid)
    return child
a["make_adapter"].__globals__["_start"] = start
def ok(c):
    return {"phase": c.phase, "ok": True}
def stop_here(c):
    return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
def shown(adapter):  # The launcher hides details, and a failing test needs them.
    def call(c):
        try:
            return adapter(c)
        except Exception:
            traceback.print_exc()
            raise
    return call
def launch(browser=ok, listener=None, deadlines=None, published=report(), **changes):
    def readiness(c):
        c.publish(published)
        return ok(c)
    adapter = listener or a["make_adapter"](lambda c: {**chosen, **changes})
    steps = {**{p: ok for p in m["PHASES"]}, "readiness": readiness, "listener": adapter, "browser": shown(browser), "agent": stop_here}
    try:
        return m["rehearse_launcher"](steps, deadlines)
    finally:
        if chosen["updates"].closed:
            os.close(commits)
            fresh()
def check(refusal, phase, code, cleanup="stopped"):
    assert refusal == {"version": 1, "strictState": "unverified", "phase": phase, "code": code, "cleanup": cleanup}, refusal
def gone():
    for pid in pids:
        assert not os.path.exists("/proc/%d" % pid), "a listener was left behind"
def ended(process):
    """Wait for its exit without reaping it: only the phase's own check may do that."""
    until = time.monotonic() + 5
    while (info := os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT)) is None:
        assert time.monotonic() < until, "still running"
        time.sleep(0.01)
    return info.si_status if info.si_code == os.CLD_EXITED else -info.si_status
${tabHelpers}
`;
export const tabHelpers = String.raw`
import http.client
def http_call(port, method, path, body=None, **headers):
    c = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    c.request(method, path, body, {"Sec-Fetch-Site": "same-origin", **{k.replace("_", "-"): v for k, v in headers.items()}})
    r = c.getresponse()
    data = json.loads(r.read())
    c.close()
    return r.status, data
def bind(url):
    origin, nonce = url.split("/#n=")
    port = int(origin.rsplit(":", 1)[1])
    return http_call(port, "POST", "/api/bind", json.dumps({"nonce": nonce}), Origin=origin, Content_Type="application/json")
def view(port, tab):
    return http_call(port, "GET", "/api/view", x_skel_tab=tab, x_skel_req="R" * 43)
`;
export const args = (chosen, code) => ["-I", "-S", "-B", "-c", `${prelude(chosen)}\n${code}`];
export const python = (chosen, code) => {
  const result = spawnSync("/usr/bin/python3", args(chosen, `${code}\ngone()\nprint("done")`),
    { cwd: ROOT, encoding: "utf8", env: {}, timeout: 60_000, killSignal: "SIGKILL" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "done\n");
};
