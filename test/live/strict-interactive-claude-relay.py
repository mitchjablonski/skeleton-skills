"""Owned host relay. Only filtered plain text can reach the pane socket."""
import hashlib
import math
import os
from pathlib import Path
import runpy
import select
import socket
import stat
import struct
import time

MAX_BUFFER = 128 * 1024
PTY_CHUNK = 8192
IDLE_NOTICE_SECONDS = 2.0
PROMPT = b"Desktop witness message: DESKTOP-WITNESS\r"
FIXTURE_REPLY = b"LOCAL-FIXTURE-REPLY"
HERE = Path(__file__).resolve().parent
RelayTextFilter = runpy.run_path(str(HERE / "strict-agent-relay-filter.py"))["RelayTextFilter"]


class RelayRefused(RuntimeError):
    """Fixed private driver exit statuses. Never derived from pane bytes."""

    PANE_CLOSED = 40
    INPUT_REFUSED = 41
    NOT_READY = 42
    CHANNEL_REFUSED = 43
    TURN_MISSING = 44

    def __init__(self, status):
        super().__init__("interactive-agent-refused")
        self.status = status


def terminal_identity(details):
    if not stat.S_ISCHR(details.st_mode):
        return None
    return details.st_dev, details.st_ino, details.st_rdev


def pin_client(source, expected, root):
    # Snapshot only a bounded native executable. The sandbox binds the copy,
    # which it cannot reach through a writable mount.
    target = root / "pinned-client"
    fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as original, target.open("xb") as copy:
        before = os.fstat(original.fileno())
        if (not stat.S_ISREG(before.st_mode) or not before.st_mode & 0o111
                or not 4 <= before.st_size <= 512 * 1024 * 1024):
            raise RuntimeError("interactive-client-pin-refused")
        if original.read(4) != b"\x7fELF":
            raise RuntimeError("interactive-client-pin-refused")
        original.seek(0)
        digest = hashlib.sha256()
        remaining = before.st_size
        while remaining:
            chunk = original.read(min(remaining, 1024 * 1024))
            if not chunk:
                raise RuntimeError("interactive-client-pin-refused")
            remaining -= len(chunk)
            digest.update(chunk)
            copy.write(chunk)
        after = os.fstat(original.fileno())
        if (original.read(1) or digest.hexdigest() != expected
                or (before.st_size, before.st_ctime_ns) != (after.st_size, after.st_ctime_ns)):
            raise RuntimeError("interactive-client-pin-refused")
        os.fchmod(copy.fileno(), 0o500)
    return target


def pane_process_matches(pid, node_identity, script, sock):
    """Identify the pinned Node process running the reviewed pane script on this socket."""
    try:
        exe = os.stat(f"/proc/{pid}/exe")
        with open(f"/proc/{pid}/cmdline", "rb") as record:
            argv = record.read(8193)
        with open(f"/proc/{pid}/environ", "rb") as record:
            environ = record.read(1024 * 1024 + 1)
    except OSError:
        return False
    if (exe.st_dev, exe.st_ino) != node_identity or len(argv) > 8192 or not argv.endswith(b"\0"):
        return False
    # The pane is started with an empty environment (env -i) and reads none.
    # Any variable is refused: NODE_OPTIONS, LD_*, OPENSSL_CONF and others
    # load other code into Node without showing in its argv. This catches a
    # stray export or a naive launch; it is not a forgery defence, since code
    # already running in the process can rewrite its own environ and cmdline.
    if environ:
        return False
    args = argv[:-1].split(b"\0")
    return (len(args) == 3 and args[1] == os.fsencode(script)
            and os.path.realpath(os.fsdecode(args[2])) == os.path.realpath(sock))


class AgentRelay:
    report_idle = None
    idle_window = IDLE_NOTICE_SECONDS
    clock = staticmethod(time.monotonic)
    idle_notified = False
    idle_since = None
    pending_withheld = None
    generation = 0

    def __init__(self, root, control_identity, node, pane_script, report_withheld=None,
                 *, report_idle=None, idle_window=IDLE_NOTICE_SECONDS, clock=time.monotonic):
        if (isinstance(idle_window, bool) or not isinstance(idle_window, (int, float))
                or not math.isfinite(idle_window) or idle_window <= 0):
            raise ValueError("invalid-idle-window")
        self.path = root / "agent.sock"
        self.control_identity = control_identity
        self.node = node
        node_stat = os.stat(node)
        self.node_identity = node_stat.st_dev, node_stat.st_ino
        self.pane_script = str(pane_script)
        if not os.path.isabs(self.pane_script):
            raise RuntimeError("interactive-agent-pane-path-refused")
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            self.listener.bind(str(self.path))
            os.chmod(self.path, 0o600)
            self.listener.listen(1)
            self.listener.setblocking(False)
        except BaseException:
            self.listener.close()
            raise
        self.channel = self.pane = self.inner = None
        self.text_filter = None
        self.generation = 0
        self.report_withheld = report_withheld
        self.report_idle = report_idle
        self.idle_window = float(idle_window)
        self.clock = clock

    def prepare(self):
        self.end_generation()
        self.text_filter = RelayTextFilter(self.node, HERE / "strict-agent-relay-filter.mjs")
        self.generation += 1
        self.channel, self.inner = socket.socketpair()
        self.pending = bytearray()
        self.output = bytearray()
        self.input = bytearray()
        self.send = bytearray(b"s")
        self.ready = self.prompted = self.turn = False
        self.prompt_sent = self.reply_delivered = False
        self.pre_prompt_output = 0
        self.reply_tail = b""
        self.idle_notified = False
        self.idle_since = None
        self.pending_withheld = None
        self.channel.setblocking(False)
        return self.inner

    def end_generation(self):
        self.idle_since = None
        self.pending_withheld = None
        self.idle_notified = True
        try:
            for peer in (self.channel, self.inner, self.pane):
                if peer is not None:
                    peer.close()
        finally:
            self.channel = self.pane = self.inner = None
            if self.text_filter is not None:
                withheld = self.text_filter.finish()
                self.text_filter = None
                if withheld is not None and self.report_withheld is not None:
                    self.report_withheld(self.generation, withheld)

    def close(self):
        try:
            self.end_generation()
        finally:
            self.listener.close()

    def owned_namespace(self):
        self.inner.close()
        self.inner = None

    def attach(self):
        peer, _ = self.listener.accept()
        try:
            pid, uid, _ = struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != os.getuid() or pid <= 0 or self.pane is not None:
                return
            with open(f"/proc/{pid}/stat", "rb") as record:
                fields = record.read(4096).rsplit(b")", 1)[-1].split()
            if len(fields) < 6 or fields[4] == b"0" or fields[2] != fields[5]:
                return
            if not pane_process_matches(pid, self.node_identity, self.pane_script, self.path):
                return
            pair = [terminal_identity(os.stat(f"/proc/{pid}/fd/{fd}")) for fd in (0, 1)]
            if pair[0] is None or pair[0] != pair[1] or pair[0] == self.control_identity:
                return
            # Linux prints the encoded tty device number as a signed 32-bit value.
            if pair[0][2] != (int(fields[4]) & 0xFFFFFFFF):
                return
            peer.setblocking(False)
            self.pane = peer
            peer = None
        except OSError:
            return
        finally:
            if peer is not None:
                peer.close()

    def receive(self, block):
        if not block:
            raise RuntimeError("interactive-agent-exited")
        if len(block) > PTY_CHUNK:
            raise RuntimeError("interactive-agent-frame-refused")
        pty_bytes = bytearray()
        self.pending.extend(block)
        while len(self.pending) >= 3:
            kind = self.pending[0]
            length = int.from_bytes(self.pending[1:3], "big")
            limit = {ord("O"): PTY_CHUNK, ord("S"): 512}.get(kind, 0)
            if not 0 < length <= limit:
                raise RuntimeError("interactive-agent-frame-refused")
            if len(self.pending) < length + 3:
                break
            payload = self.pending[3:length + 3]
            del self.pending[:length + 3]
            if kind == ord("O"):
                pty_bytes.extend(payload)
            elif payload == b'{"event":"ready"}' and not self.ready:
                self.ready = True
            elif payload == b'{"event":"turn"}' and self.ready and self.prompted and not self.turn:
                self.turn = True
            else:
                raise RuntimeError("interactive-agent-status-refused")
        # A read can complete one earlier partial frame and bring new bytes.
        # Batch the output so many tiny frames cannot multiply filter waits.
        text = bytearray()
        for offset in range(0, len(pty_bytes), PTY_CHUNK):
            text.extend(self.text_filter.push(bytes(pty_bytes[offset:offset + PTY_CHUNK])))
        if len(self.output) + len(text) > MAX_BUFFER:
            raise RuntimeError("interactive-agent-output-limit")
        self.output.extend(text)
        if pty_bytes and self.report_idle is not None and not self.idle_notified:
            observed = self.text_filter.withheld()
            if observed is not None:
                self.pending_withheld = observed
                self.idle_since = self.clock()
            else:
                self.pending_withheld = None
                self.idle_since = None

    def check_idle(self):
        if (self.report_idle is None or self.idle_notified
                or self.idle_since is None or self.pending_withheld is None):
            return False
        if self.clock() - self.idle_since < self.idle_window:
            return False
        observed = self.pending_withheld
        self.idle_notified = True
        self.idle_since = None
        self.pending_withheld = None
        self.report_idle(self.generation, observed)
        return True

    def poll(self, timeout):
        readers = [0, self.listener, self.channel]
        writers = [self.channel] if self.send else []
        if self.pane is not None:
            readers.append(self.pane)
            if self.output:
                writers.append(self.pane)
        wait = timeout
        if self.report_idle is not None and not self.idle_notified and self.idle_since is not None:
            wait = min(timeout, max(0.0, self.idle_window - (self.clock() - self.idle_since)))
        readable, writable, _ = select.select(readers, writers, [], wait)
        if self.channel in readable:
            self.receive(self.channel.recv(PTY_CHUNK))
        if self.channel in writable:
            del self.send[:self.channel.send(self.send)]
            if self.prompted and not self.send and not self.prompt_sent:
                self.prompt_sent = True
                self.pre_prompt_output = len(self.output)
        if self.pane in readable:
            data = self.pane.recv(32)
            if not data:
                raise RelayRefused(RelayRefused.PANE_CLOSED)
            self.input.extend(data)
            if self.prompted or not b"witness\n".startswith(self.input):
                raise RelayRefused(RelayRefused.INPUT_REFUSED)
            if self.input == b"witness\n":
                if not self.ready:
                    raise RelayRefused(RelayRefused.NOT_READY)
                self.prompted = True
                self.send.extend(PROMPT)
        if self.pane in writable:
            self.flush_pane_output()
        if self.listener in readable:
            self.attach()
        self.check_idle()
        return 0 in readable

    def flush_pane_output(self):
        count = self.pane.send(self.output)
        if self.prompt_sent and not self.reply_delivered:
            skip = min(self.pre_prompt_output, count)
            self.pre_prompt_output -= skip
            delivered = self.reply_tail + self.output[skip:count]
            self.reply_delivered = FIXTURE_REPLY in delivered
            self.reply_tail = delivered[-(len(FIXTURE_REPLY) - 1):]
        del self.output[:count]

    def witnessed_reply(self):
        # The status stream is advisory. Count only filtered bytes delivered
        # to the attached pane after the host sent this generation's prompt.
        return self.pane is not None and self.reply_delivered
