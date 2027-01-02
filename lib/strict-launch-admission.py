"""Host-side admission for a single launcher-owned authority/console generation."""

from contextlib import ExitStack
import hashlib
import os
from pathlib import Path
import stat
import unicodedata


def _scratch_mount(mount_id, mountinfo):
    # Match the directory manager's scratch policy, separate from durable history.
    rows = [line for line in mountinfo.splitlines() if line.startswith(mount_id + b" ")]
    if len(rows) != 1 or rows[0].count(b" - ") != 1:
        return False
    fields, details = rows[0].split(b" - ")
    fs = details.split()
    return (len(fields.split()) >= 6 and len(fs) == 3
            and fs[0] in (b"ext2", b"ext3", b"ext4", b"xfs", b"btrfs", b"tmpfs"))


def _capture_tree(manifest):
    """Index an immutable, host-selected v1 manifest. Never open supplied paths."""
    if type(manifest) is not tuple or not 1 <= len(manifest) <= 256:
        raise ValueError()
    tree = {}
    for entry in manifest:
        if type(entry) is not tuple or len(entry) != 2:
            raise ValueError()
        path, mode = entry
        if (type(path) is not str or not 1 <= len(path.encode()) <= 4096
                or type(mode) is not str or mode not in ('whole', 'fenced')
                or '\\' in path or (path[:1].isascii() and path[:1].isalpha() and path[1:2] == ':')
                or any(unicodedata.category(ch) in ('Cc', 'Cf', 'Zl', 'Zp') for ch in path)):
            raise ValueError()
        parts = path.split('/')
        if len(parts) > 64 or any(part in ('', '.', '..') for part in parts):
            raise ValueError()
        parent = tree
        for part in parts[:-1]:
            parent = parent.setdefault(part, {})
            if type(parent) is not dict:
                raise ValueError()
        if parts[-1] in parent:
            raise ValueError()
        parent[parts[-1]] = mode
    return tree


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


def _staged_capture(root, tree, same_mount):
    """Hash exact staged bytes under a private, quiescent directory descriptor.

    The expected version must come from a host-validated capture. Node
    validates text and fence semantics before approval. This walk checks
    the byte identity only. Keep other writers out through exec. These checks
    detect observed changes, not an atomic snapshot of a live workspace.
    """
    files, identities = {}, {}
    remaining = 8 * 1024 * 1024

    def visit(directory, expected, prefix):
        nonlocal remaining
        missing = set(expected)
        with os.scandir(directory) as entries:
            for entry in entries:
                name = entry.name
                if name not in missing or os.fsencode(name) != name.encode():
                    raise ValueError()
                missing.remove(name)
                path = prefix + name
                item = expected[name]
                nested = type(item) is dict
                before = entry.stat(follow_symlinks=False)
                if nested:
                    if not stat.S_ISDIR(before.st_mode) or before.st_mode & 0o077:
                        raise ValueError()
                elif (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
                      or not 0 <= before.st_size <= min(1024 * 1024, remaining)):
                    raise ValueError()
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_NOCTTY
                fd = os.open(name, flags | (os.O_DIRECTORY if nested else 0), dir_fd=directory)
                try:
                    identity = _identity(before)
                    if before.st_uid != os.geteuid() or _identity(os.fstat(fd)) != identity or not same_mount(fd):
                        raise ValueError()
                    if nested:
                        visit(fd, item, path + '/')
                    else:
                        with os.fdopen(fd, 'rb', closefd=False) as stream:
                            data = stream.read(before.st_size + 1)
                        if len(data) != before.st_size:
                            raise ValueError()
                        remaining -= len(data)
                        files[path] = (item, stat.S_IMODE(before.st_mode), data)
                    named = os.stat(name, dir_fd=directory, follow_symlinks=False)
                    if _identity(named) != identity or _identity(os.fstat(fd)) != identity:
                        raise ValueError()
                    identities[path] = identity
                finally:
                    os.close(fd)
        if missing:
            raise ValueError()

    identities[''] = _identity(os.fstat(root))
    visit(root, tree, '')
    if _identity(os.fstat(root)) != identities['']:
        raise ValueError()
    digest = hashlib.sha256()

    def atom(value):
        data = value if type(value) is bytes else str(value).encode()
        digest.update(len(data).to_bytes(8, 'big'))
        digest.update(data)

    # Match strict-capture.mjs atom framing and JS UTF-16 code-unit order.
    atom('skel-strict-capture-v1')
    atom(len(files))
    for path in sorted(files, key=lambda name: name.encode('utf-16-be')):
        atom(path)
        for value in files[path]:
            atom(value)
    return digest.hexdigest(), identities


class WorkspaceStage:
    """F3. Hold every identity from scratch through the new stage at launch.

    Only stage destinations are subject to this rule. The approved source
    can be elsewhere. This does not qualify the durable history mount (F5).
    """

    def __init__(self, scratch, stage):
        self.scratch = Path(scratch)
        self.path = Path(stage)
        self._pins = ExitStack()
        self._identities = {}
        self._capture = None

    @staticmethod
    def _mount(fd):
        info = Path(f"/proc/self/fdinfo/{fd}").read_bytes().splitlines()
        ids = [line.split()[1:] for line in info if line.startswith(b"mnt_id:")]
        if len(ids) != 1 or len(ids[0]) != 1 or not ids[0][0].isdigit():
            raise ValueError("unknown scratch mount")
        return ids[0][0]

    def _pin(self, directory):
        fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        self._pins.callback(os.close, fd)
        self._identities[directory] = fd
        return self._mount(fd)

    def _current(self):
        for directory, fd in self._identities.items():
            info = os.fstat(fd)
            if (info.st_uid != os.geteuid() or info.st_mode & 0o077
                    or os.readlink(f"/proc/self/fd/{fd}") != str(directory)
                    or directory.resolve(strict=True) != directory
                    or not os.path.samestat(info, directory.lstat())):
                return False
        return True

    def prepare(self):
        prepared = False
        try:
            if self._identities:
                return False
            root, stage = self.scratch, self.path
            if (root.anchor != "/" or stage.anchor != "/" or root == Path("/")
                    or Path("/mnt") in stage.parents or stage == Path("/mnt")
                    or ".." in stage.parts or root not in stage.parents):
                return False
            self._mount_id = self._pin(root)
            parent = root
            for component in stage.parent.relative_to(root).parts:
                parent = parent / component
                if self._pin(parent) != self._mount_id:
                    return False
            if not _scratch_mount(self._mount_id, Path("/proc/self/mountinfo").read_bytes()):
                return False
            if not self._current():
                return False
            try:
                stage.lstat()
            except FileNotFoundError:
                prepared = True
            return prepared
        except (OSError, ValueError, RuntimeError):
            return False
        finally:
            if not prepared:
                self.close()

    def materialized(self):
        accepted = False
        try:
            if self.scratch not in self._identities or self.path in self._identities:
                return False
            accepted = self._pin(self.path) == self._mount_id and self.ready()
            return accepted
        except (OSError, ValueError, RuntimeError):
            return False
        finally:
            if not accepted:
                self.close()

    def ready(self):
        try:
            return self.path in self._identities and self._current()
        except (OSError, ValueError, RuntimeError):
            return False

    def bind_capture(self, manifest, version):
        """Require the actual materialization to match the admission's capture."""
        if self._capture is not None or type(version) is not str or len(version) != 64 or not self.ready():
            return False
        try:
            tree = _capture_tree(manifest)
            actual, identities = self._measure(tree)
            if actual != version or not self.ready():
                return False
            self._capture = tree, version, identities
            return True
        except (OSError, ValueError, RuntimeError):
            return False

    def _measure(self, tree):
        return _staged_capture(self._identities[self.path], tree, lambda fd: self._mount(fd) == self._mount_id)

    def capture_ready(self):
        """Repeat the measurement at the last host check before launch."""
        if self._capture is None or not self.ready():
            return False
        tree, version, identities = self._capture
        try:
            return self._measure(tree) == (version, identities) and self.ready()
        except (OSError, ValueError, RuntimeError):
            return False

    def descriptor(self):
        """The stage as pinned before the agent ran. Borrowed: close() closes it."""
        if not self.ready():
            raise ValueError("stage unavailable")
        return self._identities[self.path]

    def close(self):
        self._capture = None
        self._identities.clear()
        self._pins.close()


_STATE_FIELDS = ('phase', 'revision', 'reviewVersion', 'captureVersion', 'admissions')


def _live_state(value):
    if type(value) is not dict or set(value) != set(_STATE_FIELDS):
        return None
    phase, revision, review, capture, admissions = (value[key] for key in _STATE_FIELDS)
    if (type(phase) is not str or phase not in ('skeleton', 'fill', 'finalized')
            or type(revision) is not int or not 0 <= revision <= 2**53 - 1):
        return None
    if type(admissions) is not str or admissions != 'live' or any(type(digest) is not str or len(digest) != 64
                                   or any(c not in '0123456789abcdef' for c in digest)
                                   for digest in (review, capture)):
        return None
    return phase, revision, review, capture


class LaunchAdmission:
    """Bind expected state to the launcher's own console and authority.

    A single-threaded supervisor passes its actual generation, with enrollment already verified
    before staging. Reports must come from that generation's dedicated pipe.
    The host owns stop receipts, pinned runtime checks, and cleanup if startup
    throws or either peer exits during or after spawn.
    """

    def __init__(self, generation, expected, peers_live):
        self._generation = generation
        self._enrollment = generation.enrollment
        self._reconcile_history = generation.reconcile_history
        self._expected = _live_state(expected)
        self._peers_live = peers_live
        self._next_sequence = 0
        self._admitting = False

    def invalidate(self):
        self._generation = None

    def bound_to(self, generation):
        return (generation is not None and self._generation is generation and not self._admitting
                and self._enrollment is generation.enrollment and self._expected is not None)

    def close_for_stop(self, generation):
        """Irrevocably close this admission gate for its exact idle generation."""
        if self._admitting or generation is None or self._generation is not generation:
            return False
        self.invalidate()
        return True

    def close_for_finalization(self, generation):
        return self.close_for_stop(generation)

    def _live_generation(self, generation):
        return (self._generation is generation and self._peers_live(generation) is True
                and self._generation is generation)

    def admit(self, enrollment, report, sequence, materialize, start):
        generation = self._generation
        report_sequence = getattr(report, 'sequence', None)
        if (self._admitting or generation is None or self._expected is None or enrollment is not self._enrollment
                or getattr(report, 'origin', None) is not generation or type(report_sequence) is not int
                or type(sequence) is not int or report_sequence != sequence or sequence != self._next_sequence):
            return None
        self._next_sequence += 1
        self._admitting = True
        try:
            if _live_state(getattr(report, 'state', None)) != self._expected:
                return None
            # A readiness report cannot settle a write from a former host.
            # Recheck on first admission and every restart. Lose the gate
            # permanently on refusal, interruption or a changed binding.
            settled = False
            try:
                settled = (generation.enrollment is enrollment
                           and self._reconcile_history(enrollment) is True
                           and generation.enrollment is enrollment and self._generation is generation)
            finally:
                if not settled:
                    self.invalidate()
            if not settled or not self._live_generation(generation):
                return None
            _, _, review, capture = self._expected
            if materialize(review, capture) is not True:
                return None
            if not self._live_generation(generation):
                return None
            return start(generation)
        finally:
            self._admitting = False
