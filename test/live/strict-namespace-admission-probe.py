#!/usr/bin/env python3
"""Opt-in Linux test of capture admission with owned namespace teardown."""
import argparse
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from hashlib import sha256
from http.client import HTTPConnection, HTTPException
import json
from math import ceil
import os
from pathlib import Path
import platform
import re
import runpy
import select
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
capture = runpy.run_path(str(HERE / 'strict-capture-admission-probe.py'))
terminal_host = runpy.run_path(str(HERE / 'strict-terminal-host-probe.py'))
lifecycle = runpy.run_path(str(HERE / 'strict-lifecycle-fault-probe.py'))
graceful = runpy.run_path(str(HERE / 'strict-graceful-stop-probe.py'))
request_stop = graceful['request_stop']
CaptureLauncher = capture['CaptureLauncher']
AuthorityReadinessFailure = capture['binding']['AuthorityReadinessFailure']
ReportTimeout = capture['binding']['ReportTimeout']
handoff = runpy.run_path(str(HERE.parent.parent / 'lib' / 'strict-supervisor-handoff.py'))
x11_slot = runpy.run_path(str(HERE / 'strict-x11-slot.py'))
StopHandoff, StopUnproven = handoff['StopHandoff'], handoff['StopUnproven']


class FinalizationRefused(StopUnproven):
    """The namespace stop was proven, but the host worker refused completion with this code.

    COMPLETION_STOP means it did not accept the stored stop evidence.
    """


runtime_policy = runpy.run_path(str(HERE.parent.parent / 'lib' / 'strict-runtime-policy.py'))
MAX_RECEIPT_BYTES = runtime_policy['MAX_RECEIPT_BYTES']
RUNTIME_ROLE = 'node-channel-control'
LISTENER_SCOPE = HERE / 'strict-owned-listener-scope.py'
LISTENER_SCOPE_TIMEOUT = 12  # Allow the scope's bounded descendant reaping to finish.
WINDOW_READY_TIMEOUT = 18
WINDOW_ROOT = Path('/dev/shm')
SEAT_REFUSED = 29
WINDOW_STARTUP_REFUSALS = {
    1: 'window-listener-startup-failed',
    23: 'window-worker-startup-refused',
    24: 'window-selected-view-missing',
    25: 'window-browser-pin-mismatch',
    26: 'window-display-startup-failed',
    27: 'window-browser-verification-failed',
    28: 'window-not-mapped',
    SEAT_REFUSED: 'seat-continuity-refused',
    125: 'window-listener-scope-unproven',
}


class RuntimeRefused(Exception):
    pass


class ListenerReadinessTimeout(AssertionError):
    def __init__(self, phase, progress):
        super().__init__('listener-readiness-report-timeout')
        self.phase = phase
        self.progress = progress


class FinalizationReportTimeout(RuntimeError):
    def __init__(self, role, progress):
        super().__init__('finalization-report-timeout')
        self.role = role
        self.progress = progress


_PUBLICATION_STAGES = ('completion', 'output', 'record', 'begin', 'recover', 'resolve', 'readback', 'report')


def _publication_progress(fd):
    """One nonblocking snapshot at timeout. Reject partial, repeated or reordered frames."""
    try:
        frames = os.read(fd, 5 * len(_PUBLICATION_STAGES) + 1)
    except OSError:
        return {}
    if not frames or len(frames) % 5:
        return {}
    entered, previous = {}, 0
    for i in range(len(frames) // 5):
        stage = frames[5 * i]
        elapsed = int.from_bytes(frames[5 * i + 1:5 * i + 5], 'big')
        if stage != i + 1 or elapsed < previous:
            return {}
        entered[_PUBLICATION_STAGES[i]] = previous = elapsed
    return {'publicationStageEnteredMs': entered}


class WindowReadinessRefused(RuntimeRefused):
    def __init__(self, code, phase, *, unavailable):
        super().__init__(code)
        self.phase = phase
        self.unavailable = unavailable


def read_runtime_selection(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as source:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                raise RuntimeRefused('runtime-selection-invalid')
            data = source.read(MAX_RECEIPT_BYTES + 1)
        selected = runtime_policy['parse_runtime_selection'](data, required_role=RUNTIME_ROLE)
        if selected is None:
            raise RuntimeRefused('runtime-selection-invalid')
        return selected
    except (OSError, ValueError, RecursionError) as exc:
        raise RuntimeRefused('runtime-selection-invalid') from exc


def runtime_check(selection, node, scratch, *, terminal_pin=None):
    receipt = runpy.run_path(str(HERE / 'strict-runtime-receipt.py'))
    select = runtime_policy['select_runtime']

    def check():
        if terminal_pin is not None:
            try:
                digest = receipt['_digest'](terminal_host['HOST_WORKER'])
            except receipt['ReceiptCleanupFailed'] as exc:
                raise RuntimeRefused('runtime-observation-cleanup-unproven') from exc
            except receipt['ReceiptUnavailable'] as exc:
                raise RuntimeRefused('terminal-entrypoint-unavailable') from exc
            if digest != terminal_pin:
                raise RuntimeRefused('terminal-entrypoint-mismatch')

        def observe(pins):
            return receipt['observe_pinned_runtime'](node, node, scratch, pins, client_role=RUNTIME_ROLE,
                                                    client_entrypoint=capture['WORKER'])

        result = select(selection, observe, required_role=RUNTIME_ROLE)
        if result['kind'] != 'runtime-selected':
            raise RuntimeRefused(result['code'])

    return check


@dataclass(eq=False)
class NamespaceFill:
    generation: object
    child: object
    namespace: dict
    stage_fd: int | None = None


@dataclass(frozen=True)
class PeerWatch:
    fill: NamespaceFill
    poller: object
    roles: dict
    exited: tuple


@dataclass(frozen=True)
class OwnedWindow:
    profile: Path
    control: socket.socket

    def refusal(self):
        try:
            self.control.sendall(b'v')
            reply = self.control.recv(2)
            if reply == b'y':
                return None
            if reply == b's':
                self.control.close()
                return 'seat-continuity-refused'
        except OSError:
            pass
        self.control.close()
        return 'window-liveness-refused'

    def replace_fixture_seat(self):
        self.control.sendall(b's')
        assert self.control.recv(2) == b'a'

    def comparison(self):
        self.control.sendall(b'p')
        with self.control.makefile('rb') as stream:
            line = stream.readline(256)
        assert line.endswith(b'\n')
        return json.loads(line)

    def dispose(self):
        slot = self.profile / 'display-slot'
        if os.path.lexists(slot):
            fd = os.open(slot, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            with os.fdopen(fd, 'rb') as source:
                status = os.fstat(fd)
                if not stat.S_ISREG(status.st_mode) or status.st_uid != os.getuid():
                    raise RuntimeError('owned display slot could not be verified')
                value = source.read(6)
            if len(value) not in (4, 5) or value[-1:] != b'\n' or not value[:-1].isdigit():
                raise RuntimeError('owned display slot could not be verified')
            number = int(value)
            # Lock, filesystem socket and abstract socket (read from /proc/self/net/unix) must all be gone.
            if not 100 <= number <= 9999 or not x11_slot['slot_clean'](number):
                raise RuntimeError('owned display cleanup unproven')
        shutil.rmtree(self.profile)


@dataclass(frozen=True)
class ListenerScope:
    process: object
    lifeline: object
    window: OwnedWindow | None = None

    def startup_refusal(self):
        try:
            # EOF can precede the subreaper's final exit status.
            status = self.process.wait(timeout=LISTENER_SCOPE_TIMEOUT)
        except subprocess.TimeoutExpired:
            return 'window-readiness-report-unavailable'
        return WINDOW_STARTUP_REFUSALS.get(status, 'window-readiness-report-invalid')

    def stop(self):
        if self.window is not None:
            self.window.control.close()
        self.lifeline.close()
        status = self.process.wait(LISTENER_SCOPE_TIMEOUT)
        if status < 0 or status == 125:
            raise RuntimeError('listener scope cleanup unproven')
        if self.window is not None and self.window.profile.exists():
            self.window.dispose()


@dataclass(frozen=True)
class Listener:
    scope: ListenerScope
    port: int
    generation: object
    capture_versions: tuple

    @property
    def process(self):
        return self.scope.process

    def alive(self):
        return self.process.poll() is None

    def responds(self):
        return self.refusal() is None

    def refusal(self):
        window = self.scope.window
        if not self.alive():
            return 'listener-exited'
        if window is not None:
            refusal = window.refusal()
            if refusal is not None:
                return refusal
        connection = HTTPConnection('127.0.0.1', self.port, timeout=0.5)
        try:
            connection.request('GET', '/api/state', headers={'Sec-Fetch-Site': 'same-origin'})
            response = connection.getresponse()
            if response.status != 403 or response.read(64) != b'{"error":"tab-binding"}':
                return 'listener-health-response-invalid'
            return None if self.alive() else 'listener-exited'
        except (OSError, HTTPException):
            return 'listener-health-unavailable'
        finally:
            connection.close()


class NamespaceLauncher(CaptureLauncher):
    def __init__(self, node, scratch, check_runtime, stop_mode=None, *, protected=False, terminal_mode='restart',
                 chrome_pin=None, desktop_policy=False, finalization=False):
        super().__init__(node, scratch)
        if finalization and (not protected or stop_mode not in ('cooperative', 'stubborn')):
            raise ValueError('finalization requires a protected planned stop')
        self.run = lifecycle['Run'](scratch)
        self.check_runtime = check_runtime
        self.stop_mode = stop_mode
        self.protected = protected
        self.terminal_mode = terminal_mode
        self.initial = None
        self.chrome_pin = chrome_pin
        self.desktop_policy = desktop_policy
        self.terminal = None
        self.listener = None
        self.listener_refusal = None
        self.listener_timeout = None
        self.listener_scopes = []
        self.peer_fault = False
        self.peer_watch = None
        self.finalization_enabled = finalization
        self.finalization_enrollment = None
        self.finalization_closed = False
        self.supervisor = StopHandoff(lifecycle['stop_namespace'], self.prove_stopped, lifecycle['STOP_BOUND'])

    def reconcile_history(self, enrollment):
        if self.supervisor.stop_outcome_unknown():
            self.refuse('history: the outcome of a stop is unknown')
            return False
        settled = super().reconcile_history(enrollment)
        if settled is not True:
            self.refuse('history: not settled')
        return settled

    def stage(self, enrollment, directory=None, *, approved=False):
        self.initial = None
        if self.finalization_closed or self.finalization_enrollment is not None:
            raise RuntimeError('finalization generation cannot be replaced')
        if self.peer_fault:
            raise RuntimeError('peer fault is latched')
        if self.listener is not None:
            stop_listener(self)
            self.listener = None
        if self.terminal is not None:
            self.terminal.close()
            self.terminal = None
        if self.protected:
            self.terminal = terminal_host['FixtureTerminal']()
        return super().stage(enrollment, directory, approved=approved,
                             require_authority_ready=self.protected and approved)

    def spawn(self, command, fds=()):
        if self.protected and command[1:3] == [capture['WORKER'], 'restart-console']:
            terminal = self.terminal
            if terminal is None or terminal.closed or terminal.process is not None:
                raise RuntimeError('console requires a fresh owned terminal')
            terminal.started_at = time.monotonic()
            terminal.process = terminal_host['spawn_terminal_console'](
                self, command, fds, terminal.slave, self.terminal_mode)
            return terminal.process
        return super().spawn(command, fds)

    def peers_live(self, generation):
        return not self.peer_fault and super().peers_live(generation) and (
            not self.protected or (self.terminal is not None and self.terminal.owns(generation)))

    def initial_report(self, generation):
        if not self.protected:
            report = generation.report()
            assert report.state == generation.enrollment.expected
            return report

        def refuse(code):
            terminal_host['terminal_failure'](self.terminal, 'initial-console-report', code, code)

        try:
            report = generation.report()
        except ReportTimeout:
            refuse('console-report-timeout')
        except (OSError, RuntimeError, ValueError, RecursionError):
            refuse('console-report-invalid')
        if report.state == capture['UNAVAILABLE']:
            refuse('console-state-unavailable')
        for reason in ('client-timeout', 'channel-closed', 'authority-unavailable'):
            if report.state == {**capture['UNAVAILABLE'], 'reason': reason}:
                refuse('console-state-' + reason)
        if report.state != generation.enrollment.expected or type(report.state.get('revision')) is not int:
            refuse('console-state-mismatch')
        self.initial = report
        return report

    def refresh(self, generation):
        if not self.peers_live(generation):
            self.admission.invalidate()
            return None
        try:
            return generation.fresh_report()
        except (OSError, RuntimeError, ValueError, RecursionError):
            self.admission.invalidate()
            return None

    def stage_listener(self, enrollment, *, binding=None, role='decision-listener'):
        if self.current is None or self.current.enrollment is not enrollment:
            raise RuntimeError('listener requires the current enrollment')
        if self.listener is not None:
            raise RuntimeError('listener already staged')
        self.listener_refusal = None
        self.listener_timeout = None
        selected = enrollment.expected if binding is None else binding
        versions = selected['reviewVersion'], selected['captureVersion']
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, 'rb', buffering=0) as report, ExitStack() as scope_owner:
            window = None
            with os.fdopen(write_fd, 'wb', buffering=0), ExitStack() as child_handles:
                stop_read, stop_write = os.pipe()
                lifeline = scope_owner.enter_context(os.fdopen(stop_write, 'wb', buffering=0))
                child_handles.enter_context(os.fdopen(stop_read, 'rb', buffering=0))
                command = [sys.executable, '-I', LISTENER_SCOPE, str(stop_read), str(write_fd)]
                pass_fds = [stop_read, write_fd]
                worker_args = []
                if self.chrome_pin is not None and role in (
                        'decision-listener', 'protected-window-missing-view', 'protected-window-seat-startup-loss',
                        'protected-window-seat-prelaunch-loss'):
                    parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
                    scope_owner.enter_context(parent)
                    child_handles.enter_context(child)
                    parent.settimeout(4)
                    profile = Path(tempfile.mkdtemp(prefix='strict-owned-window-', dir=WINDOW_ROOT))
                    scope_owner.callback(shutil.rmtree, profile)
                    window = OwnedWindow(profile, parent)
                    control = child.fileno()
                    command += ['--control-fd', str(control)]
                    pass_fds.append(control)
                    if role == 'decision-listener':
                        role = 'protected-window-listener'
                    worker_args = [profile, self.chrome_pin, str(control)]
                started = time.monotonic()
                process = self.spawn([*command, self.node, capture['WORKER'], role, enrollment.directory / 'captures',
                                      enrollment.identity, str(write_fd), *versions, *worker_args], tuple(pass_fds))
                scope = ListenerScope(process, lifeline, window)
                self.listener_scopes.append(scope)
                scope_owner.pop_all()
            budget = capture['TIMEOUT'] if window is None else WINDOW_READY_TIMEOUT
            reading = time.monotonic()
            try:
                ready = capture['read_json'](report, timeout=budget)
            except ReportTimeout as error:
                self.listener_refusal = 'listener-readiness-report-timeout'
                if window is None:
                    # Snapshot before cleanup. The owned process is the scope, not its Node child.
                    now = time.monotonic()
                    self.listener_timeout = {
                        'listenerScopeAgeMs': int((now - started) * 1000),
                        'listenerScopeExitStatus': process.poll(),
                        'listenerReadMs': int((now - reading) * 1000),
                        'listenerBudgetMs': budget * 1000,
                        'listenerBytesRead': error.bytes_read,
                        'listenerEof': error.eof,
                    }
                return
            except RuntimeError:
                self.listener_refusal = 'listener-readiness-report-invalid'
                return
            except (OSError, ValueError):
                self.listener_refusal = (scope.startup_refusal() if window is not None else
                                         'listener-readiness-report-unavailable')
                return
        if set(ready) == {'port'} and type(ready['port']) is int and 1 <= ready['port'] <= 65535:
            self.listener = Listener(scope, ready['port'], self.current, versions)
        else:
            self.listener_refusal = 'listener-readiness-report-invalid'

    def listener_ready(self, generation):
        if not self.protected:
            return True
        listener = self.listener
        if listener is None:
            self.listener_refusal = self.listener_refusal or 'listener-not-staged'
            return False
        if generation is None or listener.generation is not generation:
            self.listener_refusal = 'listener-generation-mismatch'
            return False
        expected = generation.enrollment.expected
        if listener.capture_versions != (expected['reviewVersion'], expected['captureVersion']):
            self.listener_refusal = 'listener-capture-mismatch'
            return False
        self.listener_refusal = listener.refusal()
        return self.listener_refusal is None

    def require_listener(self, generation, *, phase='initial'):
        if not self.listener_ready(generation):
            if self.chrome_pin is not None:
                raise WindowReadinessRefused(self.listener_refusal, phase,
                                             unavailable=phase == 'initial' and self.listener is None)
            if self.listener_timeout is not None:
                raise ListenerReadinessTimeout(phase, self.listener_timeout)
            raise AssertionError(self.listener_refusal)

    def admit_capture(self, selected, report, stage, stop=None):
        self.launch_refusal = None
        if self.peer_fault or self.finalization_closed or report is None:
            return self.refuse('an earlier peer fault' if self.peer_fault
                               else 'finalization has closed' if self.finalization_closed else 'no report')
        if self.protected and (self.current is None or self.current.enrollment is not selected):
            return self.refuse('another enrollment is staged')
        if not self.listener_ready(self.current):
            return self.refuse(self.listener_refusal)
        if self.protected and self.active is None:
            # The console's first report preceded listener/window readiness.
            # Consume it here, then require a new observation on its private
            # launch pipe. The restart pipe belongs to a later stop handoff.
            initial, self.initial = self.initial, None
            generation = self.current
            if (report is not initial or report.origin is not generation or stop is not None
                    or not self.peers_live(generation)):
                self.admission.invalidate()
                return self.refuse('initial report: not the current one'
                                   if report is not initial or report.origin is not generation
                                   else 'stop receipt with nothing running' if stop is not None
                                   else 'a peer exited')
            notes = self.console_notes(selected)
            asked = time.monotonic()
            try:
                report = generation.launch_report()
            except (OSError, RuntimeError, ValueError, RecursionError) as exc:
                self.launch_refusal = f'launch report: {type(exc).__name__}: {exc}'
                self.admission.invalidate()
                return None
            answered = time.monotonic() - asked
            reason = self.console_notes(selected)[len(notes):].strip().removeprefix('state read failed: ')
            # A failed first launch cannot leave the admission gate usable
            # via a direct call or a later report on the restart pipe.
            result = None
            try:
                result = self.admit_named(selected, report, stage, stop,
                                          f' after {answered * 1000:.0f} ms' + (f', {reason}' if reason else ''))
                return result
            finally:
                if result is None:
                    self.admission.invalidate()
        return self.admit_named(selected, report, stage, stop)

    @staticmethod
    def console_notes(selected):
        """What the console worker has said on stderr: its reply has no room for why a state read failed."""
        try:
            return (selected.directory.parent / 'console.err').read_text(errors='replace')
        except OSError:
            return ''

    def admit_named(self, selected, report, stage, stop, answered=''):
        """The gate and the peer checks only say no. Work out which check it was, in the
        gate's own order, for the message alone."""
        gate = self.admission  # The call uses up its sequence and can close it, so look first.
        open_gate = gate is not None and gate.bound_to(self.current)
        sequence = gate._next_sequence if open_gate else None
        result = super().admit_capture(selected, report, stage, stop)
        if result is not None or self.launch_refusal is not None:
            return result
        if not open_gate:
            self.refuse('admission gate: already closed')
        elif selected is not self.current.enrollment:
            self.refuse('another enrollment is staged')
        elif getattr(report, 'origin', None) is not self.current:
            self.refuse('launch report: from another generation')
        elif report.sequence != sequence:
            self.refuse('launch report: out of sequence')
        elif capture['live_state'](report.state) != capture['live_state'](selected.expected):
            self.refuse(f'launch state{answered}: {json.dumps(report.state)}')
        elif not self.peers_live(self.current):
            self.refuse('a peer exited')
        else:
            self.refuse(self.listener_refusal or 'admission gate: closed during the admission')

    @staticmethod
    def prove_stopped(namespace, deadline):
        lifecycle['prove_stopped'](namespace, deadline, extra=[('wrapper', namespace['outerFd'])])
        return True

    def start_owned_namespace(self, generation, label, *, workspace=None):
        stage = workspace.path if workspace is not None else None
        if self.check_runtime is not None:
            self.check_runtime()
        if not self.peers_live(generation) or not self.listener_ready(generation):
            return None
        enrollment = None
        if self.finalization_enabled and stage is not None:
            if self.finalization_enrollment is not None:
                raise RuntimeError('finalization generation already enrolled')
            selected = generation.enrollment
            approved = {key: selected.expected[key] for key in ('reviewVersion', 'captureVersion')}
            binding = self.finalization_worker(generation, 'enroll-finalization', json.dumps(approved))
            context = binding['context']
            if context['sessionId'] != selected.identity or binding['generationSequence'] != 1:
                raise RuntimeError('finalization enrollment mismatch')
            enrollment = handoff['FinalizationEnrollment'](
                str(self.node), str(selected.directory.parent / 'stop-evidence'),
                context['projectId'], context['sessionId'], context['reviewRoundId'], binding['generationSequence'])
            self.finalization_enrollment = (generation, enrollment)
            if self.check_runtime is not None:
                self.check_runtime()
            if not self.peers_live(generation) or not self.listener_ready(generation):
                return None
        if workspace is not None and not workspace.capture_ready():
            return self.refuse('staged bytes changed before the launch')
        namespace = self.launch_namespace(label, stage, workspace)
        self.supervisor.own(namespace, namespace['process'], finalization=enrollment)
        return namespace

    def launch_namespace(self, label, stage, workspace):
        return lifecycle['start_namespace'](self.run, label, stage=stage,
                                            stage_check=workspace.capture_ready if workspace is not None else None,
                                            stop_mode=self.stop_mode if stage is not None else None,
                                            desktop_policy=self.desktop_policy,
                                            interactive=self.interactive_client(stage))

    def interactive_client(self, stage):
        return None

    def start_fill(self, generation, workspace):
        if not workspace.ready():
            return self.refuse('stage folder changed before the launch')
        stage = workspace.path
        with ExitStack() as pending:
            stage_fd = None
            if self.finalization_enabled:
                stage_fd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                pending.callback(os.close, stage_fd)
            namespace = self.start_owned_namespace(generation, stage.name, workspace=workspace)
            if namespace is None:
                return None
            lifecycle['alive_at_fault'](namespace)
            if not self.peers_live(generation) or not self.listener_ready(generation):
                self.supervisor.stop_fault(namespace, time.monotonic() + lifecycle['STOP_BOUND'])
                return None
            if stage_fd is not None:
                self.run.fd(stage_fd)
                pending.pop_all()
        self.active = NamespaceFill(generation, namespace['process'], namespace, stage_fd)
        self.fills.append(self.active)
        return namespace['digests']

    @contextmanager
    def watch_active(self, fill):
        if (self.peer_watch is not None or self.peer_fault or fill is None or fill is not self.active
                or fill.generation is not self.current):
            raise RuntimeError('peer watch requires the current fill')
        with ExitStack() as fds:
            poller = select.poll()
            roles = {}
            exited = []
            try:
                for role in ('authority', 'console'):
                    child = getattr(fill.generation, role)
                    if child.returncode is not None:
                        exited.append(role)
                        continue
                    # This single-threaded launcher has not reaped the Popen child.
                    fd = os.pidfd_open(child.pid)
                    fds.callback(os.close, fd)
                    roles[fd] = role
                    poller.register(fd, select.POLLIN)
            except OSError:
                self._stop_active_fault(fill, time.monotonic() + lifecycle['STOP_BOUND'])
                raise
            watch = PeerWatch(fill, poller, roles, tuple(exited))
            self.peer_watch = watch
            try:
                yield watch
            finally:
                self.peer_watch = None

    def stop_on_peer_exit(self, watch, deadline):
        fill = watch.fill
        if watch is not self.peer_watch or fill is not self.active or fill.generation is not self.current:
            raise RuntimeError('peer watch no longer owns the fill')
        timeout = 0 if watch.exited else ceil(max(0, deadline - time.monotonic()) * 1000)
        events = watch.poller.poll(timeout)
        if not events and not watch.exited:
            return ()
        self._stop_active_fault(fill, deadline)
        if any(not (flags & select.POLLIN) for _, flags in events):
            raise RuntimeError('peer exit observation unavailable')
        return watch.exited + tuple(watch.roles[fd] for fd, _ in events)

    def _stop_active_fault(self, fill, deadline):
        self.peer_fault = True
        self.admission.invalidate()
        self.supervisor.stop_fault(fill.namespace, deadline)
        self.active = None

    def restart_proved(self, previous, report, stop):
        return self.supervisor.consume_restart(previous.namespace, stop, report.requested_at)

    def finalization_worker(self, generation, role, value, *, owned_fds=()):
        selected = generation.enrollment
        started = time.monotonic()
        read_fd, write_fd = os.pipe()
        with os.fdopen(read_fd, 'rb', buffering=0) as report, ExitStack() as handles:
            with os.fdopen(write_fd, 'wb', buffering=0):
                progress = None
                extra = ()
                if role == 'verify-finalization-receipt':
                    progress, writer = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
                    handles.callback(os.close, progress)
                    handles.callback(os.close, writer)
                    extra = (writer,)
                child = self.spawn([self.node, capture['WORKER'], role, selected.directory,
                                    selected.identity, str(value), str(write_fd), *map(str, extra)],
                                   (*owned_fds, write_fd, *extra))
            original = None
            try:
                reading = time.monotonic()
                try:
                    result = capture['read_json'](report)
                except ReportTimeout as exc:
                    now = time.monotonic()
                    raise FinalizationReportTimeout(role, {
                        'workerAgeMs': round((now - started) * 1000),
                        'workerExitStatus': child.poll(),
                        'reportReadMs': round((now - reading) * 1000),
                        'reportBudgetMs': capture['TIMEOUT'] * 1000,
                        'reportBytesRead': exc.bytes_read,
                        'reportEof': exc.eof,
                        **(_publication_progress(progress) if progress is not None else {}),
                    }) from exc
                except (ValueError, RuntimeError, OSError) as exc:
                    raise RuntimeError(f'{role} did not return a report') from exc
                try:
                    status = child.wait(capture['TIMEOUT'])
                except subprocess.TimeoutExpired as exc:
                    raise RuntimeError('finalization host worker exit unproven') from exc
                if status != 0:
                    raise RuntimeError('finalization host worker failed')
                return result
            except BaseException as exc:
                original = exc
                raise
            finally:
                if child.poll() is None:
                    try:
                        child.kill()
                        child.wait(capture['TIMEOUT'])
                    except (OSError, subprocess.TimeoutExpired) as cleanup_exc:
                        if original is None:
                            raise RuntimeError('finalization host worker cleanup unproven') from cleanup_exc
                        original.cleanup_error = cleanup_exc
                        if hasattr(original, 'add_note'):
                            original.add_note(
                                f'finalization host worker cleanup unproven: {type(cleanup_exc).__name__}'
                            )

    def finalize_active(self, fill):
        if (not self.finalization_enabled or self.finalization_closed or self.peer_watch is not None
                or fill is None or fill is not self.active or fill.generation is not self.current
                or self.finalization_enrollment is None or self.finalization_enrollment[0] is not fill.generation
                or fill.stage_fd is None or not self.peers_live(fill.generation) or not self.listener_ready(fill.generation)):
            raise StopUnproven('finalization-fill-unavailable')
        _, enrollment = self.finalization_enrollment
        namespace = fill.namespace
        pinned = namespace['pinned']
        closure_attempted = False

        def close_admissions(owned):
            nonlocal closure_attempted
            closure_attempted = True
            if owned is not namespace or not self.admission.close_for_finalization(fill.generation):
                return False
            self.finalization_closed = True
            approved = dict(reviewRoundId=enrollment.review_round_id,
                            captureVersion=fill.generation.enrollment.expected['captureVersion'])
            result = self.finalization_worker(fill.generation, 'revoke-finalization', json.dumps(approved))
            return result == {'kind': 'admissions-revoked'}

        def planned(owned, started, deadline):
            return request_stop(lifecycle, owned, started, deadline)['stopPath']

        def proof(owned, deadline):
            if owned is not namespace or owned['pinned'] is not pinned:
                return None
            observed = lifecycle['prove_stopped'](owned, deadline, extra=(('wrapper', pinned.outer_fd),))
            members = tuple(handoff['FinalizationMember'](*member) for member in observed.exited_members)
            return handoff['FinalizationProof'](owned, *observed[:5], members)

        def retain_capture(owned):
            if owned is not namespace or fill.child.returncode is None:
                raise StopUnproven('stopped-capture-unavailable')
            report = self.finalization_worker(fill.generation, 'retain-finalization-capture', fill.stage_fd,
                                              owned_fds=(fill.stage_fd,))
            return report['captureVersion']

        try:
            receipt = self.supervisor.record_finalization(namespace, close_admissions=close_admissions,
                                                          request_stop=planned, prove_stopped=proof,
                                                          retain_capture=retain_capture,
                                                          retain_request=graceful['retain_fixture_request'])
        except BaseException:
            if closure_attempted:
                self.peer_fault = True
                self.admission.invalidate()
            raise
        finally:
            if self.supervisor.stop_proved(namespace):
                self.active = None
        result = self.finalization_worker(fill.generation, 'verify-finalization-receipt', json.dumps(receipt))
        if type(result) is dict and set(result) == {'refused'} and re.fullmatch('(FILL|COMPLETION)_[A-Z_]+', str(result['refused'])):
            raise FinalizationRefused(result['refused'])
        if result != {key: receipt[key] for key in ('finalCaptureVersion', 'stopEvidenceVersion')}:
            raise StopUnproven('finalization-record-unavailable')
        return receipt

    def stop_planned(self, namespace, *, expire_before_proof=False):
        observation = None

        def request(owned, started, deadline):
            nonlocal observation
            observation = request_stop(lifecycle, owned, started, deadline)
            if expire_before_proof:
                time.sleep(max(0, deadline - time.monotonic()))

        receipt = self.supervisor.stop_planned(namespace, request)
        return receipt, observation

    def cleanup(self):
        if self.admission is not None:
            self.admission.invalidate()
        try:
            if not lifecycle['cleanup_run'](self.run):
                raise RuntimeError('namespace cleanup unproven')
        finally:
            try:
                with ExitStack() as cleanup:
                    cleanup.callback(capture['Launcher'].cleanup, self)
                    for scope in self.listener_scopes:
                        # The generic launcher hard-kills children. Give each scope its
                        # own stop and reaping path, including on readiness failure.
                        self.children.remove(scope.process)
                        cleanup.callback(scope.stop)
            finally:
                if self.terminal is not None:
                    self.terminal.close()


ENROLLMENT_REFUSALS = ('wrong-enrollment', 'stale-generation', 'lost-authority', 'lost-console')
PLANNED_STOPS = {'graceful-restart': 'cooperative', 'forced-restart': 'stubborn',
                 'fresh-generation-reopen': 'cooperative',
                 'planned-proof-too-late': 'cooperative'}
LISTENER_REFUSALS = ('listener-store-mismatch', 'listener-missing-selected-view', 'listener-crashed-with-detached-child',
                     'listener-invalid-readiness', 'listener-exited-before-start',
                     'stale-listener-generation')
WINDOW_LOSSES = {'window-browser-loss': b'b', 'window-display-loss': b'd'}
WINDOW_REFUSALS = {'window-wrong-pin': 25, 'window-missing-view': 24,
                   'window-seat-unreadable-before-navigation': SEAT_REFUSED,
                   'window-seat-unreadable-at-readiness': SEAT_REFUSED}
SEAT_RESTART_LOSS = 'window-seat-changed-before-restart'
STARTUP_FAULTS = ('peer-loss-during-start', 'listener-loss-before-namespace', 'listener-loss-after-namespace')
LAUNCH_FAILURES = {'terminal-launch-stale': 'launch-stale', 'terminal-hangup-before-launch': 'restart'}
REFRESH_FAILURES = {'terminal-refresh-lost': 'refresh-lost', 'terminal-refresh-malformed': 'refresh-malformed',
                    'terminal-hangup-before-refresh': 'restart'}
ACTIVE_FAULTS = {'active-terminal-hangup': 'console', 'active-authority-loss': 'authority',
                 'active-authority-already-reaped': 'authority'}


class StartupFaultLauncher(NamespaceLauncher):
    def __init__(self, *args, fault, **kwargs):
        super().__init__(*args, **kwargs)
        self.fault = fault

    def start_owned_namespace(self, generation, label, *, workspace=None):
        if self.fault == 'listener-loss-before-namespace':
            stop_listener(self)
        namespace = super().start_owned_namespace(generation, label, workspace=workspace)
        if namespace is not None:
            if self.fault == 'peer-loss-during-start':
                generation.console.kill()
                generation.console.wait(capture['TIMEOUT'])
            elif self.fault == 'listener-loss-after-namespace':
                stop_listener(self)
        return namespace


def refuse_enrollment(launcher, selected, first_stage, case):
    source = selected
    if case == 'wrong-enrollment':
        source = launcher.prepare_approved(case + '-other', 'other')
        assert source.expected == selected.expected
    before = capture['snapshot']((selected, source))
    if launcher.protected and case == 'wrong-enrollment':
        owned_children = len(launcher.children)
        try:
            launcher.stage(selected, source.directory, approved=True)
        except AuthorityReadinessFailure as exc:
            assert str(exc) == 'authority-readiness-invalid'
            assert exc.status == 23
        else:
            raise AssertionError('started protection with the wrong enrollment')
        assert len(launcher.children) == owned_children + 1
        assert launcher.children[-1].poll() == 23
        assert launcher.current is None and launcher.terminal.process is None
        assert not launcher.run.namespaces and not launcher.fills and not first_stage.exists()
        assert capture['snapshot']((selected, source)) == before
        return
    generation = launcher.stage(selected, source.directory, approved=True)
    report = generation.report()
    if case == 'wrong-enrollment':
        assert generation.authority.wait(capture['TIMEOUT']) == 23
        assert report.state == capture['UNAVAILABLE']
    else:
        assert report.state == selected.expected and launcher.peers_live(generation)
        if case == 'stale-generation':
            generation.close_reports()
            for peer in (generation.console, generation.authority):
                peer.kill()
                peer.wait(capture['TIMEOUT'])
            current = launcher.stage(selected, approved=True)
            assert current.report().state == selected.expected and launcher.peers_live(current)
        else:
            peer, survivor = generation.console, generation.authority
            if case == 'lost-authority':
                peer, survivor = survivor, peer
            peer.kill()
            peer.wait(capture['TIMEOUT'])
            assert survivor.poll() is None
    owned_children = len(launcher.children)
    # Exercise the enrollment gate directly so a missing listener cannot mask a regression.
    assert CaptureLauncher.admit_capture(launcher, selected, report, first_stage) is None
    assert len(launcher.children) == owned_children
    assert not launcher.run.namespaces and not launcher.fills and not first_stage.exists()
    assert capture['snapshot']((selected, source)) == before


def exercise_active_peer(launcher, fill, case, selected, before):
    generation = fill.generation
    with launcher.watch_active(fill) as watch:
        try:
            launcher.stop_on_peer_exit(PeerWatch(fill, watch.poller, watch.roles, watch.exited), time.monotonic())
        except RuntimeError as exc:
            assert str(exc) == 'peer watch no longer owns the fill'
        else:
            raise AssertionError('the launcher accepted an unregistered watcher')
        assert launcher.stop_on_peer_exit(watch, time.monotonic() + 0.05) == ()
        assert launcher.active is fill
        lifecycle['alive_at_fault'](fill.namespace)
        if case == 'restart':
            return

        stale = launcher.refresh(generation)
        assert stale.state == selected.expected
        lifecycle['alive_at_fault'](fill.namespace)
        deadline = time.monotonic() + lifecycle['STOP_BOUND']
        peer = ACTIVE_FAULTS[case]
        if peer == 'console':
            launcher.terminal.close()
        else:
            generation.authority.kill()
        if case != 'active-authority-already-reaped':
            assert launcher.stop_on_peer_exit(watch, deadline) == (peer,)
    if case == 'active-authority-already-reaped':
        generation.authority.wait(max(0, deadline - time.monotonic()))
        with launcher.watch_active(fill) as watch:
            assert watch.exited == ('authority',)
            assert launcher.stop_on_peer_exit(watch, deadline) == ('authority',)
    assert launcher.peer_fault and launcher.active is None and fill.child.poll() is not None
    assert launcher.prove_stopped(fill.namespace, deadline)
    survivor = generation.authority if peer == 'console' else generation.console
    assert survivor.poll() is None and launcher.listener_ready(generation)
    children = len(launcher.children)
    replacement = selected.directory.parent / 'stage-restart'
    assert launcher.admit_capture(selected, stale, replacement) is None
    try:
        launcher.stage(selected, approved=True)
    except RuntimeError as exc:
        assert str(exc) == 'peer fault is latched'
    else:
        raise AssertionError('the stopped run prepared a new generation')
    assert len(launcher.children) == children and not replacement.exists()
    assert launcher.fills == [fill] and launcher.run.namespaces == [fill.namespace]
    assert capture['snapshot']((selected,)) == before


FINALIZATION_STOPS = {'graceful-finalization': 'cooperative', 'forced-finalization': 'stubborn'}


def exercise_reopen(launcher, first, first_stage, expected, before):
    """Trusted fixture adapters. No F5 enrollment or new decision on restart."""
    old = first.generation
    terminal, listener = launcher.terminal, launcher.listener
    directory = first_stage.parent
    authority = old.enrollment
    launcher.supervisor.bind_reopen(first.namespace, old, launcher.admission, listener)

    def planned(owned, started, deadline):
        return request_stop(lifecycle, owned, started, deadline)['stopPath']

    def retire(previous):
        assert previous is old and first.child.returncode is not None
        stop_listener(launcher)
        launcher.listener = None
        terminal.close()
        old.console.wait(capture['TIMEOUT'])
        # This fixed worker has no in-flight decision or independent writers.
        # A real authority requires separate reconciliation of unknown outcomes.
        if old.authority.poll() is None:
            old.authority.terminate()
        old.authority.wait(capture['TIMEOUT'])
        launcher.active = None
        return capture['snapshot']((authority,)) == before

    def stage(*, operation, decision_mode):
        assert (operation, decision_mode) == ('reopen', 'H3')
        assert not listener.alive() and terminal.closed
        launcher.check_runtime()
        (first_stage / 'plan.js').write_bytes(b'changed previous stage\n')
        # The pinned fixture selection stands in for an outside F5 reopen.
        selected = capture['Enrollment'](directory / 'history', 'selected',
                                         json.loads((directory / 'expected.json').read_bytes()))
        return launcher.stage(selected, approved=True)

    generation = launcher.supervisor.reopen(first.namespace, old, request_stop=planned, retire=retire, stage=stage)
    assert generation is not old and generation.enrollment is not authority
    assert generation.authority is not old.authority and generation.console is not old.console
    assert launcher.terminal is not terminal and launcher.terminal.owns(generation)
    report = launcher.initial_report(generation)
    assert report.sequence == 0 and report.origin is generation
    selected = generation.enrollment
    launcher.stage_listener(selected)
    launcher.require_listener(generation, phase='replacement')
    assert launcher.listener is not listener and launcher.listener.generation is generation
    next_stage = directory / 'stage-reopen'
    assert launcher.admit_capture(selected, report, next_stage) == expected
    second = launcher.active
    assert second.generation is generation and second.namespace['pidNs'] != first.namespace['pidNs']
    assert all(not os.path.samefile(first_stage / name, next_stage / name) for name in capture['MEMBERS'])
    launcher.supervisor.stop(second.namespace)
    assert capture['snapshot']((selected,)) == before


def exercise(node, scratch, case, check_runtime=None, *, protected=False, chrome_pin=None):
    if check_runtime is not None:
        check_runtime()
    finalization = case in FINALIZATION_STOPS
    stop_mode = FINALIZATION_STOPS[case] if finalization else PLANNED_STOPS.get(case)
    options = {'protected': protected, 'terminal_mode': LAUNCH_FAILURES.get(case, REFRESH_FAILURES.get(case, 'restart')),
               'chrome_pin': '0' * 64 if case == 'window-wrong-pin' else chrome_pin, 'finalization': finalization}
    if case in STARTUP_FAULTS:
        launcher = StartupFaultLauncher(node, scratch, check_runtime, stop_mode, fault=case, **options)
    else:
        launcher = NamespaceLauncher(node, scratch, check_runtime, stop_mode, **options)
    try:
        selected = launcher.prepare_approved(case, 'selected', finalization=finalization)
        directory = selected.directory.parent
        first_stage = directory / 'stage-first'
        if case in ENROLLMENT_REFUSALS:
            refuse_enrollment(launcher, selected, first_stage, case)
            return
        candidate = directory / 'candidate'
        expected = {name: sha256((candidate / name).read_bytes()).hexdigest()
                    for name in capture['MEMBERS']}
        (candidate / 'plan.js').write_bytes(b'changed live workspace\n')
        before = capture['snapshot']((selected,))
        generation = launcher.stage(selected, approved=True)
        initial = launcher.initial_report(generation)
        if protected:
            terminal = launcher.terminal
            terminal_host['check_terminal'](terminal.master, terminal.slave, generation)
            terminal_host['expect_terminal'](terminal.master, b'SKELETON STRICT CONTROL\r\n',
                                            terminal=terminal, phase='initial-banner')
            terminal_host['read_console_status'](terminal.master, selected.expected,
                                                terminal=terminal, phase='initial-status')
            binding = None
            if case == 'listener-store-mismatch':
                binding = {**selected.expected, 'reviewVersion': '0' * 64}
            role = {'listener-invalid-readiness': 'invalid-listener-ready',
                    'listener-missing-selected-view': 'listener-missing-selected-view',
                    'listener-crashed-with-detached-child': 'listener-crashed-with-detached-child',
                    'window-missing-view': 'protected-window-missing-view',
                    'window-seat-unreadable-before-navigation': 'protected-window-seat-prelaunch-loss',
                    'window-seat-unreadable-at-readiness': 'protected-window-seat-startup-loss'}.get(
                        case, 'decision-listener')
            launcher.stage_listener(selected, binding=binding, role=role)
            if case == 'listener-store-mismatch':
                assert launcher.children[-1].wait(capture['TIMEOUT']) != 0
                assert launcher.listener is None
            elif case == 'listener-invalid-readiness':
                assert launcher.children[-1].wait(capture['TIMEOUT']) == 0
                assert launcher.listener is None
            elif case == 'listener-missing-selected-view':
                assert launcher.children[-1].wait(capture['TIMEOUT']) == 23
                assert launcher.listener is None
            elif case == 'listener-crashed-with-detached-child':
                assert launcher.children[-1].wait(LISTENER_SCOPE_TIMEOUT) == 128 + signal.SIGKILL
                child_pid = int((scratch / 'listener-scope-test-child').read_text())
                assert not (Path('/proc') / str(child_pid)).exists()
                assert launcher.listener is None
            elif case in WINDOW_REFUSALS:
                scope = launcher.listener_scopes[-1]
                assert scope.process.wait(LISTENER_SCOPE_TIMEOUT) == WINDOW_REFUSALS[case]
                assert launcher.listener_refusal == WINDOW_STARTUP_REFUSALS[WINDOW_REFUSALS[case]]
                assert launcher.listener is None
                before_display = ('window-wrong-pin', 'window-seat-unreadable-before-navigation')
                assert (scope.window.profile / 'display-slot').exists() == (case not in before_display)
                scope.stop()
                assert not scope.window.profile.exists()
            else:
                launcher.require_listener(generation)
            if case == 'window-replaced-generation':
                old = launcher.listener.scope.window
                generation = launcher.stage(selected, approved=True)
                terminal = launcher.terminal
                initial = launcher.initial_report(generation)
                terminal_host['check_terminal'](terminal.master, terminal.slave, generation)
                terminal_host['expect_terminal'](terminal.master, b'SKELETON STRICT CONTROL\r\n',
                                                terminal=terminal, phase='replacement-banner')
                terminal_host['read_console_status'](terminal.master, selected.expected,
                                                    terminal=terminal, phase='replacement-status')
                assert not old.profile.exists()
                launcher.stage_listener(selected)
                launcher.require_listener(generation, phase='replacement')
                assert launcher.listener.scope.window is not old
        if case == 'listener-exited-before-start':
            stop_listener(launcher)
        if case == 'stale-listener-generation':
            stale_listener = launcher.listener
            # Hold the old listener open to test its binding independently of disposal.
            launcher.listener = None
            generation = launcher.stage(selected, approved=True)
            launcher.listener = stale_listener
            initial = launcher.initial_report(generation)
            assert launcher.peers_live(generation)
            assert stale_listener.responds()
        if case in (*LISTENER_REFUSALS, *WINDOW_REFUSALS):
            children = len(launcher.children)
            assert launcher.admit_capture(selected, initial, first_stage) is None
            assert len(launcher.children) == children and not launcher.run.namespaces and not first_stage.exists()
            if case == 'stale-listener-generation':
                launcher.stage(selected, approved=True)
                assert launcher.listener is None and stale_listener.process.poll() is not None
            assert capture['snapshot']((selected,)) == before
            return
        initial_listener = launcher.listener
        window_comparison = None
        if protected and case == 'restart' and chrome_pin is None:
            # Readiness above observed the selected stored view on this listener.
            launcher.require_listener(generation)
            check_review_listener = runpy.run_path(str(HERE / 'strict-link-reach-probe.py'))['check_review_listener']
            check_review_listener(directory, initial_listener.port)
            launcher.require_listener(generation)
        if case == 'restart' and initial_listener is not None and initial_listener.scope.window is not None:
            window_comparison = initial_listener.scope.window.comparison()
            assert window_comparison['captureVersion'] == selected.expected['captureVersion']
            assert len(window_comparison['phrase'].split()) == 5
        if case in LAUNCH_FAILURES:
            if case == 'terminal-hangup-before-launch':
                hangup_terminal(launcher, generation)
            children = len(launcher.children)
            assert launcher.admit_capture(selected, initial, first_stage) is None
            if case == 'terminal-launch-stale':
                assert launcher.peers_live(generation) and launcher.listener_ready(generation)
                assert generation.launch.reader.closed and generation.launch.request.closed
            assert len(launcher.children) == children and not launcher.run.namespaces and not first_stage.exists()
            assert capture['snapshot']((selected,)) == before
            return
        admitted = launcher.admit_capture(selected, initial, first_stage)
        if case in STARTUP_FAULTS:
            assert admitted is None and not launcher.fills and launcher.active is None
            assert generation.authority.poll() is None and first_stage.is_dir()
            if case == 'listener-loss-before-namespace':
                assert not launcher.run.namespaces
            else:
                owned, = launcher.run.namespaces
                assert owned['process'].poll() is not None
                assert launcher.prove_stopped(owned, time.monotonic() + lifecycle['STOP_BOUND'])
            assert capture['snapshot']((selected,)) == before
            return
        assert admitted == expected
        first = launcher.active
        if case == 'fresh-generation-reopen':
            exercise_reopen(launcher, first, first_stage, expected, before)
            return
        if finalization:
            borrowed = NamespaceFill(first.generation, first.child, first.namespace, first.stage_fd)
            try:
                launcher.finalize_active(borrowed)
            except StopUnproven as exc:
                assert str(exc) == 'finalization-fill-unavailable'
            else:
                raise AssertionError('borrowed fill finalized')
            assert first.child.poll() is None and capture['snapshot']((selected,)) == before
            plan = first_stage / 'plan.js'
            original = plan.read_bytes()
            changed = original.replace(b'\nthrow Error("SKEL_TODO");\n', b'\nreturn 2;\n', 1)
            assert changed != original
            plan.write_bytes(changed)
            receipt = launcher.finalize_active(first)
            assert receipt['kind'] == 'recorded' and receipt['generationSequence'] == 1
            assert receipt['finalCaptureVersion'] != selected.expected['captureVersion']
            assert first.child.returncode is not None and launcher.active is None
            assert not launcher.restart_proved(first, initial, receipt)
            assert launcher.admit_capture(selected, initial, directory / 'stage-after-finalize', receipt) is None
            assert not (directory / 'stage-after-finalize').exists()
            try:
                launcher.finalize_active(first)
            except StopUnproven as exc:
                assert str(exc) == 'finalization-fill-unavailable'
            else:
                raise AssertionError('finalized fill was used twice')
            return
        if protected and (case == 'restart' or case in ACTIVE_FAULTS):
            exercise_active_peer(launcher, first, case, selected, before)
            if case in ACTIVE_FAULTS:
                return
        namespace = first.namespace
        fresh = None

        if case == 'planned-proof-too-late':
            try:
                launcher.stop_planned(namespace, expire_before_proof=True)
            except StopUnproven as error:
                assert str(error) == 'stop-deadline-unavailable'
            else:
                raise AssertionError('late planned stop minted a restart receipt')
            stop = None
        elif stop_mode is not None:
            stop, observation = launcher.stop_planned(namespace)
            if stop_mode == 'cooperative':
                assert observation['stopPath'] == 'graceful' and observation['workerAcknowledgedTerm']
            else:
                assert observation['stopPath'] == 'forced' and observation['workerAliveAtGraceEnd']
            (first_stage / 'plan.js').write_bytes(b'changed previous stage\n')
        elif case == 'partial-stop':
            lifecycle['selective_child_stop'](namespace)
            assert lifecycle['exited'](namespace['members']['child']['fd'], 0.5)
            try:
                launcher.supervisor.confirm(namespace, time.monotonic() + 0.1)
            except lifecycle['Unproven'] as error:
                assert {'init', 'worker', 'escapee'}.issubset(error.args[0]['alive'])
                assert error.args[0]['remaining'] >= 3
            else:
                raise AssertionError('partial stop minted a restart receipt')
            stop = None
        else:
            if case == 'report-before-stop':
                fresh = launcher.refresh(generation)
                assert fresh is not None and first.child.poll() is None
            stop = launcher.supervisor.stop(namespace)
            (first_stage / 'plan.js').write_bytes(b'changed previous stage\n')
            if case == 'borrowed-namespace-stop':
                unrelated = launcher.start_owned_namespace(generation, 'unrelated')
                assert unrelated is not None
                stop = launcher.supervisor.stop(unrelated)

        if fresh is None:
            if case == 'terminal-hangup-before-refresh':
                hangup_terminal(launcher, generation)
            fresh = launcher.refresh(generation)
        if case in REFRESH_FAILURES:
            assert fresh is None
            if case != 'terminal-hangup-before-refresh':
                assert launcher.peers_live(generation) and launcher.listener_ready(generation)
        else:
            assert fresh.state == selected.expected and launcher.peers_live(generation)
        if case == 'terminal-hangup-after-refresh':
            hangup_terminal(launcher, generation)
        if case == 'listener-exited-before-restart':
            stop_listener(launcher)
        if case in WINDOW_LOSSES:
            scope = launcher.listener.scope
            scope.window.control.sendall(WINDOW_LOSSES[case])
            assert scope.process.wait(LISTENER_SCOPE_TIMEOUT) == 23
            scope.stop()
            assert not scope.window.profile.exists()
        if case == SEAT_RESTART_LOSS:
            seat_scope = launcher.listener.scope
            seat_scope.window.replace_fixture_seat()
        next_stage = directory / 'stage-restart'
        if case in ('restart', 'graceful-restart', 'forced-restart', 'window-replaced-generation'):
            assert launcher.admit_capture(selected, fresh, next_stage, stop) == expected
            second = launcher.active
            assert len(launcher.fills) == 2 and second.generation is generation
            assert second.child is not first.child and second.namespace['pidNs'] != namespace['pidNs']
            assert launcher.peers_live(generation)
            if protected:
                assert launcher.listener is initial_listener
                assert launcher.terminal is terminal and launcher.listener_ready(generation)
                if window_comparison is not None:
                    assert launcher.listener.scope.window.comparison() == window_comparison
                terminal_host['read_console_status'](terminal.master, selected.expected,
                                                    terminal=terminal, phase='post-restart-status')
            for name in capture['MEMBERS']:
                assert not os.path.samefile(first_stage / name, next_stage / name)
            launcher.supervisor.stop(second.namespace)
        else:
            count = len(launcher.run.namespaces)
            children = len(launcher.children)
            assert launcher.admit_capture(selected, fresh, next_stage, stop) is None
            assert launcher.fills == [first] and len(launcher.run.namespaces) == count
            assert len(launcher.children) == children and not next_stage.exists()
            if case == SEAT_RESTART_LOSS:
                assert launcher.listener_refusal == 'seat-continuity-refused'
                assert seat_scope.process.wait(LISTENER_SCOPE_TIMEOUT) == SEAT_REFUSED
                seat_scope.stop()
                assert not seat_scope.window.profile.exists()
            if case == 'partial-stop':
                assert not lifecycle['exited'](namespace['members']['escapee']['fd'])
        assert capture['snapshot']((selected,)) == before
    finally:
        launcher.cleanup()


def stop_listener(launcher):
    launcher.listener.scope.stop()


def hangup_terminal(launcher, generation):
    launcher.terminal.close()
    assert generation.console.wait(capture['TIMEOUT']) == 0
    assert generation.authority.poll() is None and launcher.listener_ready(generation)


def desktop_isolation_preflight():
    if platform.machine() != 'x86_64':
        return {'ok': False, 'strictState': 'unverified', 'code': 'desktop-policy-arch-unavailable'}, 2
    scratch = Path(tempfile.mkdtemp(prefix='strict-desktop-isolation-')).resolve()
    run = lifecycle['Run'](scratch)
    passed = False
    phase = 'namespace-start'
    try:
        namespace = lifecycle['start_namespace'](run, 'desktop-policy', desktop_policy=True)
        phase = 'namespace-stop'
        lifecycle['stop_namespace'](namespace)
        phase = 'namespace-stop-proof'
        lifecycle['prove_stopped'](namespace, time.monotonic() + lifecycle['STOP_BOUND'],
                                   extra=[('wrapper', namespace['outerFd'])])
        passed = True
    except (AssertionError, RuntimeError, ValueError, OSError, lifecycle['Unproven']):
        pass
    finally:
        cleaned = lifecycle['cleanup_run'](run) and (not run.processes or bool(run.namespaces))
        if cleaned:
            shutil.rmtree(scratch)
        else:
            print('Desktop isolation cleanup unproven. Retained scratch at ' + str(scratch), file=sys.stderr)
    if not cleaned:
        return {'ok': False, 'strictState': 'unverified', 'code': 'desktop-policy-cleanup-unproven'}, 1
    if not passed:
        return {'ok': False, 'strictState': 'unverified', 'code': 'desktop-policy-evidence-unavailable',
                'phase': phase, 'cleanupProven': True}, 1
    return {'ok': True, 'strictState': 'unverified', 'code': 'desktop-policy-preflight-passed',
            'vsockCreationDenied': True, 'seccompFilterObserved': True, 'cleanupProven': True}, 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--node', required=True)
    parser.add_argument('--node-sha256', required=True)
    parser.add_argument('--bwrap-sha256', required=True)
    parser.add_argument('--runtime-receipt', type=Path,
                        help='require the preselected canonical fixture receipt before admission')
    parser.add_argument('--terminal-worker-sha256', help='independently selected terminal entrypoint pin')
    parser.add_argument('--protected-launcher', action='store_true',
                        help='require a runtime receipt and also exercise enrollment and peer refusals')
    parser.add_argument('--protected-finalization', action='store_true',
                        help='run the protected launcher finalization cases with the same runtime pins')
    parser.add_argument('--chrome-sha256', help='exercise the protected window with a pinned Chrome ELF')
    parser.add_argument('--desktop-isolation-preflight', action='store_true',
                        help='verify the owned sandbox desktop isolation policy without opening a window')
    args = parser.parse_args()
    if args.protected_finalization and (not args.protected_launcher or args.chrome_sha256 is not None
                                        or args.desktop_isolation_preflight):
        parser.error('protected finalization requires the protected launcher without a browser or preflight override')
    if (sys.platform != 'linux' or sys.flags.optimize
            or Path(sys.executable).resolve() != Path('/usr/bin/python3').resolve()
            or not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal')):
        parser.error('requires system Linux Python, pidfd support and assertions enabled')
    pin = runpy.run_path(str(HERE / 'strict-client-probe.py'))['validate_pin']
    node, _, node_error = pin(args.node, args.node_sha256, 'node')
    _, _, bwrap_error = pin('/usr/bin/bwrap', args.bwrap_sha256, 'bwrap')
    if node_error or bwrap_error:
        parser.error('fixture executable pin refused')
    if args.desktop_isolation_preflight:
        if (args.protected_launcher or args.chrome_sha256 is not None or args.runtime_receipt is not None
                or args.terminal_worker_sha256 is not None):
            parser.error('desktop isolation preflight only accepts the executable pins')
        result, status = desktop_isolation_preflight()
        print(json.dumps(result))
        raise SystemExit(status)
    try:
        chrome_pin = args.chrome_sha256
        if chrome_pin is not None:
            if not args.protected_launcher:
                raise RuntimeRefused('protected-launcher-required-for-window')
            if len(chrome_pin) != 64 or any(c not in '0123456789abcdef' for c in chrome_pin):
                raise RuntimeRefused('chrome-pin-invalid')
            try:
                mount = subprocess.run(['/usr/bin/stat', '-f', '-c', '%T', WINDOW_ROOT],
                                       timeout=2, capture_output=True, env={}, check=True)
            except (OSError, subprocess.SubprocessError) as exc:
                raise RuntimeRefused('window-profile-tmpfs-unavailable') from exc
            if mount.stdout.strip() != b'tmpfs':
                raise RuntimeRefused('window-profile-tmpfs-unavailable')
        if args.protected_launcher and args.runtime_receipt is None:
            raise RuntimeRefused('runtime-selection-required')
        terminal_pin = args.terminal_worker_sha256
        if args.protected_launcher and (terminal_pin is None or len(terminal_pin) != 64
                                        or any(c not in '0123456789abcdef' for c in terminal_pin)):
            raise RuntimeRefused('terminal-entrypoint-pin-required')
        selection = read_runtime_selection(args.runtime_receipt) if args.runtime_receipt is not None else None
    except RuntimeRefused as exc:
        print(json.dumps({'ok': False, 'strictState': 'unverified', 'code': str(exc)}))
        raise SystemExit(2)
    scratch = Path(tempfile.mkdtemp(prefix='strict-namespace-admission-')).resolve()
    check_runtime = (runtime_check(selection, node, scratch, terminal_pin=terminal_pin)
                     if args.runtime_receipt is not None else None)
    cases = ('restart', 'partial-stop', 'borrowed-namespace-stop', 'report-before-stop')
    if args.protected_launcher:
        cases += ENROLLMENT_REFUSALS + STARTUP_FAULTS + tuple(PLANNED_STOPS)
        cases += LISTENER_REFUSALS + ('listener-exited-before-restart',)
        cases += tuple(LAUNCH_FAILURES) + tuple(REFRESH_FAILURES) + ('terminal-hangup-after-refresh',)
        cases += tuple(ACTIVE_FAULTS)
    if chrome_pin is not None:
        cases = ('restart', 'window-replaced-generation', 'listener-store-mismatch',
                 'stale-listener-generation', 'listener-exited-before-restart', *WINDOW_REFUSALS, *WINDOW_LOSSES,
                 SEAT_RESTART_LOSS)
    if args.protected_finalization:
        cases = tuple(FINALIZATION_STOPS)
    try:
        for case in cases:
            exercise(node, scratch, case, check_runtime, protected=args.protected_launcher, chrome_pin=chrome_pin)
    except FinalizationReportTimeout as exc:
        print('Fixture refused. Retained scratch at ' + str(scratch), file=sys.stderr)
        if hasattr(exc, 'cleanup_error'):
            raise
        print(json.dumps({'ok': False, 'strictState': 'unverified', 'code': str(exc), 'case': case,
                          'phase': exc.role, **exc.progress}))
        raise SystemExit(1)
    except ListenerReadinessTimeout as exc:
        print('Fixture refused. Retained scratch at ' + str(scratch), file=sys.stderr)
        print(json.dumps({'ok': False, 'strictState': 'unverified', 'code': str(exc), 'case': case,
                          'phase': exc.phase, **exc.progress}))
        raise SystemExit(1)
    except AuthorityReadinessFailure as exc:
        print('Fixture refused. Retained scratch at ' + str(scratch), file=sys.stderr)
        print(json.dumps({'ok': False, 'strictState': 'unverified', 'code': str(exc), 'case': case,
                          'phase': 'authority-startup', 'authorityAgeMs': exc.age_ms,
                          'authorityExitStatus': exc.status}))
        raise SystemExit(1)
    except terminal_host['TerminalReadFailure'] as exc:
        print('Fixture refused. Retained scratch at ' + str(scratch), file=sys.stderr)
        print(json.dumps({'ok': False, 'strictState': 'unverified', 'code': str(exc), 'case': case,
                          'phase': exc.phase, 'consoleAgeMs': exc.age_ms, 'consoleExitStatus': exc.status,
                          **exc.read_progress}))
        raise SystemExit(1)
    except RuntimeRefused as exc:
        code = str(exc)
        failed_window = isinstance(exc, WindowReadinessRefused) and not exc.unavailable
        if failed_window or code == 'runtime-observation-cleanup-unproven':
            print('Fixture refused. Retained scratch at ' + str(scratch), file=sys.stderr)
        else:
            shutil.rmtree(scratch)
        result = {'ok': False, 'strictState': 'unverified', 'code': code}
        if isinstance(exc, WindowReadinessRefused):
            result.update(case=case, phase=exc.phase)
        print(json.dumps(result))
        raise SystemExit(1 if failed_window else 2)
    except BaseException:
        print('Fixture failed. Retained scratch at ' + str(scratch), file=sys.stderr)
        raise
    shutil.rmtree(scratch)
    print(json.dumps({'ok': True, 'strictState': 'unverified', 'cases': cases,
                      **({'protectedFinalizationChecked': True} if args.protected_finalization
                         else {'durableBytesUnchanged': True}),
                      'runtimeReceiptChecked': check_runtime is not None,
                      'terminalPinChecked': check_runtime is not None and terminal_pin is not None,
                      **({'storedViewNetworkIsolationChecked': True}
                         if args.protected_launcher and chrome_pin is None and not args.protected_finalization else {}),
                      **({'protectedWindowChecked': True, 'x11SocketDirectory': x11_slot['socket_directory_label'](),
                          'seatBindingEvidence': 'synthetic'}
                         if chrome_pin is not None else {})}))


if __name__ == '__main__':
    main()
