"""#75 authority phase: own the human authority, with no console yet. Not attached.

`lib/strict-launcher.py` still has None in its authority slot. This phase checks the
history lease before it starts anything, and the agent phase checks it again at every
admission. It opens approved fills only, and never observes the workspace.
The approval-only command's slot is None too. Its phase, approval_authority, opens
skeletons only, and can observe the enrolled project directory.
See docs/strict-protected-bootstrap.md, "Authority phase".

It publishes the AuthorityStage that the console phase passes to stage_console(), and
the retire() that the stop phase uses. Linux only.
"""
import json
import os
from pathlib import Path
import runpy
import socket
import time

_LIB = Path(__file__).resolve().parent
_EXEC = runpy.run_path(str(_LIB / "strict-pinned-exec.py"))
_stage_authority = runpy.run_path(str(_LIB / "strict-protected-generation.py"))["stage_authority"]

SCHEMA, RETIREMENT = "strict-launcher-authority/v1", "strict-launcher-authority-retirement/v1"
ENDED = "strict-launcher-ended-authority/v1"
_WORKER = str(_LIB / "strict-launcher-authority-worker.mjs")
_SELECTED = ("projectId", "sessionId", "reviewRoundId", "phase", "reviewVersion", "captureVersion", "revision")
_STATE_KEYS = {*_SELECTED, "protocolVersion", "approvedVersion", "approvedCaptureVersion"}
_MAX_REPLY = 4096
_STOP_SECONDS = 1.5  # The launcher stops waiting for a stop call after 2.


class _Late(Exception):
    pass


class _Worker:
    """The launcher's end of the link, and what the process proved when it retired."""

    def __init__(self):
        self.link, self.theirs = socket.socketpair()
        self.process, self.opened, self._retired, self._ending = None, False, None, False

    def close(self):
        self.link.close()
        self.theirs.close()
        return True

    def _read(self, until, *, whole):
        """One line, or everything up to end of file."""
        data = b""
        while whole or not data.endswith(b"\n"):
            left = until - time.monotonic()
            if left <= 0:
                raise _Late
            self.link.settimeout(left)
            try:
                chunk = self.link.recv(_MAX_REPLY + 1 - len(data))
            except TimeoutError:
                raise _Late from None
            if not chunk and whole:
                return data
            data += chunk
            if not chunk or len(data) > _MAX_REPLY:
                raise RuntimeError("authority reply invalid")
        return data

    def open(self, request, seconds):
        self.opened = True  # From here it may hold the store's lock.
        self.link.settimeout(seconds)
        self.link.sendall(json.dumps(request).encode() + b"\n")
        return json.loads(self._read(time.monotonic() + seconds, whole=False))["binding"]

    def retire(self, seconds, *, ended=False):
        """Ask the process to finish and prove it. Never signals it. The first answer is
        final, even if a deadline interrupts this: a partly read reply proves nothing.
        It settles a live session. With `ended`, for a stop that finalizes, it settles
        only a revoked one, under another schema, and teardown then expects the same."""
        self._ending = self._ending or ended is True
        if self._retired is None:
            self._retired = (None, "late", None)
            self._retired = self._retire(time.monotonic() + seconds)
        binding, code, history = self._retired
        if code is None and history != ("history-ended" if ended else "history-checked"):
            binding, code = None, "history-unsettled"
        return {"schema": ENDED if ended else RETIREMENT, "settled": code is None, "binding": binding and dict(binding), "code": code}

    def _retire(self, until):
        try:
            try:
                self.link.shutdown(socket.SHUT_WR)
            except OSError:
                pass  # It is gone already. Its last words may still be here.
            lines = self._read(until, whole=True).splitlines()
            while self.exited(self.process) is False:
                if time.monotonic() >= until:
                    raise _Late
                time.sleep(0.005)
            if self.process.returncode != 0:
                return None, "exit-failed", None
            replies = [json.loads(line) for line in lines]
        except _Late:
            return None, "late", None
        except (OSError, RuntimeError, ValueError):
            return None, "link-failed", None
        if {"updates": "close-failed"} in replies:
            return None, "updates-close-failed", None
        if len(replies) != 1 or type(replies[0]) is not dict or set(replies[0]) != {"history", "binding"}:
            return None, "link-failed", None
        history, binding = replies[0]["history"], replies[0]["binding"]
        if history not in ("history-checked", "history-ended") or not _is_binding(binding):
            return None, "history-unsettled", None
        return binding, None, history

    # What the launcher calls. The process starts no others, so its own exit is the
    # whole proof. own_pinned_child doesn't fit: its stop kills at once, which could cut
    # a commit in half, and its exit proof says nothing about the history. Here only
    # exited() reaps the process, for retirement and teardown alike. The other phases
    # only look, without reaping.

    def stop(self, process):
        try:
            if self.opened:
                self.retire(_STOP_SECONDS)
        finally:
            if self.exited(process) is False:
                process.kill()

    def exited(self, process):
        """False while it runs. Once it is gone, True only if it left nothing open: one
        that was killed or died may have left the lock or an unknown commit, which is None."""
        if process.poll() is None:
            return False
        return True if not self.opened or self.retire(_STOP_SECONDS, ended=self._ending)["settled"] else None


class _Project:
    """The enrolled project directory itself. Renaming or replacing it later changes nothing here."""

    def __init__(self, identity):
        self.fd = os.open(identity["path"], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        try:
            found = os.fstat(self.fd)
            self.enrolled = (found.st_dev, found.st_ino) == (identity["dev"], identity["ino"])
        except BaseException:
            self.close()  # Nobody else knows this descriptor yet.
            raise

    def close(self):
        fd, self.fd = self.fd, None
        if fd is not None:
            os.close(fd)
        return True


def _is_binding(value):
    return type(value) is dict and set(value) == _STATE_KEYS


def _opened(binding, opens, selection):
    """Exactly the state this selection opens. False equals 0 in Python, so the
    two numbers need their own type checks."""
    approved = (None, None) if opens == "skeleton" else (selection["reviewVersion"], selection["captureVersion"])
    return (_is_binding(binding) and binding == {
                **{name: selection[name] for name in _SELECTED}, "protocolVersion": 2,
                "approvedVersion": approved[0], "approvedCaptureVersion": approved[1]}
            and type(binding["protocolVersion"]) is int and type(binding["revision"]) is int)


def _open_pipe():
    read_fd, write_fd = os.pipe()
    os.set_blocking(write_fd, False)  # A listener that stops reading must never block a commit.
    return os.fdopen(read_fd, "rb", buffering=0), os.fdopen(write_fd, "wb", buffering=0)


def _close_both(files):
    for file in files:
        file.close()  # Closing twice is harmless: these are objects, not numbers.
    return True


def make_authority(opens="fill", *, worker=_WORKER):
    """`opens` is the only phase a selection may be in: "fill" for an ordinary launch,
    "skeleton" for the approval command. Each command's table fixes it, never an input.
    The approval command's authority also publishes `approvalPipe`: the read end of a
    pipe on which the worker writes one opening for the listener, then closes its end.
    This process never reads it. Everything else comes from the earlier phases.
    `worker` is for tests. After Codex's rehearsal branch, codex/rehearse-75-combined."""
    if opens not in ("fill", "skeleton"):
        raise ValueError("invalid authority phase")

    def adapter(context):
        def refuse(code):
            return {"phase": "authority", "ok": False, "code": code}

        try:
            node = context.published("preflight")["node"]
            directories, history = context.published("directories"), context.published("history")
        except KeyError:
            return refuse("prerequisite-unavailable")
        plan, selection = directories["storePlan"], history["selection"]
        # An agent starts after a fill is opened. A skeleton is approved in a separate command
        # with no agent, so this rule is the phase's and not the worker's.
        if selection["phase"] != opens:
            return refuse("evidence-invalid")
        holds_lease = history.get("holdsLease")
        if not callable(holds_lease):
            return refuse("evidence-invalid")

        def reconcile(enrollment):  # LaunchAdmission calls this too, before every start.
            return enrollment is history["enrollment"] and holds_lease() is True

        project = None
        if opens == "skeleton":
            def open_project():
                try:
                    return _Project(history["projectIdentity"])
                except OSError:
                    raise context.NotAcquired("evidence-invalid") from None
            try:
                project = context.own_stream(open_project, _Project.close)
            except context.NotAcquired as error:
                return refuse(str(error))
            if not project.enrolled:
                return refuse("evidence-invalid")
        inherited = () if project is None else (project.fd,)
        opening = None
        if project is not None:
            # Made before the worker, so only it and the listener ever hold an end.
            opening, sender = context.own_stream(_open_pipe, _close_both)
            inherited += (sender.fileno(),)

        # Made first, so no commit can fall between the binding and the first update.
        updates, writer = context.own_stream(_open_pipe, _close_both)
        owned = context.own_stream(_Worker, _Worker.close)
        controls = []

        def launch(control):
            def start():  # The kernel kills it when the launcher dies, even if it is stopped.
                return _EXEC["spawn_pinned_executable"](
                    node["path"], node["sha256"], [worker], allow_self_owned=node.get("allowSelfOwned", False),
                    excluded_roots=(plan["storeParent"], plan["project"], plan["scratch"], directories["privatePath"]),
                    stdin=owned.theirs, pass_fds=(control, writer.fileno(), *inherited),
                    preexec_fn=_EXEC["make_pdeathsig_preexec"](), not_acquired=context.NotAcquired)
            controls.append(control)
            owned.process = context.own_child(start, owned.stop, owned.exited)
            return owned.process

        # The child is owned first, then the stage. Nested the other way, a deadline in
        # this step would leave the launcher unable to prove what had been acquired.
        try:
            staged = _stage_authority(history["enrollment"], launch, reconcile_history=reconcile)
            context.own_stream(lambda: staged, lambda staged: staged.close() is None)
        except context.NotAcquired as error:
            code = str(error)  # A pin refusal's own code, or that the start itself failed.
            return refuse("step-failed" if code == "spawn-failed" else code)
        except Exception:
            if controls:
                raise
            return refuse("store-outcome-unknown")  # The lease wasn't shown to be ours.
        pipe = writer.fileno()
        writer.close()  # The worker has the only copy now, so its death ends the updates.
        owned.theirs.close()
        request = {"op": "open", "plan": plan, "selection": selection, "control": controls[0], "updates": pipe}
        if project is not None:
            request["project"] = project.fd
            project.close()  # Only the worker's copy is left, under the same number.
            request["opening"] = sender.fileno()
            sender.close()  # Only the worker can write it now. The listener sees its close.

        try:
            # Opening takes the store's locks and syncs. Any other end leaves that unknown.
            with context.mutation():
                binding = owned.open(request, context.remaining())
                if not _opened(binding, opens, selection):
                    raise RuntimeError("the authority opened another state")
        except Exception:
            return refuse("store-outcome-unknown")
        published = {"schema": SCHEMA, "process": owned.process, "stage": staged, "binding": binding,
                     "updates": updates, "retire": owned.retire}
        if opening is not None:
            published["approvalPipe"] = opening
        context.publish(published)
        return {"phase": "authority", "ok": True}

    return adapter


authority = make_authority()
approval_authority = make_authority("skeleton")
