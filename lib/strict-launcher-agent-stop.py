"""The agent host's stop owner for #75. Disabled: no launcher slot uses it.

Supplies `current`, `terminate`, `exited`, `request_stop`, `prove` and
`retire` for make_phases(host), and `prove_finalization` for a finalizing
stop, which nothing calls yet. The host's `start` registers each
GatedNamespace with `own` before it returns it. `exited` is the only reaper.
Until `ns.init` holds an InitPin, no exit can be proven and the stop stays
unproven. The lease is not ours: only the history release closes it.
strictState stays unverified.
"""
from collections import namedtuple
import math
import os
from pathlib import Path
import re
import select
import signal
import time

InitPin = namedtuple("InitPin", "pid pidfd started pid_namespace since")
# What the launcher handles. The call that blocks them may itself raise, for a signal that came
# just before it. So it stands inside the try that restores the mask.
_INTERRUPTS = (signal.SIGALRM, signal.SIGINT, signal.SIGTERM, signal.SIGHUP)
_NAMESPACE = re.compile(r"pid:\[[0-9]{1,20}\]")
_BOOT_ID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")
GRACE_SECONDS = 2.0


class Unproven(Exception):
    """The namespace census could not be completed."""


def _int(value, low):
    return type(value) is int and value >= low


def _pin(namespace):
    """The pinned init, or None while it is not pinned or not well formed."""
    pin = getattr(namespace, "init", None)
    if (type(pin) is not InitPin or not _int(pin.pid, 2) or not _int(pin.pidfd, 0)
            or not _int(pin.started, 0) or not _int(pin.since, 0)
            or type(pin.pid_namespace) is not str or not _NAMESPACE.fullmatch(pin.pid_namespace)):
        return None
    return pin


def _worker(namespace):
    """The pinned client, or None. `pin_worker` set it, and proved that it shares
    the init's namespace. Its class is the adapter's, so only its fields count:
    another process than the init and the wrapper, and no older than the init."""
    init, pin = _pin(namespace), getattr(namespace, "worker", None)
    pid, pidfd, started, inner = (getattr(pin, name, None) for name in ("pid", "pidfd", "started", "namespace_pid"))
    if (init is None or not _int(pid, 2) or not _int(pidfd, 0) or not _int(started, init.started)
            or not _int(inner, 2) or pid in (init.pid, namespace.wrapper.pid) or pidfd == init.pidfd):
        return None
    return pin


def _boot_id():
    return Path("/proc/sys/kernel/random/boot_id").read_text(encoding="ascii").strip()


def _clock(value):
    return type(value) in (int, float) and math.isfinite(value)


def _gone(pidfd, seconds=0.0):
    """True once the pinned process has exited, waiting up to `seconds`."""
    poller = select.poll()
    poller.register(pidfd, select.POLLIN)
    # A closed or invalid descriptor answers POLLNVAL, which is not an exit.
    return any(events & select.POLLIN and not events & select.POLLNVAL
               for _, events in poller.poll(max(0, int(seconds * 1000))))


def _zombie(pid):
    """True only when every task has exited. A task that vanishes counts as gone."""
    try:
        tasks = os.listdir(f"/proc/{pid}/task")
    except (FileNotFoundError, ProcessLookupError):
        return True
    for task in tasks:
        try:
            data = Path(f"/proc/{pid}/task/{task}/stat").read_bytes()
        except (FileNotFoundError, ProcessLookupError):
            continue
        if data.rsplit(b") ", 1)[1].split()[0] not in (b"Z", b"X"):
            return False
    return True


def _started(pid):
    return int(Path(f"/proc/{pid}/stat").read_bytes().rsplit(b") ", 1)[1].split()[19])


def scan(pid_namespace, since):
    """Host pids of live processes in the pinned pid namespace.

    One of ours that started after the namespace and can't be read makes the
    census unproven. Older or other users' processes can't be members.
    """
    found = []
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        pid = int(name)
        try:
            link = os.readlink(f"/proc/{pid}/ns/pid")
        except (FileNotFoundError, ProcessLookupError):
            continue
        except PermissionError:
            try:
                if os.stat(f"/proc/{pid}").st_uid == os.getuid() and _started(pid) >= since:
                    raise Unproven("unreadable member")
            except (FileNotFoundError, ProcessLookupError):
                pass
            continue
        if link == pid_namespace and not _zombie(pid):
            found.append(pid)
    return sorted(found)


class AgentStopOwner:
    """One per launcher run. `observers` are the host's trusted checks, each
    called as observer(context, generation) and counted only if literally true:
    the runtime, the review window and the listener. `namespace.init` must be
    built from `owner.InitPin`: each runpy load of this file has its own class.
    Once pinned, both pidfds are this owner's to close, and nobody else's."""

    InitPin = InitPin

    def __init__(self, observers, *, grace_seconds=GRACE_SECONDS, census=scan):
        if (type(observers) is not tuple or not observers or not all(callable(o) for o in observers)
                or not _clock(grace_seconds) or grace_seconds <= 0 or not callable(census)):
            raise ValueError("invalid stop owner")
        self._observers, self._grace, self._census = observers, grace_seconds, census
        self._owned = []  # [namespace, generation, workspace, proven, retired, pins closed]

    def own(self, namespace, generation, workspace):
        """Called by start, with interruptions held, before it returns the handle."""
        if any(entry[0] is namespace for entry in self._owned):
            raise RuntimeError("namespace already owned")
        self._owned.append([namespace, generation, workspace, False, False, False])

    def _entry(self, namespace):
        for entry in self._owned:
            if entry[0] is namespace:
                return entry
        return None

    def current(self, context, generation):
        try:
            return all(observer(context, generation) is True for observer in self._observers)
        except (OSError, ValueError, RuntimeError):
            return False

    def terminate(self, namespace):
        """Force the stop. Never reaps. Before the init is pinned only the wrapper
        can be reached, and `exited` keeps the stop unproven. Once exit is
        latched it does nothing: after retire the pidfd number may be reused."""
        entry = self._entry(namespace)
        if entry is not None and entry[3]:
            return
        pin, failure = _pin(namespace), None
        if pin is not None:
            try:
                signal.pidfd_send_signal(pin.pidfd, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except OSError as error:
                failure = error  # Still signal the wrapper, then report it.
        wrapper = namespace.wrapper
        # Popen.kill would poll and reap. Unreaped, the pid can't be reused.
        if wrapper.returncode is None:
            try:
                os.kill(wrapper.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        if failure is not None:
            raise failure

    def exited(self, namespace):
        """True once proven and reaped here; False while the wrapper runs; None
        while the outcome is open, or forever if the init was never pinned or
        other code reaped the wrapper."""
        entry = self._entry(namespace)
        if entry is None:
            return None
        if entry[3]:
            return True
        wrapper = namespace.wrapper
        if wrapper.returncode is not None:
            return None
        try:
            if os.waitid(os.P_PID, wrapper.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None:
                return False
            pin = _pin(namespace)
            if pin is None or not _gone(pin.pidfd) or self._census(pin.pid_namespace, pin.since):
                return None
        except (OSError, ValueError, Unproven):
            return None
        # The namespace is empty. Reap and latch together.
        before = signal.pthread_sigmask(signal.SIG_BLOCK, ())
        try:
            signal.pthread_sigmask(signal.SIG_BLOCK, _INTERRUPTS)
            code = wrapper.poll()
            if type(code) is not int:
                return None
            entry[3] = True
            return True
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, before)

    def request_stop(self, namespace, started, deadline):
        """SIGTERM to the pinned client, or to the init without one, then SIGKILL
        to the init after the grace period. A PID 1 without a handler ignores
        SIGTERM, so without a client pin "forced" is the usual answer."""
        pin, now, entry = _pin(namespace), time.monotonic(), self._entry(namespace)
        if (pin is None or entry is None or entry[4] or not _clock(started) or not _clock(deadline)
                or not started <= now < deadline):
            raise RuntimeError("stop unavailable")
        grace = min(started + self._grace, deadline)
        try:
            signal.pidfd_send_signal((_worker(namespace) or pin).pidfd, signal.SIGTERM)
        except ProcessLookupError:
            pass
        while time.monotonic() < grace:
            if self.exited(namespace) is True:
                return "graceful"
            time.sleep(min(0.01, max(0, grace - time.monotonic())))
        if time.monotonic() >= deadline:
            raise RuntimeError("stop deadline passed")
        self.terminate(namespace)
        return "forced"

    def prove(self, namespace, deadline):
        """Independent evidence: the init exited and the namespace is empty by
        the deadline. Never reaps; the adapter then waits on `exited`."""
        pin, entry = _pin(namespace), self._entry(namespace)
        if pin is None or entry is None or entry[4] or not _clock(deadline):
            return False
        try:
            if not _gone(pin.pidfd, deadline - time.monotonic()):
                return False
            while self._census(pin.pid_namespace, pin.since):
                if time.monotonic() >= deadline:
                    return False
                time.sleep(0.01)
        except (OSError, ValueError, Unproven):
            return False
        return time.monotonic() <= deadline

    def prove_finalization(self, namespace, deadline, proof, member):
        """The same evidence as `prove`, plus the client's own exit, as the
        caller's FinalizationProof and FinalizationMember (each load of the
        handoff has its own classes). None if anything is missing: without the
        client's pin a stop can be proven, but never finalized. Never reaps."""
        init, worker = _pin(namespace), _worker(namespace)
        outer, started = namespace.wrapper.pid, namespace.wrapper_started
        if (init is None or worker is None or not _int(started, 0) or init.since > init.started
                or self.prove(namespace, deadline) is not True):
            return None
        try:
            boot = _boot_id()
            if (not _gone(worker.pidfd) or not _BOOT_ID.fullmatch(boot)
                    or (_pin(namespace), _worker(namespace), namespace.wrapper_started) != (init, worker, started)
                    or time.monotonic() > deadline):
                return None
        except (OSError, ValueError):
            return None
        return proof(namespace, boot, init.pid_namespace, init.since, outer, started,
                     (member("init", init.pid, init.started), member("worker", worker.pid, worker.started)))

    @staticmethod
    def _close_pins(entry):
        namespace, entry[4] = entry[0], True  # Before the close, so a descriptor is never closed twice.
        worker = _worker(namespace)
        # A malformed pin's descriptor can't be told apart from another one.
        settled = worker is not None or getattr(namespace, "worker", None) is None
        for pinned in (_pin(namespace), worker):
            try:
                if pinned is not None:
                    os.close(pinned.pidfd)
            except OSError:
                settled = False
        entry[5] = settled
        return settled

    def discard(self, namespace):
        """Close the pins of a launch that never reached `retire`. The host's `verify`
        registers it with context.own_stream before it pins, so that the launcher
        calls it once every exit is proven. Once the pins were closed, here or in `retire`,
        it closes nothing and repeats whether that succeeded."""
        entry = self._entry(namespace)
        if entry is None or not entry[3]:
            return False
        before = signal.pthread_sigmask(signal.SIG_BLOCK, ())
        try:
            signal.pthread_sigmask(signal.SIG_BLOCK, _INTERRUPTS)
            return entry[5] if entry[4] else self._close_pins(entry)
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, before)

    def retire(self, context, generation):
        """Settle what this owner holds for the generation after its exit is
        proven: close the pinned pidfds and release the stage pins. The copy
        worker is reaped before materialize returns, so no writer of ours is
        left. Literal true only if every step succeeded, once."""
        remaining = context.remaining()
        entries = [entry for entry in self._owned if entry[1] is generation]
        if not entries or not _clock(remaining) or remaining <= 0:
            return False
        settled = True
        before = signal.pthread_sigmask(signal.SIG_BLOCK, ())
        try:
            signal.pthread_sigmask(signal.SIG_BLOCK, _INTERRUPTS)
            for entry in entries:
                namespace, _, workspace, proven, retired, _ = entry
                pin = _pin(namespace)
                if retired or not proven or pin is None or namespace.wrapper.returncode is None:
                    settled = False
                    continue
                settled = self._close_pins(entry) and settled
                try:
                    if workspace.close() is not None:
                        settled = False
                except (OSError, ValueError, RuntimeError):
                    settled = False
        finally:
            signal.pthread_sigmask(signal.SIG_SETMASK, before)
        return settled
