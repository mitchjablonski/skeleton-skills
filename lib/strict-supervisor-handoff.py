"""Single-threaded host handoff for owned namespace stop proof."""
from dataclasses import dataclass, field
import math
import re
import subprocess
import time


class StopUnproven(RuntimeError):
    """A stop that cannot authorize restart."""


@dataclass(eq=False, frozen=True)
class _StopReceipt:
    proved_at: int


@dataclass(eq=False, frozen=True)
class _FinalizationStopObservation:
    namespace: object = field(repr=False)
    proved_at: int
    wrapper_returncode: int
    proved_at_boot_ns: int
    stop_kind: str


@dataclass(eq=False, frozen=True)
class _FinalizationCapture:
    stop: _FinalizationStopObservation = field(repr=False)
    capture_version: str


@dataclass
class _Owned:
    namespace: object
    wrapper: object
    attempted: bool = False
    receipt: object = None
    finalization_observation: object = None


class StopHandoff:
    """Use trusted host callbacks for signaling and independent teardown proof.

    The supervisor registers only verified namespaces and owned wrapper
    handles. The proof callback must check member exits and the empty census
    before returning True, within the given monotonic deadline. Cleanup after
    a failed proof belongs to the supervisor and cannot mint a restart receipt.
    """

    def __init__(self, terminate, prove, stop_seconds):
        if type(stop_seconds) not in (int, float) or not math.isfinite(stop_seconds) or stop_seconds <= 0:
            raise StopUnproven('stop-bound-invalid')
        self._terminate = terminate
        self._prove = prove
        self._stop_seconds = stop_seconds
        self._owned = {}

    def own(self, namespace, wrapper):
        if id(namespace) in self._owned or any(entry.wrapper is wrapper for entry in self._owned.values()):
            raise StopUnproven('namespace-already-owned')
        self._owned[id(namespace)] = _Owned(namespace, wrapper)

    def _begin(self, namespace):
        owned = self._owned.get(id(namespace))
        if owned is None or owned.attempted:
            raise StopUnproven('stop-not-available')
        owned.attempted = True
        return owned

    def _observe_stop(self, owned, deadline):
        if time.monotonic() >= deadline:
            raise StopUnproven('stop-deadline-unavailable')
        if self._prove(owned.namespace, deadline) is not True:
            raise StopUnproven('namespace-proof-missing')
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise StopUnproven('stop-proof-late')
        try:
            wrapper_returncode = owned.wrapper.wait(timeout=remaining)
        except subprocess.TimeoutExpired as exc:
            raise StopUnproven('wrapper-wait-unproven') from exc
        proved_at = time.monotonic_ns()
        if proved_at / 1_000_000_000 > deadline:
            raise StopUnproven('stop-proof-late')
        return proved_at, wrapper_returncode

    def _finish(self, owned, deadline, *, restartable=True):
        proved_at, _ = self._observe_stop(owned, deadline)
        if not restartable:
            return None
        owned.receipt = _StopReceipt(proved_at)
        return owned.receipt

    def stop(self, namespace):
        owned = self._begin(namespace)
        deadline = time.monotonic() + self._stop_seconds
        self._terminate(namespace)
        return self._finish(owned, deadline)

    def stop_fault(self, namespace, deadline):
        """Stop the exact owned namespace without granting restart permission."""
        owned = self._begin(namespace)
        bound = time.monotonic() + self._stop_seconds
        self._terminate(namespace)
        if type(deadline) not in (int, float) or not math.isfinite(deadline):
            raise StopUnproven('stop-deadline-unavailable')
        self._finish(owned, min(deadline, bound), restartable=False)

    def _request_planned_stop(self, namespace, request_stop):
        owned = self._begin(namespace)
        started = time.monotonic()
        deadline = started + self._stop_seconds
        stop_path = request_stop(owned.namespace, started, deadline)
        return owned, deadline, stop_path

    def stop_planned(self, namespace, request_stop):
        """Let the supervisor perform bounded graceful escalation before proving stop."""
        owned, deadline, _ = self._request_planned_stop(namespace, request_stop)
        return self._finish(owned, deadline)

    def stop_for_finalization(self, namespace, request_stop):
        """Return the supervisor's in-process stop observation for the owned stage.

        The trusted request callback returns 'graceful' or 'forced' only when
        it observed that path. A wrapper return code alone proves neither path.
        The census runs before the wrapper reap, so the proof callback must
        confirm that the namespace init has already exited.
        The caller still owns the admission barrier, generation binding, and
        durable capture and receipt. This path leaves restart authorization empty.
        """
        owned, deadline, stop_path = self._request_planned_stop(namespace, request_stop)
        proved_at, wrapper_returncode = self._observe_stop(owned, deadline)
        if type(stop_path) is not str or stop_path not in ('graceful', 'forced'):
            raise StopUnproven('stop-disposition-unproven')
        if type(wrapper_returncode) is not int:
            raise StopUnproven('wrapper-exit-unproven')
        # The stop deadline uses the monotonic clock. Durable Linux evidence
        # needs a separate boot-relative time that includes system suspend.
        try:
            proved_at_boot_ns = time.clock_gettime_ns(time.CLOCK_BOOTTIME)
        except (AttributeError, OSError) as exc:
            raise StopUnproven('stop-boot-time-unavailable') from exc
        if type(proved_at_boot_ns) is not int or proved_at_boot_ns <= 0:
            raise StopUnproven('stop-boot-time-unavailable')
        if time.monotonic_ns() / 1_000_000_000 > deadline:
            raise StopUnproven('stop-proof-late')
        observation = _FinalizationStopObservation(
            owned.namespace, proved_at, wrapper_returncode, proved_at_boot_ns, f'finalization-{stop_path}')
        owned.finalization_observation = observation
        return observation

    def bind_finalization_capture(self, namespace, observation, retain_capture):
        """Bind one issued observation to the trusted host capture result.

        The caller holds the admission barrier. Its trusted capture callback
        must retain the stopped stage of the exact owned namespace passed to it.
        An interrupted capture cannot reuse the observation.
        The result remains in-process until the host binds its durable identity.
        """
        owned = self._owned.get(id(namespace))
        if owned is None or observation is None or owned.finalization_observation is not observation:
            raise StopUnproven('finalization-observation-unavailable')
        owned.finalization_observation = None
        capture_version = retain_capture(owned.namespace)
        if type(capture_version) is not str or re.fullmatch('[a-f0-9]{64}', capture_version) is None:
            raise StopUnproven('finalization-capture-unavailable')
        return _FinalizationCapture(observation, capture_version)

    def confirm(self, namespace, deadline):
        owned = self._begin(namespace)
        if type(deadline) not in (int, float) or not math.isfinite(deadline):
            raise StopUnproven('stop-deadline-unavailable')
        return self._finish(owned, min(deadline, time.monotonic() + self._stop_seconds))

    def consume_restart(self, namespace, receipt, requested_at):
        owned = self._owned.get(id(namespace))
        if (owned is None or receipt is None or owned.receipt is not receipt
                or type(requested_at) is not int or requested_at <= receipt.proved_at):
            return False
        owned.receipt = None
        return True
