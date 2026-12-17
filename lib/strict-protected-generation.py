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
        for pipe in (self.reader, self.launch, self.restart):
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


def stage_generation(enrollment, launch_authority, launch_console, *, reconcile_history,
                     refresh=False, launch_check=False):
    """Reconcile before opening either peer, including after supervisor loss.

    The outside host must consult independent, current evidence for this
    enrollment. Return literal True only if all earlier mutations are settled.
    Neither a new supervisor's empty ledger nor a matching receipt alone is
    sufficient. Keep writers excluded through staging and admission.
    """
    if enrollment is None or not callable(reconcile_history) or reconcile_history(enrollment) is not True:
        raise RuntimeError('store-outcome-unknown')
    with ExitStack() as peers, ExitStack() as reports:
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        peers.enter_context(left)
        peers.enter_context(right)
        descriptors = {os.readlink(f'/proc/self/fd/{left.fileno()}')}
        authority = launch_authority(left.fileno())
        left.close()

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

        descriptors.update(os.readlink(f'/proc/self/fd/{fd}') for fd in console_fds)
        console = launch_console(console_fds)
        generation = Generation(enrollment, authority, console, reader, frozenset(descriptors),
                                reconcile_history=reconcile_history, launch=launch, restart=restart)
        peers.close()
        reports.pop_all()  # Generation owns the readiness pipes after setup succeeds.
        return generation
