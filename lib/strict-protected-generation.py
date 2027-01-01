"""Host-owned Linux descriptors and readiness reports for a protected generation."""
from __future__ import annotations

from contextlib import ExitStack
from dataclasses import dataclass
import json
import os
import secrets
import select
import socket
from subprocess import Popen
import time
from typing import BinaryIO, Callable

MAX_REPORT = 512
TIMEOUT = 6
# What the console sends once the person's confirmed end was answered with
# admissions-revoked. Also in strict-launcher-console-worker.mjs.
END_FRAME = b'end-confirmed\n'


class ReportTimeout(RuntimeError):
    def __init__(self, message, *, bytes_read=0, eof=False):
        super().__init__(message)
        self.bytes_read = bytes_read
        self.eof = eof


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate report key')
        result[key] = value
    return result


def _invalid_constant(value):
    raise ValueError(f'invalid JSON constant: {value}')


def read_json(reader, *, timeout=TIMEOUT):
    """Read exactly one UTF-8 JSON object through EOF before the deadline."""
    data = bytearray()
    deadline = time.monotonic() + timeout
    while True:
        remaining = deadline - time.monotonic()
        if (remaining <= 0 or not select.select([reader], [], [], remaining)[0]
                or time.monotonic() >= deadline):
            raise ReportTimeout('missing report EOF', bytes_read=len(data))
        chunk = os.read(reader.fileno(), MAX_REPORT + 1 - len(data))
        if not chunk:
            report = json.loads(data.decode('utf-8'), object_pairs_hook=_unique_object,
                                parse_constant=_invalid_constant)
            if not isinstance(report, dict):
                raise ValueError('report must be a JSON object')
            if time.monotonic() >= deadline:
                raise ReportTimeout('missing report EOF', bytes_read=len(data), eof=True)
            return report
        data.extend(chunk)
        if len(data) > MAX_REPORT:
            raise RuntimeError('oversize report')


@dataclass
class _Challenge:
    request: BinaryIO
    reader: BinaryIO

    def observe(self, generation, sequence):
        # Each pair is private to one console, generation and step. Even a
        # failed exchange consumes both ends. A buffered old state cannot
        # answer a challenge generated only after the host's prerequisites.
        with self.reader:
            with self.request:
                nonce = secrets.token_bytes(32)
                requested_at = time.monotonic_ns()
                if self.request.write(nonce) != len(nonce):
                    raise RuntimeError('incomplete readiness request')
            reply = read_json(self.reader)
            if (set(reply) != {'challenge', 'state'} or reply['challenge'] != nonce.hex()
                    or type(reply['state']) is not dict):
                raise ValueError('invalid readiness reply')
            return Report(generation, reply['state'], sequence=sequence, requested_at=requested_at)

    def close(self):
        self.request.close()
        self.reader.close()


class _EndReport:
    """This generation's own pipe for one fixed frame. The console is the only
    writer. Only the whole frame, through end of file, says the person ended it."""

    def __init__(self, reader):
        self.reader, self._data, self._answer = reader, b'', None

    def poll(self, seconds=0):
        """'ended', 'absent' (closed without a byte) or 'invalid', each final. None
        while the console could still send the rest. Never waits past `seconds`."""
        until = time.monotonic() + seconds
        while self._answer is None:
            if not select.select([self.reader], [], [], max(0, until - time.monotonic()))[0]:
                return None
            chunk = os.read(self.reader.fileno(), len(END_FRAME) + 1 - len(self._data))
            self._data += chunk
            if not chunk:
                self._answer = {b'': 'absent', END_FRAME: 'ended'}.get(self._data, 'invalid')
            elif not END_FRAME.startswith(self._data):
                self._answer = 'invalid'
        return self._answer

    def final(self, seconds=0):
        """The answer to stop with. Half a frame is never an absent one."""
        if self.poll(seconds) is None:
            self._answer = 'invalid' if self._data else 'absent'
        return self._answer

    def close(self):
        self.reader.close()


@dataclass(eq=False)
class Generation:
    enrollment: object
    authority: Popen
    console: Popen
    reader: BinaryIO
    descriptors: frozenset
    reconcile_history: Callable[[object], bool]
    consumed: bool = False
    launch: _Challenge | None = None
    restart: _Challenge | None = None
    end: _EndReport | None = None

    def report(self):
        with self.reader:
            return Report(self, read_json(self.reader))

    def launch_report(self):
        if self.launch is None:
            raise RuntimeError('generation has no launch pipe')
        return self.launch.observe(self, 0)

    def fresh_report(self):
        if self.restart is None:
            raise RuntimeError('generation has no refresh pipe')
        return self.restart.observe(self, 1)

    def close_reports(self):
        for pipe in (self.reader, self.launch, self.restart, self.end):
            if pipe is not None:
                pipe.close()


@dataclass(frozen=True)
class Report:
    origin: Generation
    state: dict
    sequence: int = 0
    requested_at: int | None = None


def _pipe(peers, reports, *, parent_reads):
    read_fd, write_fd = os.pipe()
    parent_fd, child_fd = (read_fd, write_fd) if parent_reads else (write_fd, read_fd)
    peers.callback(os.close, child_fd)
    try:
        parent = os.fdopen(parent_fd, 'rb' if parent_reads else 'wb', buffering=0)
    except BaseException:
        os.close(parent_fd)
        raise
    return reports.enter_context(parent), child_fd


class AuthorityStage:
    """An authority that is running with no console yet. It owns the console's end of their socket.

    stage_console takes that end, once, whether or not it succeeds. If no console
    is ever staged, the owner must close() this: the end is the only one left, so the
    authority then reads end of file, unless a child forked without exec still has
    a copy. close() never stops the authority's process. That belongs to whoever
    launched it. Use a stage from one thread only.
    """

    def __init__(self, enrollment, authority, reconcile_history, console_end, descriptors):
        self.enrollment, self.authority, self.reconcile_history = enrollment, authority, reconcile_history
        self.descriptors = frozenset(descriptors)  # the authority's own, already closed here
        self._console_end = console_end

    def _take(self):
        console_end, self._console_end = self._console_end, None
        if console_end is None:
            raise RuntimeError('console already staged or stage closed')
        return console_end

    def close(self):
        console_end, self._console_end = self._console_end, None
        if console_end is not None:
            console_end.close()

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        self.close()


def stage_authority(enrollment, launch_authority, *, reconcile_history):
    """Reconcile before opening either peer, including after supervisor loss.

    The outside host must consult independent, current evidence for this
    enrollment. Return literal True only if all earlier mutations are settled.
    Neither a new supervisor's empty ledger nor a matching receipt alone is
    sufficient. Keep writers excluded through staging and admission: from this
    call, through stage_console, which doesn't check again, to LaunchAdmission.admit,
    which does.
    """
    if enrollment is None or not callable(reconcile_history) or reconcile_history(enrollment) is not True:
        raise RuntimeError('store-outcome-unknown')
    with ExitStack() as peers:
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        peers.enter_context(left)
        peers.enter_context(right)
        descriptors = {os.readlink(f'/proc/self/fd/{left.fileno()}')}
        authority = launch_authority(left.fileno())
        left.close()
        stage = AuthorityStage(enrollment, authority, reconcile_history, right, descriptors)
        peers.pop_all()  # The stage owns the console's end after setup succeeds.
        return stage


def stage_console(stage, launch_console, *, refresh=False, launch_check=False, end_report=False):
    """Start the console on the stage's end of the socket and build the Generation.

    Uses the stage up even on failure: a second console must never join an
    authority that the first one may have reached.
    """
    try:  # Not its type: each phase adapter loads its own copy of this file.
        take, enrollment, authority = stage._take, stage.enrollment, stage.authority
        reconcile_history, descriptors = stage.reconcile_history, set(stage.descriptors)
    except AttributeError:
        raise RuntimeError('authority stage unavailable') from None
    with ExitStack() as peers, ExitStack() as reports:
        right = peers.enter_context(take())
        reader, write = _pipe(peers, reports, parent_reads=True)
        console_fds = (right.fileno(), write)

        def challenge():
            nonlocal console_fds
            request, signal_read = _pipe(peers, reports, parent_reads=False)
            response, response_write = _pipe(peers, reports, parent_reads=True)
            console_fds += (signal_read, response_write)
            return _Challenge(request, response)

        restart = challenge() if refresh else None
        launch = challenge() if launch_check else None
        end = None
        if end_report:
            end_reader, end_write = _pipe(peers, reports, parent_reads=True)
            console_fds += (end_write,)
            end = _EndReport(end_reader)

        descriptors.update(os.readlink(f'/proc/self/fd/{fd}') for fd in console_fds)
        console = launch_console(console_fds)
        generation = Generation(enrollment, authority, console, reader, frozenset(descriptors),
                                reconcile_history=reconcile_history, launch=launch, restart=restart, end=end)
        peers.close()
        reports.pop_all()  # Generation owns the readiness pipes after setup succeeds.
        return generation


def stage_generation(enrollment, launch_authority, launch_console, *, reconcile_history,
                     refresh=False, launch_check=False):
    """stage_authority, then stage_console, for a host that starts both at once."""
    with stage_authority(enrollment, launch_authority, reconcile_history=reconcile_history) as stage:
        return stage_console(stage, launch_console, refresh=refresh, launch_check=launch_check)
