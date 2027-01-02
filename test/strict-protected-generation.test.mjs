// #75: staging the authority and the console in two calls, or in one. Plain child
// processes over the real sockets and pipes, with no store, terminal or namespace.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "descriptors are read from /proc" };
const PRELUDE = String.raw`
import fcntl, json, os, runpy, socket, subprocess, types
g = runpy.run_path("lib/strict-protected-generation.py")
stage_authority, stage_console, stage_generation = g["stage_authority"], g["stage_console"], g["stage_generation"]
scope = stage_authority.__globals__
enrollment = object()
settled = lambda e: e is enrollment
def held():
    return {fd: os.readlink("/proc/self/fd/" + fd) for fd in os.listdir("/proc/self/fd")
            if os.path.lexists("/proc/self/fd/" + fd)}
def kinds(fds):
    access = {os.O_RDONLY: "read", os.O_WRONLY: "write", os.O_RDWR: "both"}
    return [os.readlink("/proc/self/fd/%d" % fd).split(":")[0] + " " + access[fcntl.fcntl(fd, fcntl.F_GETFL) & os.O_ACCMODE] for fd in fds]
given = {}
def authority(fd):
    given["authority"], given["links"] = kinds([fd]), {os.readlink("/proc/self/fd/%d" % fd)}
    return "authority"
def console(fds):
    given["console"], given["order"] = kinds(fds), [os.readlink("/proc/self/fd/%d" % fd) for fd in fds]
    assert not any(os.get_inheritable(fd) for fd in fds)
    given["links"] |= {os.readlink("/proc/self/fd/%d" % fd) for fd in fds}
    return "console"
def one(**options):
    return stage_generation(enrollment, authority, console, reconcile_history=settled, **options)
def two(**options):
    return stage_console(stage_authority(enrollment, authority, reconcile_history=settled), console, **options)
def refuses(kind, call, *args, **options):
    try:
        call(*args, **options)
    except kind as error:
        return str(error)
    raise AssertionError("accepted")
before = held()
`;
function python(code) {
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-W", "error", "-c", `${PRELUDE}\n${code}\nprint("done")`],
    { cwd: ROOT, encoding: "utf8", env: {}, timeout: 30_000, killSignal: "SIGKILL" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, "done\n");
}

test("one call or two give each peer the same descriptors, and leave the host only the report pipes", linux, () => {
  python(String.raw`
pipes = ["pipe read", "pipe write"]
for options, extra in (({}, 0), ({"refresh": True}, 1), ({"launch_check": True}, 1), ({"refresh": True, "launch_check": True}, 2)):
    for build in (one, two):
        made = build(**options)
        assert given["authority"] == ["socket both"], given
        assert given["console"] == ["socket both", "pipe write"] + pipes * extra, given
        assert made.descriptors == given["links"] and len(made.descriptors) == 3 + 2 * extra
        assert (made.enrollment, made.authority, made.console, made.reconcile_history) == (enrollment, "authority", "console", settled)
        assert (made.restart is not None, made.launch is not None) == ("refresh" in options, "launch_check" in options)
        # The console gets the restart challenge first, then the launch one.
        ours = [os.readlink("/proc/self/fd/%d" % pipe.fileno()) for c in (made.restart, made.launch) if c for pipe in (c.request, c.reader)]
        assert given["order"][2:] == ours, (given["order"], ours)
        kept = [int(fd) for fd in held().keys() - before.keys()]
        assert sorted(kinds(kept)) == sorted(["pipe read"] + pipes * extra), kinds(kept)
        assert {os.readlink("/proc/self/fd/%d" % fd) for fd in kept} < made.descriptors
        made.close_reports()
        assert held() == before
`);
});

test("only the whole end frame through end of file says the session was ended", linux, () => {
  python(String.raw`
frame = g["END_FRAME"]
def report(*writes, close=True):
    made = two(end_report=True)
    assert given["console"] == ["socket both", "pipe write", "pipe write"], given
    assert made.descriptors == given["links"] and os.readlink("/proc/self/fd/%d" % made.end.reader.fileno()) == given["order"][2]
    made.close_reports()
    assert held() == before
    read_fd, write_fd = os.pipe()
    end = type(made.end)(os.fdopen(read_fd, "rb", buffering=0))
    for data in writes:
        os.write(write_fd, data)
        end.poll()
    if close:
        os.close(write_fd)
        write_fd = None
    answer = end.poll(), end.final(), end.poll()
    if write_fd is not None:
        os.close(write_fd)
    end.close()
    return answer
plain = two()
assert plain.end is None
plain.close_reports()
assert report(frame) == ("ended",) * 3
assert report(frame[:3], frame[3:]) == ("ended",) * 3
assert report() == ("absent",) * 3
for bad in (frame[:-1], b"x", frame + b"x", frame * 2, b"E" + frame[1:]):
    assert report(bad) == ("invalid",) * 3, bad
# Still open: nothing is settled until the launcher has to stop, and that answer stays.
assert report(close=False) == (None, "absent", "absent")
assert report(frame, close=False) == (None, "invalid", "invalid")
assert report(frame[:4], close=False) == (None, "invalid", "invalid")
# Wrong bytes can never become the frame, so the launcher hears at once, not only at end of file.
for bad in (b"x", b"E" + frame[1:], frame[:4] + b"x"):
    assert report(bad, close=False) == ("invalid",) * 3, bad
assert held() == before
`);
});

test("a failure at any step closes everything this host opened", linux, () => {
  python(String.raw`
class Stop(BaseException):
    pass
def faulty(real, name, at, seen):
    # real.name fails on its at-th call. Every other attribute is the real one.
    def call(*args, **options):
        seen.append(1)
        if len(seen) == at:
            raise Stop(name)
        return getattr(real, name)(*args, **options)
    return types.SimpleNamespace(**{**vars(real), name: call})
def raising(*_, **__):
    raise Stop("launch")
full = {"refresh": True, "launch_check": True}
reached = {}
for build in (one, two):
    for module, name in (("socket", "socketpair"), ("os", "readlink"), ("os", "pipe"), ("os", "fdopen")):
        at = 1
        while True:
            real, seen = scope[module], []
            scope[module] = faulty(real, name, at, seen)
            try:
                build(**full).close_reports()
                break
            except Stop:
                at += 1
            finally:
                scope[module] = real
            # A socket left for the garbage collector to close would warn, which fails this test.
            assert held() == before, (build.__name__, name, at)
        reached[build.__name__, name] = at - 1
        assert held() == before
    real = scope["Generation"]
    scope["Generation"] = raising
    refuses(Stop, build, **full)
    scope["Generation"] = real
    assert held() == before
# One socket pair, one link for each end used by a peer, five pipes.
assert reached == {(b, n): c for b in ("one", "two") for n, c in (("socketpair", 1), ("readlink", 7), ("pipe", 5), ("fdopen", 5))}, reached
real, authority = authority, raising
refuses(Stop, one, **full)
assert held() == before
authority, console = real, raising
refuses(Stop, one, **full)
refuses(Stop, two, **full)
assert held() == before
`);
});

test("nothing opens until history is settled, and one check covers both calls", linux, () => {
  python(String.raw`
def never(*_):
    raise AssertionError("opened")
for answer in (False, None, 1, "yes"):
    for call in (lambda r: stage_authority(enrollment, never, reconcile_history=r),
                 lambda r: stage_generation(enrollment, never, never, reconcile_history=r)):
        assert refuses(RuntimeError, call, lambda e: answer) == "store-outcome-unknown"
assert refuses(RuntimeError, stage_authority, None, never, reconcile_history=lambda e: True) == "store-outcome-unknown"
assert refuses(RuntimeError, stage_authority, enrollment, never, reconcile_history=True) == "store-outcome-unknown"
# Each launcher phase adapter loads its own copy of the library.
other = runpy.run_path("lib/strict-protected-generation.py")
made = stage_console(other["stage_authority"](enrollment, authority, reconcile_history=settled), console)
made.close_reports()
assert held() == before
asked = []
def check(e):
    asked.append(held() == before and e is enrollment)
    return True
stage = stage_authority(enrollment, authority, reconcile_history=check)
made = stage_console(stage, console)
assert asked == [True] and made.reconcile_history is check
made.close_reports()
assert held() == before
`);
});

test("a stage takes one console, even after that one failed, and closes if none comes", linux, () => {
  python(String.raw`
def child(fd):
    # Like the authority: it ends when its peer does.
    given["process"] = subprocess.Popen(["/bin/cat"], stdin=fd, stdout=subprocess.DEVNULL)
    return given["process"]
def staged():
    return stage_authority(enrollment, child, reconcile_history=settled)
def ended():
    return given["process"].wait(5) == 0 and held() == before
used = "console already staged or stage closed"
def fails(_):
    raise OSError("no terminal")

stage = staged()
kept = [int(fd) for fd in held().keys() - before.keys()]
assert kinds(kept) == ["socket both"], "only the console's end"
assert not os.get_inheritable(kept[0]), "an exec'd child must not keep it open"
assert given["process"].poll() is None
stage.close()
stage.close()
assert ended()
assert refuses(RuntimeError, stage_console, stage, console) == used

stage = staged()
assert refuses(OSError, stage_console, stage, fails) == "no terminal"
assert ended()
assert refuses(RuntimeError, stage_console, stage, console) == used

# A second call leaves the first console's generation alone, and so does closing the stage.
held_by_console = []
stage = staged()
made = stage_console(stage, lambda fds: held_by_console.append(os.dup(fds[0])))
assert refuses(RuntimeError, stage_console, stage, console) == used
stage.close()
assert given["process"].poll() is None
os.close(held_by_console[0])
made.close_reports()
assert ended()
assert refuses(RuntimeError, stage_console, types.SimpleNamespace(**vars(stage)), console) == "authority stage unavailable"
`);
});

test("a stage missing any field is refused before a console starts, and isn't used up", linux, () => {
  python(String.raw`
def never(_):
    raise AssertionError("a console started")
for name in ("enrollment", "authority", "reconcile_history", "descriptors"):
    stage = stage_authority(enrollment, authority, reconcile_history=settled)
    value = vars(stage).pop(name)
    assert refuses(RuntimeError, stage_console, stage, never) == "authority stage unavailable", name
    setattr(stage, name, value)
    stage_console(stage, console).close_reports()
    assert held() == before, name
`);
});

test("in the real launcher, each adapter's own copy of the library shares one stage, once", linux, () => {
  python(String.raw`
launcher = runpy.run_path("lib/strict-launcher.py")
before = held()  # Loading it imports ctypes, whose libffi can keep its own library file open.
def load():
    return runpy.run_path("lib/strict-protected-generation.py")
def own(c, stdin):
    return c.own_child(lambda: subprocess.Popen(["/bin/cat"], stdin=stdin, stdout=subprocess.DEVNULL),
                       subprocess.Popen.kill, lambda child: child.poll() is not None)
def authority_phase(c):
    stage = load()["stage_authority"](enrollment, lambda fd: own(c, fd), reconcile_history=settled)
    c.own(lambda: stage, lambda stage: stage.close() is None)
    c.publish(stage)
    return ok(c)
def console_phase(c):
    stage = c.published("authority")
    made = load()["stage_console"](stage, lambda fds: own(c, fds[0]))
    c.own(lambda: made, lambda made: made.close_reports() is None)
    assert made.authority is stage.authority and made.enrollment is enrollment
    c.publish(made)
    return ok(c)
def readiness_phase(c):
    started = []
    assert refuses(RuntimeError, load()["stage_console"], c.published("authority"), started.append) == "console already staged or stage closed"
    made = c.published("console")
    assert not started and made.authority.poll() is None and made.console.poll() is None
    seen.append("refused")
    return {"phase": c.phase, "ok": False, "code": "prerequisite-unavailable"}
def ok(c):
    return {"phase": c.phase, "ok": True}
seen = []
steps = {**{phase: ok for phase in launcher["PHASES"]}, "authority": authority_phase, "console": console_phase, "readiness": readiness_phase}
result = launcher["rehearse_launcher"](steps, {})
assert seen == ["refused"], result
assert [result[key] for key in ("phase", "code", "cleanup")] == ["readiness", "prerequisite-unavailable", "stopped"], result
assert held() == before
`);
});
