"""Host-side admission for a single launcher-owned authority/console generation."""

from contextlib import ExitStack
import os
from pathlib import Path


def _scratch_mount(mount_id, mountinfo):
    # Match the directory manager's scratch policy, separate from durable history.
    rows = [line for line in mountinfo.splitlines() if line.startswith(mount_id + b" ")]
    if len(rows) != 1 or rows[0].count(b" - ") != 1:
        return False
    fields, details = rows[0].split(b" - ")
    fs = details.split()
    return (len(fields.split()) >= 6 and len(fs) == 3
            and fs[0] in (b"ext2", b"ext3", b"ext4", b"xfs", b"btrfs", b"tmpfs"))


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

    def close(self):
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
            if _live_state(getattr(report, 'state', None)) != self._expected or not self._live_generation(generation):
                return None
            _, _, review, capture = self._expected
            if materialize(review, capture) is not True:
                return None
            if not self._live_generation(generation):
                return None
            return start(generation)
        finally:
            self._admitting = False
