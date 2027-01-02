"""Single-threaded host handoff for owned namespace stop proof."""
from dataclasses import dataclass, field
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import time
from typing import NamedTuple


_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,255}')
_DIGEST = re.compile(r'[a-f0-9]{64}')
_MAX_SAFE_INTEGER = (1 << 53) - 1
_MAX_BOOT_NS = (1 << 63) - 1
_MAX_REQUEST = 41 * 1024
_MAX_REPLY = 512
_WRITER_SECONDS = 5
_WRITER = Path(__file__).with_name('strict-stop-receipt-writer.mjs').resolve()
_CHECKER = Path(__file__).with_name('strict-check-stop-history.mjs').resolve()


class StopUnproven(RuntimeError):
    """A stop that cannot authorize restart."""


@dataclass(frozen=True)
class FinalizationEnrollment:
    node_path: str
    stop_directory: str
    project_id: str
    session_id: str
    review_round_id: str
    generation_sequence: int

    def __post_init__(self):
        paths = (self.node_path, self.stop_directory)
        ids = (self.project_id, self.session_id, self.review_round_id)
        generation = self.generation_sequence
        if (any(type(path) is not str or not path.startswith('/') or len(path) > 4096 or '\0' in path
                for path in paths)
                or any(type(value) is not str or _ID.fullmatch(value) is None for value in ids)
                or type(generation) is not int or not 1 <= generation <= 1_000_000):
            raise StopUnproven('finalization-enrollment-unavailable')

    def context(self):
        return dict(projectId=self.project_id, sessionId=self.session_id, reviewRoundId=self.review_round_id)


class FinalizationMember(NamedTuple):
    role: str
    pid: int
    start_ticks: int


class FinalizationProof(NamedTuple):
    namespace: object
    boot_id: str
    pid_namespace: str
    since_ticks: int
    outer_pid: int
    outer_start_ticks: int
    exited_members: tuple[FinalizationMember, ...]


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


@dataclass(frozen=True, eq=False)
class _RestartBinding:
    generation: object
    admission: object
    authority: object
    console: object
    listener: object


@dataclass
class _Owned:
    namespace: object
    wrapper: object
    finalization: FinalizationEnrollment | None = None
    attempted: bool = False
    stopped: bool = False
    receipt: object = None
    finalization_observation: object = None
    restart: _RestartBinding | None = None


def _peer_live(process):
    """Observe only. The registered owner needs the unreaped leader to prove exit."""
    try:
        return (process is not None and process.returncode is None
                and os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT) is None)
    except OSError:
        return False


class StopHandoff:
    """Use trusted host callbacks for signaling and independent teardown proof.

    The supervisor registers only verified namespaces and owned wrapper
    handles. The proof callback must check member exits and the empty census
    before returning True, within the given monotonic deadline. Cleanup after
    a failed proof belongs to the supervisor and cannot mint a restart receipt.
    """

    def __init__(self, terminate, prove, stop_seconds, *, helpers=None):
        if type(stop_seconds) not in (int, float) or not math.isfinite(stop_seconds) or stop_seconds <= 0:
            raise StopUnproven('stop-bound-invalid')
        self._terminate = terminate
        self._prove = prove
        self._stop_seconds = stop_seconds
        self._helpers = helpers  # For the receipt writer, as in _host_reply.
        self._owned = {}
        self._unacknowledged_receipts = set()
        self._unacknowledged_callbacks = set()

    def limit_stop(self, seconds):
        """Shorten the stop's time once earlier work has used some of it. Never lengthens it.
        With nothing left a fault stop still signals first, then stays unproven."""
        self._stop_seconds = max(0, min(self._stop_seconds, seconds))

    def own(self, namespace, wrapper, *, finalization=None):
        if id(namespace) in self._owned or any(entry.wrapper is wrapper for entry in self._owned.values()):
            raise StopUnproven('namespace-already-owned')
        if finalization is not None and type(finalization) is not FinalizationEnrollment:
            raise StopUnproven('finalization-enrollment-unavailable')
        self._owned[id(namespace)] = _Owned(namespace, wrapper, finalization)

    def bind_reopen(self, namespace, generation, admission, listener):
        """Bind a successfully launched fill to its host-owned peers once."""
        owned = self._owned.get(id(namespace))
        if (owned is None or owned.attempted or owned.finalization is not None or admission is None
                or owned.restart is not None or generation is None or listener is None
                or listener.generation is not generation or admission.bound_to(generation) is not True):
            raise StopUnproven('restart-binding-unavailable')
        peers = (generation.authority, generation.console, listener.process)
        if (len({id(p) for p in (*peers, owned.wrapper)}) != 4
                or not all(_peer_live(p) for p in peers)):
            raise StopUnproven('restart-peer-unavailable')
        for entry in self._owned.values():
            previous = entry.restart
            if previous is not None and (previous.generation is generation or previous.admission is admission
                    or any(p is q for p in peers for q in (previous.authority, previous.console, previous.listener))):
                raise StopUnproven('restart-binding-reused')
        owned.restart = _RestartBinding(generation, admission, *peers)

    def reopen(self, namespace, generation, *, request_stop, retire, stage):
        """Stop a bound fill and enter a new, admission-closed startup.

        Only the trusted supervisor supplies these callbacks. retire must
        settle all writers, listener descendants and the terminal, preserving
        unknown store outcomes. stage must recheck preflight and directories,
        reopen existing protected history and return fresh peers before any
        admission. The supervisor must retain handles for partial startup
        cleanup on all exits and check the new listener and admission
        against the returned generation before launching.
        """
        owned = self._owned.get(id(namespace))
        if (owned is None or owned.restart is None or owned.restart.generation is not generation):
            raise StopUnproven('restart-generation-unavailable')
        old = owned.restart
        self._begin(namespace, bound=True)
        owned.restart = None
        try:
            if old.admission.close_for_stop(generation) is not True:
                raise StopUnproven('restart-admission-unproven')
            if (generation.authority is not old.authority or generation.console is not old.console
                    or not all(_peer_live(p) for p in (old.authority, old.console, old.listener))):
                raise StopUnproven('restart-peer-unavailable')
            deadline, path = self._request_planned_stop(owned, request_stop)
            proved_at, _ = self._observe_stop(owned, deadline)
            if type(path) is not str or path not in ('graceful', 'forced'):
                raise StopUnproven('stop-disposition-unproven')
        except BaseException:
            # A reentrant stop can find admission mid-materialization.
            # Its normal close refuses, but that launch must not resume.
            try:
                old.admission.invalidate()
            finally:
                if not owned.stopped:
                    self._stop_fault(owned, time.monotonic() + self._stop_seconds)
            raise
        # Retirement must settle outstanding writers as well as reap peers.
        # Even closing the reports can interrupt that sequence.
        pending = (id(namespace), 'retire')
        self._unacknowledged_callbacks.add(pending)
        generation.close_reports()
        if (retire(generation) is not True
                or any(type(p.returncode) is not int for p in (old.authority, old.console, old.listener))):
            raise StopUnproven('restart-retirement-unproven')
        self._unacknowledged_callbacks.remove(pending)
        # Never give a caller or the next generation a reusable receipt.
        # Consume before entering any callback that can stage a replacement.
        receipt = owned.receipt = _StopReceipt(proved_at)
        try:
            if not self.consume_restart(namespace, receipt, time.monotonic_ns()):
                raise StopUnproven('restart-proof-unavailable')
        finally:
            owned.receipt = None
        successor = stage(operation='reopen', decision_mode='H3')
        if (successor is None or successor is generation or successor.authority is successor.console
                or successor.enrollment is generation.enrollment
                or any(p is old.authority or p is old.console or p is old.listener or not _peer_live(p)
                       for p in (successor.authority, successor.console))):
            raise StopUnproven('restart-generation-unavailable')
        return successor

    def _begin(self, namespace, *, bound=False):
        owned = self._owned.get(id(namespace))
        if owned is None or owned.attempted or (owned.restart is not None and not bound):
            raise StopUnproven('stop-not-available')
        owned.attempted = True
        return owned

    def _observe_stop(self, owned, deadline, prove=None):
        if time.monotonic() >= deadline:
            raise StopUnproven('stop-deadline-unavailable')
        check = self._prove if prove is None else prove
        if check(owned.namespace, deadline) is not True:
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
        owned.stopped = True
        return proved_at, wrapper_returncode

    def stop_proved(self, namespace):
        """Only the namespace and wrapper exited. A write may still be unsettled."""
        owned = self._owned.get(id(namespace))
        return owned is not None and owned.stopped

    def receipt_outcome_unknown(self):
        """A receipt may have been written. Host reconciliation is required.

        This covers only this supervisor's stop-receipt writer. Namespace
        teardown and other durable writes require independent accounting.
        """
        return bool(self._unacknowledged_receipts)

    def stop_outcome_unknown(self):
        """Account for this supervisor's stop writes, never for an earlier process.

        Reopening private history still requires independent reconciliation.
        A successful acknowledgement settles only its own operation.
        """
        return self.receipt_outcome_unknown() or bool(self._unacknowledged_callbacks)

    def stop_refusal(self, error):
        """Return a host-only bootstrap refusal after a failed stop.

        This supervisor cannot certify cleanup of all peers or scratch. Never
        serialize an exception, infer a commit from exit, or authorize retry.
        This is the complete renderer input, never a rehearsal step reply.
        Only direct callback timeouts are classified as deadline-exceeded.
        Wrapped proof and wrapper failures remain generic failed stops.
        """
        if self.stop_outcome_unknown():
            code = 'store-outcome-unknown'
        elif isinstance(error, TimeoutError):
            code = 'deadline-exceeded'
        else:
            code = 'step-failed'
        return dict(version=1, strictState='unverified', phase='stop', code=code, cleanup='unproven')

    def _finish(self, owned, deadline):
        proved_at, _ = self._observe_stop(owned, deadline)
        owned.receipt = _StopReceipt(proved_at)
        return owned.receipt

    def stop(self, namespace):
        owned = self._begin(namespace)
        deadline = time.monotonic() + self._stop_seconds
        self._terminate(namespace)
        return self._finish(owned, deadline)

    def stop_fault(self, namespace, deadline):
        """Stop the exact owned namespace without granting restart permission."""
        owned = self._begin(namespace, bound=True)
        if owned.restart is not None:
            owned.restart.admission.invalidate()
            owned.restart = None
        self._stop_fault(owned, deadline)

    def _stop_fault(self, owned, deadline, *, prove=None):
        bound = time.monotonic() + self._stop_seconds
        self._terminate(owned.namespace)
        if type(deadline) not in (int, float) or not math.isfinite(deadline):
            raise StopUnproven('stop-deadline-unavailable')
        self._observe_stop(owned, min(deadline, bound), prove)

    def _request_planned_stop(self, owned, request_stop):
        started = time.monotonic()
        deadline = started + self._stop_seconds
        stop_path = request_stop(owned.namespace, started, deadline)
        return deadline, stop_path

    def stop_planned(self, namespace, request_stop):
        """Let the supervisor perform bounded graceful escalation before proving stop."""
        owned = self._begin(namespace)
        deadline, _ = self._request_planned_stop(owned, request_stop)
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
        return self._stop_for_finalization(self._begin(namespace), request_stop)

    def _stop_for_finalization(self, owned, request_stop, prove=None):
        deadline, stop_path = self._request_planned_stop(owned, request_stop)
        proved_at, wrapper_returncode = self._observe_stop(owned, deadline, prove)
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
        pending = (id(namespace), 'retain-capture')
        self._unacknowledged_callbacks.add(pending)
        capture_version = retain_capture(owned.namespace)
        if type(capture_version) is not str or _DIGEST.fullmatch(capture_version) is None:
            raise StopUnproven('finalization-capture-unavailable')
        self._unacknowledged_callbacks.remove(pending)
        return _FinalizationCapture(observation, capture_version)

    def record_finalization(self, namespace, *, close_admissions, request_stop, prove_stopped,
                            retain_capture, retain_request):
        """Record the exact owned generation's stop after irrevocable admission closure.

        The trusted host callbacks close this generation's admissions, signal
        the owned namespace, and prove its pinned members exited with an empty
        census before returning FinalizationProof. The capture callback retains
        that same stopped stage. Before opening a writer, retain_request gets
        the owned enrollment and the exact immutable bytes that will be sent.
        Return literal True only after durable host custody with independent
        enrollment and request pins. Never retry a lost acknowledgment.
        Return True from close_admissions and a valid digest from retain_capture
        only after confirming the corresponding durable operation. Anything
        else, including interruption, leaves its write outcome unknown.
        If closure or the planned stop fails before teardown is proved, the
        supervisor force-stops the owned namespace and verifies cleanup.
        """
        owned = self._owned.get(id(namespace))
        if owned is None or owned.attempted or owned.finalization is None:
            raise StopUnproven('finalization-enrollment-unavailable')
        if sys.platform != 'linux':
            raise StopUnproven('finalization-admissions-unavailable')
        owned = self._begin(namespace)
        proof = None

        def check(candidate, deadline):
            nonlocal proof
            proof = prove_stopped(candidate, deadline)
            return (type(proof) is FinalizationProof and proof.namespace is candidate
                    and proof.outer_pid == owned.wrapper.pid)

        fault_proof = None
        try:
            # These callbacks can commit before returning. Require a positive
            # acknowledgement even when a later fault stop proves exit.
            pending = (id(namespace), 'close-admissions')
            self._unacknowledged_callbacks.add(pending)
            if close_admissions(owned.namespace) is not True:
                raise StopUnproven('finalization-admissions-unavailable')
            self._unacknowledged_callbacks.remove(pending)
            fault_proof = check
            observation = self._stop_for_finalization(owned, request_stop, check)
        except BaseException:
            # Closure may already be irreversible. Prove fault teardown without issuing a receipt.
            if not owned.stopped:
                self._stop_fault(owned, time.monotonic() + self._stop_seconds, prove=fault_proof)
            raise
        enrollment = owned.finalization
        capture_version, request = prepare_finalization_request(
            enrollment.context(), enrollment.generation_sequence, observation, proof,
            lambda: self.bind_finalization_capture(namespace, observation, retain_capture))
        # A request record with no confirmed receipt is itself unresolved.
        # Keep this guard even across writer startup, before a send is possible.
        custody = (id(namespace), 'retain-request')
        self._unacknowledged_callbacks.add(custody)
        if retain_request(enrollment, request) is not True:
            raise StopUnproven('stop-request-custody-unavailable')
        # A partial send, interruption or lost reply can leave a committed
        # record. Only a canonical, bound acknowledgement after writer exit
        # resolves this namespace's entry. There is no retry or reset here.
        key = id(namespace)
        reply = _write_finalization_receipt(
            enrollment, capture_version, request,
            before_send=lambda: self._unacknowledged_receipts.add(key), helpers=self._helpers)
        self._unacknowledged_receipts.remove(key)
        self._unacknowledged_callbacks.remove(custody)
        return reply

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
        # Burn even a valid proof if this supervisor has an unsettled write.
        return not self.stop_outcome_unknown()


def _exit_facts(proof, status, boot_ns):
    members = [dict(role=member.role, pid=member.pid, startTime=str(member.start_ticks))
               for member in proof.exited_members]
    init = next((dict(pid=member['pid'], startTime=member['startTime']) for member in members
                 if member['role'] == 'init'), None)
    if init is None or not any(member['role'] == 'worker' for member in members):
        raise StopUnproven('namespace-proof-missing')
    return dict(bootId=proof.boot_id, pidNs=proof.pid_namespace, sinceTicks=proof.since_ticks,
                outer=dict(pid=proof.outer_pid, startTime=str(proof.outer_start_ticks)), init=init, members=members,
                wrapperExit=dict(reaped=True, code=status if status >= 0 else None, signal=-status if status < 0 else None),
                provedMembersExited=[member['role'] for member in members], namespaceScanEmpty=True,
                provedAtBootNs=boot_ns if boot_ns <= _MAX_SAFE_INTEGER else str(boot_ns))


def generation_retirement(context, generation_sequence, path, proof, status, boot_ns):
    """The tombstone for a generation that stopped without finalizing. It names no
    capture, so unlike a receipt it takes any exit status after a graceful stop."""
    if path not in ('graceful', 'forced') or type(status) is not int or not -64 <= status <= 255:
        raise StopUnproven('stop-disposition-unproven')
    return dict(format=1, **context, generationSequence=generation_sequence, **_exit_facts(proof, status, boot_ns),
                retirementKind='checkpoint-restart', quiescenceKind='non-finalizing-' + path)


def prepare_finalization_request(context, generation_sequence, observation, proof, bind_capture):
    """Encode the host's verified facts after binding the stopped capture."""
    status = observation.wrapper_returncode
    if not -64 <= status <= 255 or (observation.stop_kind == 'finalization-graceful' and status != 0):
        raise StopUnproven('finalization-wrapper-unavailable')
    boot_ns = observation.proved_at_boot_ns
    if boot_ns > _MAX_BOOT_NS:
        raise StopUnproven('stop-boot-time-unavailable')
    facts = _exit_facts(proof, status, boot_ns)
    capture_version = bind_capture().capture_version
    receipt = dict(format=1, **context, generationSequence=generation_sequence, finalCaptureVersion=capture_version,
                   **facts, stopKind=observation.stop_kind)
    request = _compact(dict(format=1, operation='recordStopReceipt', receipt=receipt)).encode('ascii')
    if len(request) > _MAX_REQUEST:
        raise StopUnproven('stop-writer-unavailable')
    return capture_version, request


def _compact(value):
    return json.dumps(value, separators=(',', ':'))


def _remaining(deadline):
    seconds = deadline - time.monotonic()
    if seconds <= 0:
        raise TimeoutError('stop writer deadline')
    return seconds


def _writer_reply(enrollment, binding, request, *, before_send=None, helpers=None):
    return _host_reply(enrollment.node_path, _WRITER, [_compact(binding)], request, before_send, helpers=helpers)


def _spawn_kept(helpers, start):
    """Nothing interrupts this between the fork and the append, or nobody would own the
    helper. It inherits the blocked signals, but is only ever stopped with SIGKILL."""
    if helpers is None:
        return start()
    before = signal.pthread_sigmask(signal.SIG_BLOCK, ())  # Read first: the real block below can raise a pending signal.
    try:
        signal.pthread_sigmask(signal.SIG_BLOCK, (signal.SIGALRM, signal.SIGINT, signal.SIGTERM, signal.SIGHUP))
        helpers.append(start())
        return helpers[-1]
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, before)  # A waiting signal arrives now.


def _host_reply(node, worker, args, request, before_send=None, *, seconds=None, helpers=None):
    """`helpers` is the caller's list, if any. It holds the process from its start until its
    exit is proven: a killed one can outlive this call, for example in a disk sync."""
    process = None
    deadline = time.monotonic() + (_WRITER_SECONDS if seconds is None else seconds)
    try:
        parent, child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        with parent, child:
            process = _spawn_kept(helpers, lambda: subprocess.Popen(
                [node, str(worker), *args], stdin=child, stdout=child, stderr=subprocess.DEVNULL,
                cwd=worker.parent, env={}, close_fds=True))
            child.close()
            parent.settimeout(_remaining(deadline))
            if before_send is not None:
                before_send()
            parent.sendall(request)
            parent.shutdown(socket.SHUT_WR)
            response = bytearray()
            while len(response) <= _MAX_REPLY:
                parent.settimeout(_remaining(deadline))
                chunk = parent.recv(_MAX_REPLY + 1 - len(response))
                if not chunk:
                    if process.wait(timeout=_remaining(deadline)) != 0:
                        raise StopUnproven('stop-writer-unavailable')
                    _remaining(deadline)
                    return response.decode('ascii')
                response.extend(chunk)
            raise StopUnproven('stop-writer-unavailable')
    except (OSError, subprocess.SubprocessError, UnicodeError) as exc:
        raise StopUnproven('stop-writer-unavailable') from exc
    finally:
        if process is not None and process.poll() is None:
            try:
                try:
                    process.kill()
                except ProcessLookupError:
                    pass
                process.wait(timeout=1)
            except (OSError, subprocess.SubprocessError) as exc:
                raise StopUnproven('stop-writer-cleanup-unproven') from exc
        if process is not None and helpers is not None:
            helpers.remove(process)


@dataclass(frozen=True, eq=False)
class LostStopReply:
    """One independently pinned missing acknowledgment, never a storage error."""
    previous: FinalizationEnrollment
    instance_id: str
    request_sha256: str


def bind_stop_reconciliation(enrollment, plan, lost, current, *, node_path):
    """Build the stage/admission callback for the lost-reply case only.

    The trusted host must hold writer exclusion throughout use. Its bounded
    current(candidate, lost) must revalidate the independent durable pins,
    shutdown, storage health and absence of ANY other unsettled operation.
    A fresh supervisor's empty local ledger is never sufficient.
    """
    if (enrollment is None or type(lost) is not LostStopReply or not callable(current)
            or type(lost.previous) is not FinalizationEnrollment
            or any(type(x) is not str or not _DIGEST.fullmatch(x)
                   for x in (lost.instance_id, lost.request_sha256))):
        raise StopUnproven('store-outcome-unknown')
    previous = lost.previous
    context = previous.context()
    slot = sha256(json.dumps(context, sort_keys=True, separators=(',', ':')).encode('ascii')).hexdigest()
    if (type(node_path) is not str or node_path != previous.node_path
            or type(plan) is not dict or type(plan.get('storeParent')) is not str
            or previous.stop_directory != plan['storeParent'] + '/stop-v1/' + slot):
        raise StopUnproven('store-outcome-unknown')
    pins = dict(**context, generationSequence=previous.generation_sequence,
                instanceId=lost.instance_id, requestSha256=lost.request_sha256)
    # Freeze the host's complete mount plan before the first observation.
    def frame():
        return json.dumps(dict(plan=plan, pins=pins), ensure_ascii=False,
                          allow_nan=False, separators=(',', ':')).encode('utf-8')

    request = frame()
    if len(request) > _MAX_REQUEST:
        raise StopUnproven('store-outcome-unknown')
    state = 'ready'

    def confirmed():
        return current(enrollment, lost) is True and frame() == request and state == 'checking'

    def reconcile_history(candidate):
        nonlocal state
        if state != 'ready':
            # An overlapping check must also invalidate the outer call,
            # even if the evidence provider ignores the nested refusal.
            state = 'failed'
            return False
        # Poison before I/O. Even an interruption or a lost child reply
        # must prevent a later successful sync from clearing this refusal.
        state = 'checking'
        try:
            if candidate is not enrollment or not confirmed():
                return False
            reply = _host_reply(node_path, _CHECKER, [], request)
            if state != 'checking' or reply != 'history-checked' or not confirmed():
                return False
            state = 'ready'
            return True
        finally:
            if state == 'checking':
                state = 'failed'

    return reconcile_history


def _write_finalization_receipt(enrollment, capture_version, request, *, before_send=None, helpers=None):
    binding = dict(stopEvidenceDirectory=enrollment.stop_directory, expectedContext=enrollment.context(),
                   expectedGenerationSequence=enrollment.generation_sequence, expectedFinalCaptureVersion=capture_version)
    kept = {} if helpers is None else {'helpers': helpers}
    wire = _writer_reply(enrollment, binding, request, before_send=before_send, **kept)
    try:
        reply = json.loads(wire)
        if (type(reply) is dict and set(reply) == {'kind', 'generationSequence', 'finalCaptureVersion', 'stopEvidenceVersion'}
                and reply['kind'] == 'recorded' and type(reply['generationSequence']) is int
                and reply['generationSequence'] == enrollment.generation_sequence
                and reply['finalCaptureVersion'] == capture_version
                and type(reply['stopEvidenceVersion']) is str and _DIGEST.fullmatch(reply['stopEvidenceVersion'])
                and _compact(reply) == wire):
            return reply
    except ValueError:
        pass
    raise StopUnproven('stop-writer-unavailable')
