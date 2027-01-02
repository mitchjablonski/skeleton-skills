"""Opt-in #75 strict launcher. It only refuses: every adapter slot is empty.

Run it as `/usr/bin/python3 -I -S lib/strict-launcher.py`. Nothing in skel does.
The adapter contract is in docs/strict-protected-bootstrap.md ("Launcher entry
point and phase adapters"). Strict stays unverified whatever happens here, and
no path starts an agent in default mode.

One thread, Linux only. A deadline or signal interrupts an adapter by raising in
it. It can't interrupt an acquire() in progress, a system call the kernel won't
interrupt, C code that doesn't return, or an adapter that catches BaseException
and carries on; those are refused once they finish. A SIGKILL of this process
runs no teardown: children need their own parent-death handling.
"""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import runpy
import signal
import subprocess
import sys
import time

_LIB = Path(__file__).resolve().parent
_PLAN = runpy.run_path(str(_LIB / "strict-bootstrap-plan.py"))
PHASES, _outcome, _cleanup = _PLAN["PHASES"], _PLAN["_outcome"], _PLAN["_cleanup"]
_STORE_PHASES, render_host_fallback = _PLAN["_STORE_PHASES"], _PLAN["render_host_fallback"]


def _before_stop(phases):
    return phases[:phases.index("stop")]


STARTUP = _before_stop(PHASES)
_OPTIONAL = ("listener", "browser", "agent", "restart")  # All that a command's phase list may leave out.


def _valid_phases(phases):
    return (type(phases) is tuple and phases == tuple(p for p in PHASES if p in phases)
            and all(p in phases or p in _OPTIONAL for p in PHASES))

_PREFLIGHT = runpy.run_path(str(_LIB / "strict-launcher-preflight.py"))["preflight"]
_DIRECTORIES = runpy.run_path(str(_LIB / "strict-launcher-directories.py"))["directories"]

# The only place an adapter of this command can come from. Attach one by editing this table in a
# reviewed change; None refuses. Never fill it from argv, env, a project or a file.
_ADAPTERS = {
    "preflight": _PREFLIGHT,
    "directories": _DIRECTORIES,
    "history": None,
    "authority": None,
    "console": None,
    "readiness": None,
    "listener": None,
    "browser": None,
    "agent": None,
    "stop": None,
    "restart": None,
}
# Provisional seconds per phase. Human waits have their own limit.
_DEADLINES = {"preflight": 30, "directories": 30, "history": 30, "authority": 15, "console": 15,
              "readiness": 5, "listener": 15, "browser": 30, "agent": 30, "stop": 30, "restart": 15}
_HUMAN_SECONDS = 600
_URL_REMAINS = ("The browser's files could not all be removed. They may still hold this session's review address. "
                "Once shutdown is verified, delete the browser's private directory by hand.")
_CALL_SECONDS = 2  # Each admission, stop, proof or ordinary release call.
_HISTORY_RELEASE_SECONDS = 10  # Opt-in for the locked, synced history helper only.
_EXIT_SECONDS = 10  # One teardown, from its first exit proof to its last.
_END_SECONDS = 1.5  # After a lost child only: a confirmed end also ends the listener, perhaps first.
_POLL_SECONDS = 0.05
# Not PATH: that could run a program from the workspace with the launcher's rights.
_NODES = ("/usr/bin/node", "/usr/local/bin/node")
_RENDER = ("import { readFileSync } from 'node:fs'; const m = await import(process.argv[1]);"
           "process.stdout.write(m.renderBootstrapRefusal(JSON.parse(readFileSync(0, 'utf8'))));")
_USAGE = ("usage: /usr/bin/python3 -I -S lib/strict-launcher.py (no arguments)\n"
          "Nothing was started. Strict status remains unverified.")


class _Expired(BaseException):
    """The deadline passed. Not an Exception, so `except Exception` can't hide it."""


class _Interrupted(BaseException):
    """SIGINT, SIGTERM or SIGHUP arrived."""


class NotAcquired(Exception):
    """Raised by acquire() to state that it created nothing."""


def _now():
    return time.clock_gettime(time.CLOCK_BOOTTIME)  # Steady, and counts suspend.


class _Child:
    def __init__(self, phase, handle, stop, exited, lasting):
        self.phase, self.handle, self.lasting = phase, handle, lasting
        self.stop, self.exited, self.proven = stop, exited, False


class _Context:
    """What one adapter call receives. It stops working when the call ends."""
    NotAcquired = NotAcquired

    def __init__(self, supervisor, phase):
        self._supervisor, self.phase = supervisor, phase

    def _live(self):
        if self._supervisor.context is not self:
            raise RuntimeError("adapter context is no longer current")
        return self._supervisor

    def remaining(self):
        return max(0.0, self._live().deadline - _now())

    def reopen_proof(self):
        """What `restart` published, in the launch after it; None on a first launch."""
        return self._live().reopen

    def publish(self, value):
        published = self._live().published
        if self.phase in published:
            raise RuntimeError("already published")
        published[self.phase] = value

    def published(self, phase):
        return self._live().published[phase]

    def own_admission(self, close):
        """Register before admission opens. close() runs first in any teardown. It
        invalidates local admission before returning exactly True, and never waits
        on a durable write. Any other answer skips the stop adapter and restart."""
        supervisor = self._live()
        if self.phase == "preflight":
            raise RuntimeError("preflight only observes")
        supervisor.admissions.append(close)

    def accept_input(self, send):
        """A command can commit as soon as the console gets the signal."""
        supervisor = self._live()
        if self.phase != "readiness" or supervisor.input_exposed or not callable(send):
            raise RuntimeError("input admission unavailable")
        supervisor.check()
        # Arm before calling out. Even an exception can mean delivery.
        supervisor.input_exposed = True
        return send()

    def release_agent(self, send):
        """After a possible release only a proven stop can settle the run."""
        supervisor = self._live()
        if self.phase != "agent" or supervisor.agent_attempted or not callable(send):
            raise RuntimeError("agent release unavailable")
        supervisor.check()
        supervisor.agent_attempted = supervisor.input_exposed = True
        return send()

    def own_child(self, start, stop, exited, *, lasting=True):
        """start() returns a handle. exited(handle) is True only for proven exit,
        descendants included, and False while it runs. stop(handle) must not rely
        on cooperation. A lasting child's exit refuses the launch or ends the session."""
        supervisor = self._live()
        if lasting and self.phase == "preflight":
            raise RuntimeError("preflight only observes")
        return supervisor.acquire(start, lambda handle: supervisor.children.append(
            _Child(self.phase, handle, stop, exited, lasting)))

    def own(self, acquire, release, *, on_retain=None, release_seconds=None):
        """Scratch, mounts, descriptors. release(value) runs only after every exit
        is proven, and returns exactly True once it is gone. When retaining
        evidence, on_retain may close its descriptors without removing files.
        Only history may opt into a longer release, never a longer on_retain."""
        if release_seconds is not None and (
                self.phase != "history" or type(release_seconds) is not int
                or not 1 <= release_seconds <= _HISTORY_RELEASE_SECONDS):
            raise ValueError("invalid history release limit")
        return self._own(acquire, release, on_retain, retain=True, release_seconds=release_seconds)

    def own_stream(self, acquire, release):
        """Close transient communication handles after proven exits even when
        private files must survive. Never use for scratch, locks or evidence."""
        return self._own(acquire, release, None, retain=False)

    def _own(self, acquire, release, on_retain, *, retain, release_seconds=None):
        supervisor = self._live()
        if self.phase == "preflight":
            raise RuntimeError("preflight only observes")
        release_options = {} if release_seconds is None else {"seconds": release_seconds}
        return supervisor.acquire(acquire, lambda value: supervisor.held.append(
            (value, release, on_retain, retain, release_options)))

    def watch_end(self, report):
        """The console's pipe for the person's confirmed end, once per launch.
        poll(seconds) and final(seconds) as in strict-protected-generation.py."""
        supervisor = self._live()
        if self.phase != "console" or supervisor.end_report is not None:
            raise RuntimeError("end report unavailable")
        supervisor.end_report = report

    def session_end(self):
        """For `stop` only, fixed before it ran: "ended", "absent" or "invalid".
        "ended" is the person's choice, not proof that the authority revoked."""
        supervisor = self._live()
        if self.phase != "stop":
            raise RuntimeError("session end unavailable")
        return supervisor.session_end

    def holds_review_url(self, forget):
        """Call this before the URL reaches any file. After teardown, forget() has one more
        go at removing it, and returns exactly True if no file can hold it. After any
        other answer, the operator is told that it may remain."""
        self._live().url_holders.append(forget)

    def restores_terminal(self, restore):
        """For the person's own terminal only, from the console phase, once. Call this
        before changing its mode. restore() puts the mode back and does nothing else. It
        runs once, at the very end of any teardown, even if a process may still run. Its
        answer is ignored, so it can't change the result."""
        supervisor = self._live()
        if self.phase != "console" or supervisor.restore_terminal is not None or not callable(restore):
            raise RuntimeError("terminal restoration unavailable")
        supervisor.restore_terminal = restore

    @contextmanager
    def mutation(self):
        """Wrap a durable write up to its acknowledgement. Leaving any other way
        makes the refusal store-outcome-unknown."""
        supervisor = self._live()
        if self.phase not in _STORE_PHASES or supervisor.writing:
            raise RuntimeError("durable write not allowed here")
        supervisor.writing = True
        yield
        supervisor.writing = False

    def wait_for_human(self, poll, seconds=_HUMAN_SECONDS):
        """Call poll() until it returns a value, off the phase deadline. Recheck
        anything the answer depends on afterwards."""
        supervisor = self._live()
        if supervisor.writing or not 0 < seconds <= _HUMAN_SECONDS:
            raise RuntimeError("human wait not allowed here")
        left = self.remaining()
        supervisor.arm(seconds)
        try:
            while (answer := poll()) is None:
                if supervisor.lost_child():
                    raise RuntimeError("an owned child exited")
                time.sleep(_POLL_SECONDS)
            return answer
        finally:
            supervisor.arm(left)


class _Supervisor:
    def __init__(self, adapters, deadlines, exit_seconds=_EXIT_SECONDS, phases=PHASES):
        """A run never reaches a phase outside `phases`, whatever `adapters` holds. With an
        invalid list it refuses at preflight, before any adapter is called."""
        valid = _valid_phases(phases)
        self.phases, self.startup = (phases, _before_stop(phases)) if valid else ((), PHASES[:1])
        self.adapters, self.deadlines, self.exit_seconds = adapters, deadlines, exit_seconds
        self.pending = self.expired = self.armed = self.deferred = self.hold = self.writing = False
        self.context, self.phase, self.deadline, self.reopen = None, PHASES[0], 0.0, None
        self.reset()

    def reset(self):
        self.published, self.admissions, self.children, self.held, self.url_holders = {}, [], [], [], []
        self.unproven = self.input_exposed = self.agent_attempted = False
        self.restore_terminal = None
        self.end_report, self.session_end = None, "absent"

    # --- Deadlines and signals ---

    def on_signal(self, signum, _frame):
        alarm = signum == signal.SIGALRM
        if alarm:
            self.expired = self.expired or self.armed
        else:
            self.pending = True
        if self.armed and not self.deferred and (alarm or not self.hold):
            self.armed = False
            raise _Expired() if alarm else _Interrupted()

    def arm(self, seconds):
        self.deadline, self.armed = _now() + seconds, True
        signal.setitimer(signal.ITIMER_REAL, max(seconds, 0.001))

    def check(self):
        if self.expired or _now() >= self.deadline:
            raise _Expired()
        if self.pending and not self.hold:
            raise _Interrupted()

    def bounded(self, seconds, call, *, hold):
        self.hold, self.expired = hold, False
        self.arm(seconds)
        try:
            value = call()
        finally:
            self.armed = False
            signal.setitimer(signal.ITIMER_REAL, 0)
        self.check()
        return value

    def acquire(self, acquire, record):
        """Never interrupted between acquiring and recording."""
        self.check()
        self.deferred = True
        try:
            value = acquire()
            record(value)
        except NotAcquired:
            raise
        except BaseException:
            self.unproven = True  # It may have created something we can't name.
            raise
        finally:
            self.deferred = False
        self.check()
        return value

    # --- Phases ---

    def lost_child(self):
        for child in self.children:
            try:
                if child.lasting and child.exited(child.handle) is not False:
                    return True
            except Exception:
                return True
        return False

    def end_seen(self):
        """Whether the session is over because of what the console sent."""
        return self.end_report is not None and self.attempt(self.end_report.poll) in ("ended", "invalid")

    def settle_end(self):
        """Read the end once, before `stop` runs. After a signal it doesn't wait. A signal
        during the wait doesn't shorten it."""
        if self.end_report is not None:
            answer = self.attempt(self.end_report.final, 0 if self.pending else _END_SECONDS)
            self.session_end = answer if answer in ("ended", "absent") else "invalid"

    def step(self, phase):
        """One phase: None when it completed, else a refusal code."""
        self.phase, self.writing = phase, False
        if phase not in self.phases:
            return "evidence-invalid"
        adapter = self.adapters.get(phase)
        if adapter is None:
            return "prerequisite-unavailable"
        stopping = phase == "stop"
        self.context = _Context(self, phase)

        def call():
            if phase in self.startup and self.lost_child():  # Later, every child has been stopped.
                return "step-failed"
            return _outcome(phase, adapter(self.context))
        try:
            code = "step-failed" if self.pending and not stopping else self.bounded(
                self.deadlines[phase], call, hold=stopping)
        except (_Expired, TimeoutError):
            code = "deadline-exceeded"
        except BaseException:
            code = "step-failed"
        finally:
            self.context = None
        if self.writing:
            return "store-outcome-unknown"
        if code is None and phase == "agent" and not any(c.lasting and c.phase == "agent" for c in self.children):
            return "evidence-invalid"  # An agent nobody can stop was never started properly.
        return code

    def refuse(self, code, cleanup=None):
        phase = self.phase
        if self.input_exposed:
            code = "store-outcome-unknown"
        # A failed stop or an unsettled write keeps the files whatever exited.
        keep = phase == "stop" or code == "store-outcome-unknown"
        refusal = {"version": 1, "strictState": "unverified", "phase": phase, "code": code,
                   "cleanup": _cleanup(lambda _phase: cleanup or self.teardown(keep), phase, code)}
        if self.input_exposed and refusal["cleanup"] == "stopped":
            refusal["cleanup"] = "unproven"  # No retained scratch to account for.
        if [forget for forget in self.url_holders if self.attempt(forget) is not True]:
            refusal["reviewUrl"] = "may-remain"
        return refusal

    def generation(self):
        """Startup, session, stop. Returns a refusal, or None after a proven stop."""
        for phase in self.startup:
            code = self.step(phase)
            if code is not None:
                return self.refuse(code)
        while not self.pending and self.attempt(self.lost_child) is False and not self.end_seen():
            time.sleep(_POLL_SECONDS)
        self.phase = "stop"
        if not self.close_admissions():
            return self.refuse("step-failed")  # No stop writes while work may still be admitted.
        self.settle_end()  # It may wait, so admission is closed by now.
        code = self.step("stop")
        if code is not None:
            return self.refuse(code)
        # The adapter's word isn't enough: every owned exit is proven here too.
        cleanup = self.teardown(False)
        if cleanup != "stopped":
            # Normal teardown attempted every release. A handle may remain
            # even though the scratch it referred to has already been removed.
            return self.refuse("step-failed", "unproven")
        self.input_exposed = False  # Stop settled the writers and every exit was proven.
        return None

    def run(self, restarts=0):
        signals = (signal.SIGALRM, signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
        previous = {number: signal.signal(number, self.on_signal) for number in signals}
        try:
            while True:
                refusal = self.generation()
                if refusal is not None or restarts == 0 or self.pending or self.session_end != "absent":
                    return refusal  # Nothing restarts after the person ended the session.
                restarts -= 1
                code = self.step("restart")
                # A restart is a reopen: only what `restart` published carries over.
                self.reopen = self.published.get("restart")
                if code is None and self.reopen is None:
                    code = "evidence-invalid"
                if code is not None:
                    return self.refuse(code)
                cleanup = self.teardown(False)
                if cleanup != "stopped":
                    return self.refuse("step-failed", cleanup)
                self.reset()
        except BaseException:
            return self.refuse("step-failed")
        finally:
            for number, handler in previous.items():
                signal.signal(number, handler)

    # --- Teardown: admission, then proven exits, then files ---

    # Callers accept exactly True: None, False and merely truthy answers prove nothing.

    def attempt(self, call, *args, seconds=_CALL_SECONDS):
        """The call's answer, or None if it raised or ran out of time."""
        try:
            return self.bounded(seconds, lambda: call(*args), hold=True)
        except BaseException:
            return None

    def close_admissions(self):
        while self.admissions:
            if self.attempt(self.admissions.pop()) is not True:
                self.unproven = True
        return not self.unproven

    def prove(self, child, until):
        left = until - _now()
        if not child.proven and left > 0:
            child.proven = self.attempt(child.exited, child.handle, seconds=min(left, _CALL_SECONDS)) is True
        return child.proven

    def teardown(self, keep):
        try:
            return self.stop_and_release(keep)
        finally:
            restore, self.restore_terminal = self.restore_terminal, None
            if restore is not None:
                self.in_background(restore)

    def in_background(self, restore):
        """Changing the mode of a terminal from the background stops the process, and no
        timer ends that. With SIGTTOU blocked the kernel allows the change. Only restore() is
        timed: with no timer armed, nothing raises while the mask changes."""
        before = signal.pthread_sigmask(signal.SIG_BLOCK, ())
        try:
            signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTTOU})
            self.attempt(restore)
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, before)

    def stop_and_release(self, keep):
        self.close_admissions()
        until = _now() + self.exit_seconds
        running = [child for child in reversed(self.children) if not self.prove(child, until)]
        for child in running:  # Always tried, even if the proofs used up the time.
            self.attempt(child.stop, child.handle)
        while running := [child for child in running if not self.prove(child, until)]:
            if _now() >= until:
                break
            time.sleep(_POLL_SECONDS)
        if running or self.unproven:
            self.unproven = True
            return "unproven"
        if not self.held and not any(child.lasting for child in self.children):
            return "not-started"
        kept, newest_first = [], list(reversed(self.held))
        for index, entry in enumerate(newest_first):
            value, release, on_retain, retain, release_options = entry
            if keep and retain:
                if on_retain is not None:
                    self.attempt(on_retain, value)
                kept.append(entry)
            elif (answer := self.attempt(release, value, **release_options)) is not True:
                kept.append(entry)
                # History's release runs a helper. Only False says that helper is gone.
                # Otherwise it may still write, so nothing older is released.
                if release_options and answer is not False:
                    self.unproven = True
                    kept.extend(newest_first[index + 1:])
                    break
        self.held = kept[::-1]
        if self.unproven:
            return "unproven"
        return "retained" if self.held else "stopped"


def _render(refusal, nodes):
    """The text for the operator. The renderers don't know about the URL, so it is added here."""
    refusal = dict(refusal)
    url = refusal.pop("reviewUrl", None)
    return _render_report(refusal, nodes) + ("" if url is None else "\n" + _URL_REMAINS)


def _render_report(refusal, nodes):
    """The Node renderer's text, or the fixed fallback if it can't be had."""
    for node in nodes:
        try:
            done = subprocess.run(
                [node, "--input-type=module", "-e", _RENDER, (_LIB / "strict-bootstrap-status.mjs").as_uri()],
                input=json.dumps(refusal).encode(), capture_output=True, cwd="/", env={}, timeout=5)
            text = done.stdout.decode("utf-8")
        except Exception:
            continue
        if (done.returncode == 0 and text.startswith("The launcher could not finish ") and len(text) < 2048
                and all(char == "\n" or char.isprintable() for char in text)):
            return text
    return render_host_fallback(refusal["phase"])


def _say(text, stream):
    """Print it if that's possible. Python flushes again at exit, and failing there would
    replace the exit code, so after a failure the rest goes to /dev/null."""
    if stream is None:  # Closed before Python started.
        return
    try:
        print(text, file=stream, flush=True)
    except (OSError, ValueError):
        try:
            null = os.open(os.devnull, os.O_WRONLY | os.O_CLOEXEC)
            os.dup2(null, stream.fileno())
            if null != stream.fileno():  # They're equal if it was closed.
                os.close(null)
        except (OSError, ValueError):
            pass  # The exit code becomes 120, which says nothing about the run.


def _finish(refusal, nodes=_NODES):
    if refusal is None:
        return 0
    try:
        text = _render(refusal, nodes)
    except Exception:
        return 1
    _say(text, sys.stderr)
    return 1


def rehearse_launcher(adapters, deadlines=None, *, restarts=0, exit_seconds=_EXIT_SECONDS, phases=PHASES):
    """Test only: run injected adapters and return the refusal. main() never calls this."""
    return _Supervisor(adapters, {**_DEADLINES, **(deadlines or {})}, exit_seconds, phases).run(restarts)


def launch(argv, usage, adapters, phases, report=None):
    """The whole command, for this file and strict-launcher-approve.py. Each passes its
    own fixed table. After a proven stop, report(what `stop` published) gives the exit
    code, in place of 0, and a line to print."""
    # Isolated mode keeps PYTHONPATH and user site code out of the launcher.
    if argv or not sys.flags.isolated or not sys.flags.no_site or sys.platform != "linux":
        _say(usage, sys.stderr)
        return 2
    # run() handles signals itself, then puts this back. So a Ctrl-C after it, while the
    # result is printed, can't replace the result with a traceback.
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    supervisor = _Supervisor(adapters, _DEADLINES, phases=phases)
    refusal = supervisor.run()
    if refusal is None and report is not None:
        code, text = report(supervisor.published.get("stop"))
        _say(text, sys.stdout)
        return code
    return _finish(refusal)


def main(argv):
    return launch(argv, _USAGE, _ADAPTERS, PHASES)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
