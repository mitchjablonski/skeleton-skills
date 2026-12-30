// The interactive census in strict-lifecycle-fault-probe.py (#270), with the
// /proc reads stubbed. No namespace is started and no process is signalled.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const probe = fileURLToPath(new URL("./live/strict-lifecycle-fault-probe.py", import.meta.url));

test("the endpoint probes count a process whose name isn't UTF-8", { skip: process.platform !== "linux" }, () => {
  const script = String.raw`
import runpy, subprocess, sys
NAMED = "import ctypes, time; ctypes.CDLL(None).prctl(15, b'\\xff\\xfe', 0, 0, 0); print(flush=True); time.sleep(30)"
named = subprocess.Popen(["/usr/bin/python3", "-c", NAMED], stdout=subprocess.PIPE, start_new_session=True)
try:
    named.stdout.readline()
    with open("/proc/%d/comm" % named.pid, "rb") as source:
        assert source.read().startswith(b"\xff\xfe")
    for probe in sys.argv[1:]:
        assert runpy.run_path(probe)["session_pids"](named.pid) == [named.pid], probe
finally:
    named.kill()
    named.wait()
`;
  const probes = ["browser", "firefox"].map((name) =>
    fileURLToPath(new URL(`./live/strict-${name}-endpoint-probe.py`, import.meta.url)));
  const child = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", script, ...probes], { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr);
});

test("the owned namespace scan excludes unreadable proc-root peers and refuses ambiguity", { skip: process.platform !== "linux" }, () => {
  const script = String.raw`
import io, json, os, runpy, sys
probe = runpy.run_path(sys.argv[1], run_name="census_diagnostic_test")
read_namespace, unproven = probe["ns_of"], probe["Unproven"]
me = os.getpid()
def no_link(*args, **kwargs):
    raise PermissionError()
def no_status(pid):
    raise PermissionError()
def observe(*, scanning_owned_child=False):
    try:
        return read_namespace(me, 0, scanning_owned_child=scanning_owned_child)
    except unproven as error:
        return error.args[0]

os.readlink = no_link
os.getpid = lambda: me + 1
scope = read_namespace.__globals__
parse = probe["observed_nspid"]
def read_status(contents):
    scope["open"] = lambda *args: io.BytesIO(contents)
    return parse(me)
row = b"NSpid:\t%d\n" % me
parsed = {
    "valid": read_status(row) == [me],
    "duplicate": read_status(row + row) is None,
    "incomplete": read_status(row.rstrip(b"\n")) is None,
}
del scope["open"]
scope["nspid_of"] = lambda pid: [pid]
direct = observe()
outside = observe(scanning_owned_child=True)
scope["nspid_of"] = lambda pid: [pid, 1] if pid == me else [pid]
nested = observe(scanning_owned_child=True)
scope["nspid_of"] = lambda pid: [pid, 1] if pid != me else [pid]
nested_observer = observe(scanning_owned_child=True)
scope["nspid_of"] = lambda pid: [pid + 1] if pid == me else [pid]
malformed = observe(scanning_owned_child=True)
scope["nspid_of"] = no_status
unreadable = observe(scanning_owned_child=True)
print(json.dumps({"parsed": parsed, "direct": direct, "outside": outside, "nested": nested,
                  "nestedObserver": nested_observer, "malformed": malformed, "unreadable": unreadable}))
`;
  const child = spawnSync("/usr/bin/python3", ["-I", "-c", script, probe], { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr);
  const { parsed, direct, outside, nested, nestedObserver, malformed, unreadable } = JSON.parse(child.stdout);
  assert.deepEqual(parsed, { valid: true, duplicate: true, incomplete: true });
  assert.equal(outside, null);
  assert.deepEqual(direct, { inaccessible: 1, observerPidDepth: 1, unreadablePidDepth: 1 });
  assert.deepEqual(nested, { inaccessible: 1, observerPidDepth: 1, unreadablePidDepth: 2 });
  assert.deepEqual(nestedObserver, { inaccessible: 1, observerPidDepth: 2, unreadablePidDepth: 1 });
  assert.deepEqual(malformed, { inaccessible: 1, observerPidDepth: 1, unreadablePidDepth: null });
  assert.deepEqual(unreadable, { inaccessible: 1, observerPidDepth: null, unreadablePidDepth: null });
});

const script = String.raw`
import json, os, runpy, subprocess, sys
probe = runpy.run_path(sys.argv[1], run_name="census_test")
census, identity_of = probe["interactive_census"], probe["namespace_identity"]
NS, WORKER, INIT = "pid:[1]", 10, 2
RECORDED = [INIT, WORKER, 11, 12]

def run(passes):
    """passes: one {pid: (ppid, start), None or "gone"} per pass, over the members."""
    members = {INIT: (1, 1), WORKER: (INIT, 5), 11: (WORKER, 6), 12: (WORKER, 6)}
    state = {"pass": 0, "rescans": 0}
    def table():
        return {**members, **passes[min(state["pass"], len(passes) - 1)]}
    def identity(pid, ns):
        assert ns in (NS, None)
        found = table().get(pid)
        if found == "hidden":  # alive in the namespace, started after the scan
            return (INIT, 9)
        if found == "racing":  # alive in another namespace, though its link read inside
            return (999, 9) if ns is None else None
        if isinstance(found, list):  # ["outside", ppid, start]: alive in another namespace
            return tuple(found[1:]) if ns is None else None
        return None if found == "gone" else found
    def namespace(pid):
        found = table().get(pid)
        if pid == 998:
            return "unreadable"
        if pid == 999 or isinstance(found, list):
            return "pid:[outside]"
        return NS if found not in (None, "gone") else None  # "hidden" is inside
    def rescan(ns, since):
        state["pass"] += 1
        state["rescans"] += 1
        return live()
    def live():
        # None: scanned, then gone before its parent is read. "gone": not scanned.
        return sorted(pid for pid, found in table().items() if found not in ("gone", "hidden", "racing") and not isinstance(found, list))
    try:
        census(NS, 0, RECORDED, WORKER, live(), identity=identity, namespace=namespace, rescan=rescan, pause=0, passes=4)
        return {"ok": True, "rescans": state["rescans"]}
    except AssertionError as error:
        return {"ok": False, "why": str(error), "rescans": state["rescans"]}

cases = {
    "descendants": run([{20: (WORKER, 7), 21: (20, 8), 22: (21, 9)}]),
    "vanished-before-read": run([{20: None}]),
    "short-lived-unowned": run([{20: (INIT, 7)}, {}]),
    "foreign-parent": run([{20: (999, 7)}]),
    "foreign-parent-transient": run([{20: (WORKER, 7), 21: (999, 8)}, {20: (WORKER, 7)}]),
    "unreadable-parent-transient": run([{20: (WORKER, 7), 21: (998, 8)}, {20: (WORKER, 7)}]),
    "foreign-grandchild": run([{20: (999, 7), 21: (20, 8)}]),
    "orphan-never-seen-owned": run([{20: (INIT, 7)}]),
    "reparented-after-owned": run([{20: (WORKER, 7), 30: (INIT, 7)}, {20: (INIT, 7)}]),
    "reused-pid-after-owned": run([{20: (WORKER, 7), 30: (INIT, 7)}, {20: (INIT, 9)}]),
    "parent-reused-outside": run([{20: (WORKER, 7), 30: (INIT, 7)}, {20: ["outside", 999, 9], 21: (20, 10)}]),
    # 20 was owned; by the next pass its PID names a newer process the scan
    # has not listed yet. 21 claims 20 as parent, but not the owned one.
    "parent-reused-after-scan": run([{20: (WORKER, 7), 30: (INIT, 7)}, {20: "hidden", 21: (20, 10)}]),
    # 20's PID now names a live process outside the namespace, though the
    # namespace read raced and saw it inside: not an exit, so no ownership.
    "parent-reused-racing": run([{20: (WORKER, 7), 30: (INIT, 7)}, {20: "racing", 21: (20, 10)}]),
    "parent-exited": run([{20: (WORKER, 7), 30: (INIT, 7)}, {21: (20, 10)}]),
    "parent-younger-than-child": run([{20: (WORKER, 7), 21: (20, 6)}]),
    "member-left": run([{12: "gone"}]),
    "worker-gone": run([{WORKER: None}]),
    "too-many": run([{100 + i: (WORKER, 7) for i in range(33)}]),
}

me = os.getpid()
ns = os.readlink("/proc/self/ns/pid")
mine = identity_of(me, ns)
with open("/proc/self/stat") as source:
    data = source.read()
fields = data[data.rindex(")") + 2:].split()
child = subprocess.Popen(["/usr/bin/sleep", "30"])
alive = identity_of(child.pid, ns)
# A leader that exits through SYS_exit leaves its other thread running: the
# leader reads Z, but the process is alive and must not be treated as gone.
LEADER_EXIT = """
import ctypes, platform, threading, time, sys
threading.Thread(target=time.sleep, args=(30,), daemon=False).start()
sys.stdout.write("ready\\n"); sys.stdout.flush()
ctypes.CDLL(None, use_errno=True).syscall({"x86_64": 60, "aarch64": 93}[platform.machine()], 0)
"""
leader = subprocess.Popen(["/usr/bin/python3", "-c", LEADER_EXIT], stdout=subprocess.PIPE)
leader.stdout.readline()
import time
deadline = time.monotonic() + 5
while time.monotonic() < deadline:
    with open("/proc/%d/stat" % leader.pid, "rb") as source:
        data = source.read()
    if data[data.rindex(b")") + 2:].split()[0] == b"Z":
        break
    time.sleep(0.02)
leader_zombie_state = data[data.rindex(b")") + 2:].split()[0] == b"Z"
leader_identity = identity_of(leader.pid, ns)
leader.kill()
leader.wait()
# A process may name itself with bytes that aren't UTF-8 (PR_SET_NAME).
NAMED = "import ctypes, sys, time; ctypes.CDLL(None).prctl(15, b'\\xff\\xfe', 0, 0, 0); print(flush=True); time.sleep(30)"
named = subprocess.Popen(["/usr/bin/python3", "-c", NAMED], stdout=subprocess.PIPE)
named.stdout.readline()
with open("/proc/%d/comm" % named.pid, "rb") as source:
    renamed = source.read().startswith(b"\xff\xfe")
named_identity = identity_of(named.pid, ns)
named.kill()
named.wait()
# A live parent whose link can't be read (another user's, or non-dumpable
# without CAP_SYS_PTRACE) is unreadable, not gone. The errors are injected,
# so the result doesn't depend on the runner's privileges.
parent_ns = probe["parent_namespace"]
real_readlink = os.readlink
def failing(error):
    def readlink(*args, **kwargs):
        raise error
    return readlink
outcomes = {}
for name, error in (("eperm", PermissionError()), ("enoent", FileNotFoundError()), ("esrch", ProcessLookupError())):
    os.readlink = failing(error)
    try:
        outcomes[name] = parent_ns(me)
    finally:
        os.readlink = real_readlink
hidden_ns, gone_ns = outcomes["eperm"], (outcomes["enoent"], outcomes["esrch"])
child.kill()
os.waitid(os.P_PID, child.pid, os.WEXITED | os.WNOWAIT)
zombie = identity_of(child.pid, ns)
child.wait()
live = {
    "self": mine == (int(fields[1]), int(fields[19])),
    "other-namespace": identity_of(me, "pid:[0]") is None,
    "child": alive is not None and alive[0] == me,
    "zombie": zombie is None,
    "leader-exited-threads-run": leader_zombie_state and leader_identity is not None and leader_identity[0] == me,
    "non-utf8-name": renamed and named_identity is not None,
    "parent-ns-self": parent_ns(me) == ns,
    "parent-ns-hidden": hidden_ns == "unreadable",
    "parent-ns-gone": gone_ns == (None, None),
    "census-reads-parent-ns": census.__kwdefaults__["namespace"] is parent_ns,
    "reaped": identity_of(child.pid, ns) is None,
}
print(json.dumps({"cases": cases, "live": live}))
`;

test("the interactive census tolerates exits but refuses anything not descended from the worker", { skip: process.platform !== "linux" }, () => {
  const child = spawnSync("/usr/bin/python3", ["-I", "-c", script, probe], { encoding: "utf8", timeout: 30000 });
  assert.equal(child.status, 0, child.stderr);
  const { cases, live } = JSON.parse(child.stdout);
  const accepted = (name, rescans) => assert.deepEqual(cases[name], { ok: true, rescans }, name);
  const refused = (name, why) => assert.deepEqual([cases[name].ok, cases[name].why], [false, why], name);

  accepted("descendants", 0);
  accepted("vanished-before-read", 0);
  // An unaccounted process that is gone on the next pass is a race, not a refusal.
  accepted("short-lived-unowned", 1);
  // A second pass is forced by 30. Owned by (PID, start), so reparenting to init after its parent exits keeps it owned.
  accepted("reparented-after-owned", 1);
  // The child's parent read named an owned parent that has since exited.
  accepted("parent-exited", 1);

  const unaccounted = "unaccounted interactive descendant";
  // A live parent outside the namespace is injection: refused on first sight, even if it exits.
  const outside = "interactive process with a parent outside the namespace";
  refused("foreign-parent", outside);
  refused("foreign-parent-transient", outside);
  assert.equal(cases["foreign-parent-transient"].rescans, 0);
  // A live parent whose namespace link can't be read (made non-dumpable) is treated as outside.
  refused("unreadable-parent-transient", outside);
  assert.equal(cases["unreadable-parent-transient"].rescans, 0);
  refused("foreign-grandchild", outside);
  refused("orphan-never-seen-owned", unaccounted);
  refused("parent-reused-after-scan", unaccounted);
  refused("parent-reused-racing", unaccounted);
  assert.equal(cases["orphan-never-seen-owned"].rescans, 3, "every pass is used before refusing");
  refused("reused-pid-after-owned", unaccounted);
  refused("parent-reused-outside", outside);
  refused("parent-younger-than-child", unaccounted);
  refused("member-left", "a recorded member left the namespace");
  refused("worker-gone", "the verified worker has gone");
  refused("too-many", "too many interactive descendants");

  assert.deepEqual(live, { self: true, "other-namespace": true, child: true, zombie: true, "leader-exited-threads-run": true, "non-utf8-name": true,
    "parent-ns-self": true, "parent-ns-hidden": true, "parent-ns-gone": true, "census-reads-parent-ns": true, reaped: true });
});

test("stop proof carries the pinned members only after all handles exit and the census clears", { skip: process.platform !== "linux" }, () => {
  const check = String.raw`
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace

lifecycle = runpy.run_path(sys.argv[1])
prove = lifecycle["prove_stopped"]
boot_id = lifecycle["host_boot_id"]()
assert boot_id + "\n" == Path("/proc/sys/kernel/random/boot_id").read_text()
parse_boot_id = lifecycle["parse_boot_id"]
assert parse_boot_id("12345678-abcd-4234-8234-123456789abc\n") == "12345678-abcd-4234-8234-123456789abc"
sample = "12345678-abcd-4234-8234-123456789abc"
for malformed in (sample.upper() + "\n", "{" + sample + "}\n", sample.replace("-", "") + "\n",
                  sample, sample + "\n\n"):
    try:
        parse_boot_id(malformed)
    except ValueError:
        pass
    else:
        raise AssertionError("noncanonical host boot ID accepted")
member = lifecycle["PinnedMember"]
pinned = lifecycle["PinnedNamespace"](boot_id, "pid:[123]", 90, 80, 91, 3,
                                      ((member("init", 88, 92), 4), (member("worker", 89, 93), 5)))
namespace = {
    "pinned": pinned, "pidNs": "pid:[0]", "since": 0,
    "members": {"init": {"pid": 400, "fd": 40, "startTicks": 800}},
}

def check_stop(*, live_fds=(), remaining=(), census_at=10, first_exit_at=10, refusal=None):
    clock = SimpleNamespace(now=10)
    events = []

    def exited(fd, timeout):
        assert timeout == (2 if not events else max(0, 12 - first_exit_at))
        clock.now = first_exit_at
        events.append(fd)
        return fd not in live_fds

    def scan(pid_namespace, since):
        events.append((pid_namespace, since))
        clock.now = census_at
        return remaining

    prove.__globals__.update(exited=exited, scan=scan,
                             time=SimpleNamespace(monotonic=lambda: clock.now))
    try:
        proof = prove(namespace, 12, extra=[("wrapper", 3)])
    except lifecycle["Unproven"] as error:
        assert refusal is not None and error.args == (refusal,)
    else:
        assert refusal is None
        assert (proof.boot_id, proof.pid_namespace, proof.since_ticks) == (boot_id, "pid:[123]", 90)
        assert (proof.outer_pid, proof.outer_start_ticks) == (80, 91)
        assert type(proof.exited_members) is tuple
        assert [(m.role, m.pid, m.start_ticks) for m in proof.exited_members] == [
            ("init", 88, 92), ("worker", 89, 93)]
    assert events == [4, 5, 3, ("pid:[123]", 90)]

check_stop(census_at=12)
check_stop(live_fds=(4,), refusal={"alive": ["init"], "remaining": 0})
check_stop(live_fds=(5, 3), refusal={"alive": ["worker", "wrapper"], "remaining": 0})
check_stop(remaining=(88,), refusal={"alive": [], "remaining": 1})
check_stop(first_exit_at=13, census_at=13, refusal={"late": True})
`;
  const child = spawnSync("/usr/bin/python3", ["-I", "-c", check, probe], { encoding: "utf8", timeout: 5000 });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
});
