"""Owned Linux host filter. Only validated plain text may leave push()."""
import os
from pathlib import Path
import select
import struct
import subprocess
import time

WITHHELD_KINDS = (None, "osc", "dcs", "apc", "pm", "sos", "csi", "escape")
MAX_SAFE_INTEGER = (1 << 53) - 1
STATUS_QUERY = b"\xff\xff"


def _decode_status(raw):
    kind, count = struct.unpack(">BQ", raw)
    if kind == 0 and count == 0:
        return None
    if 0 < kind < len(WITHHELD_KINDS) and count <= MAX_SAFE_INTEGER:
        return WITHHELD_KINDS[kind], count
    raise RuntimeError("relay-filter-corrupt")


class RelayTextFilter:
    """One pinned Node child and one stateful parser, used serially by a relay.

    node and script must be absolute trusted, pinned paths. close() must succeed
    before the owner removes the scratch directory containing those paths.
    """

    def __init__(self, node, script):
        if not Path(node).is_absolute() or not Path(script).is_absolute():
            raise RuntimeError("relay-filter-path")
        self._child = subprocess.Popen(
            [str(node), str(script)], stdin=subprocess.PIPE,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env={}, close_fds=True, bufsize=0,
        )
        self._failed = False
        self._closed = False
        try:
            os.set_blocking(self._child.stdin.fileno(), False)
            os.set_blocking(self._child.stdout.fileno(), False)
        except BaseException:
            self._failed = True
            self.close()
            raise RuntimeError("relay-filter-start") from None

    def _ready(self, stream, writing, deadline):
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("relay-filter-deadline")
            try:
                readable, writable, _ = select.select(
                    [] if writing else [stream], [stream] if writing else [], [], remaining)
            except InterruptedError:
                continue
            if (writable if writing else readable):
                return

    def _read(self, size, deadline):
        result = bytearray()
        while len(result) < size:
            self._ready(self._child.stdout, False, deadline)
            try:
                part = os.read(self._child.stdout.fileno(), size - len(result))
            except BlockingIOError:
                continue
            if not part:
                raise RuntimeError("relay-filter-eof")
            result.extend(part)
        return bytes(result)

    def _write(self, data, deadline):
        frame = memoryview(data)
        while frame:
            self._ready(self._child.stdin, True, deadline)
            try:
                count = os.write(self._child.stdin.fileno(), frame)
            except BlockingIOError:
                continue
            if count <= 0:
                raise RuntimeError("relay-filter-write")
            frame = frame[count:]

    def push(self, chunk):
        if self._closed or self._failed:
            raise RuntimeError("relay-filter-closed")
        deadline = time.monotonic() + 1.0
        try:
            if type(chunk) is not bytes or not 1 <= len(chunk) <= 8192:
                raise RuntimeError("relay-filter-input")
            self._write(struct.pack(">H", len(chunk)) + chunk, deadline)
            size = struct.unpack(">H", self._read(2, deadline))[0]
            if size > len(chunk):
                raise RuntimeError("relay-filter-size")
            result = self._read(size, deadline)
            if any(b != 10 and not 32 <= b <= 126 for b in result):
                raise RuntimeError("relay-filter-text")
            if time.monotonic() > deadline:
                raise RuntimeError("relay-filter-deadline")
            return result
        except Exception:
            self._failed = True
            # The relay receives a fixed error, never any child or pane bytes.
            raise RuntimeError("relay-filter-failed") from None

    def withheld(self):
        """Return a positive withheld observation without closing the filter."""
        if self._closed or self._failed:
            return None
        deadline = time.monotonic() + 0.25
        try:
            self._write(STATUS_QUERY, deadline)
            raw = self._read(9, deadline)
            if time.monotonic() > deadline:
                raise RuntimeError("relay-filter-deadline")
            readable, _, _ = select.select([self._child.stdout], [], [], 0)
            if readable:
                raise RuntimeError("relay-filter-corrupt")
            return _decode_status(raw)
        except (OSError, RuntimeError):
            self._failed = True
            self.close()
            return None

    def finish(self):
        """Return a positive withheld observation, then reap the filter child."""
        try:
            if self._closed or self._failed:
                return None
            deadline = time.monotonic() + 0.25
            self._write(b"\0\0", deadline)
            self._child.stdin.close()
            raw = self._read(9, deadline)
            self._ready(self._child.stdout, False, deadline)
            if os.read(self._child.stdout.fileno(), 1):
                return None
            if self._child.wait(timeout=max(0, deadline - time.monotonic())) != 0:
                return None
            return _decode_status(raw)
        except (OSError, RuntimeError, subprocess.TimeoutExpired):
            return None
        finally:
            # A failed observation stays advisory. A failed reap still raises.
            self.close()

    def close(self):
        if self._closed:
            return
        self._failed = True
        for stream in (self._child.stdin, self._child.stdout):
            if stream is not None:
                stream.close()
        try:
            self._child.wait(timeout=0.25)
        except subprocess.TimeoutExpired:
            self._child.kill()
            try:
                self._child.wait(timeout=0.75)
            except subprocess.TimeoutExpired:
                raise RuntimeError("relay-filter-exit-unproven") from None
        if self._child.poll() is None:
            raise RuntimeError("relay-filter-exit-unproven")
        self._closed = True
