"""#75 listener phase: own the loopback decision listener. Not attached.

`lib/strict-launcher.py` still has None in its listener slot. make_adapter()
needs a select(context) that reads what the earlier phases publish. Those phases
aren't attached yet (docs/strict-protected-bootstrap.md, "Listener phase").
The ordinary selection carries no approval. An optional private startup pipe
is for an approval-only skeleton with independent notes and outcome evidence.

Linux only. The worker starts no processes, so its own exit is the whole proof.
"""
import base64
import fcntl
import hashlib
import hmac
from http.client import HTTPConnection
import io
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import select as polling
import socket
import stat
import time

_WORKER = Path(__file__).resolve().with_name("strict-launcher-listener-worker.mjs")
_EXEC = runpy.run_path(str(_WORKER.with_name("strict-pinned-exec.py")))
_is_canonical_abs = _EXEC["is_canonical_abs"]
_MAX_REPLY = 8192
_PAGE_PHASES = {"skeleton": "scaffold", "fill": "fill", "finalized": "done"}  # By authority phase.
_STATE_KEYS = {"protocolVersion", "projectId", "sessionId", "reviewRoundId", "phase", "reviewVersion",
               "captureVersion", "approvedVersion", "approvedCaptureVersion", "revision"}
_READINESS_SEQUENCE = -1  # Its _NOT_FOR_ADMISSION. A test compares them.
_SEEN_KEYS = ("phase", "revision", "reviewVersion", "captureVersion")


class _Link:
    """The private launcher end of the worker's stdin socketpair."""

    def __init__(self):
        self.parent, self.child = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        self.usable = True

    def close(self):
        self.parent.close()
        self.child.close()
        return True

    def ask(self, request, seconds):
        """One request, one reply line. After any failure the link stays unusable,
        so a late reply can never answer a later request."""
        if not self.usable:
            raise RuntimeError("listener link unusable")
        self.usable = False
        until = time.monotonic() + seconds
        data = json.dumps(request).encode() + b"\n"
        reply = b""
        while not reply.endswith(b"\n"):
            left = until - time.monotonic()
            if left <= 0:
                raise TimeoutError("listener reply late")
            self.parent.settimeout(left)
            if data:
                self.parent.sendall(data)
                data = b""
                continue
            chunk = self.parent.recv(_MAX_REPLY + 1 - len(reply))
            reply += chunk
            if not chunk or len(reply) > _MAX_REPLY:
                raise RuntimeError("listener reply invalid")
        answer = json.loads(reply)
        self.usable = True
        return answer


class Listener:
    """What the phase publishes. StopHandoff.bind_reopen reads process and generation."""

    def __init__(self, process, generation, port, link):
        self.process, self.generation, self.port, self._link = process, generation, port, link

    def mint(self, seconds, phrase=None):
        """A fresh one-time URL for the launcher-owned browser. It revokes every
        earlier URL and tab. It is a secret: never print it or put it in argv."""
        url = self._link.ask({"op": "mint", "phrase": phrase}, seconds)["url"]
        # Exactly that: the browser phase sends it on with the display it opens on.
        if type(url) is not str or not re.fullmatch(f"http://127[.]0[.]0[.]1:{self.port}/#n=[A-Za-z0-9_-]{{43}}", url):
            raise RuntimeError("listener URL invalid")
        return url

    def viewed(self, seconds):
        """True once, after a tab from the latest mint() loaded the selected capture."""
        return self._link.ask({"op": "viewed"}, seconds)["viewed"] is True


def _start(context, node, link, updates, *opening):
    """Run the worker with the Node file that preflight checked, from its open descriptor.
    It gets its own session, so no controlling terminal and no terminal signals, and only
    the link, update pipe and optional approval pipe. Ids and paths go over the link, not through argv. A
    stopped or busy worker can't notice its link closing, so it dies with the launcher."""
    return _EXEC["own_pinned_child"](context, node["path"], node["sha256"], [str(_WORKER)],
                                     allow_self_owned=node["allowSelfOwned"], stdin=link.child,
                                     pass_fds=(updates.fileno(), *opening), preexec_fn=_EXEC["make_pdeathsig_preexec"]())


def _decode(value):
    return base64.urlsafe_b64decode(value + "=")


def _check_answers(listener, binding, seconds):
    """Load the state as a tab would. The MAC key came from the one-time bind, so
    the answer is from the process that minted the URL and names this binding."""
    origin = f"http://127.0.0.1:{listener.port}"
    nonce = listener.mint(seconds).partition("#n=")[2]
    connection = HTTPConnection("127.0.0.1", listener.port, timeout=seconds)

    def call(method, path, body=None, **headers):
        headers = {name.replace("_", "-"): value for name, value in headers.items()}
        connection.request(method, path, body, {"Sec-Fetch-Site": "same-origin", **headers})
        response = connection.getresponse()
        data = response.read(_MAX_REPLY + 1)
        if response.status != 200 or len(data) > _MAX_REPLY:
            raise RuntimeError("listener answer invalid")
        return response, data
    try:
        _, data = call("POST", "/api/bind", json.dumps({"nonce": nonce}), Origin=origin,
                       Content_Type="application/json")
        bound = json.loads(data)
        request = secrets.token_urlsafe(32)
        response, data = call("GET", "/api/state", x_skel_tab=bound["tab"], x_skel_req=request)
    finally:
        connection.close()
    signed = f"200\n/api/state\n{bound['tab']}\n{request}\n".encode() + data
    expected = hmac.new(_decode(bound["key"]), signed, hashlib.sha256).digest()
    if (not hmac.compare_digest(expected, _decode(response.getheader("x-skel-mac") or ""))
            or json.loads(data) != {"binding": binding}):
        raise RuntimeError("listener answer unauthenticated")
    listener.mint(seconds)  # Revokes the tab used here. Nobody receives this URL.


def _page_binding(state):
    """The page's binding for an authority state, or None. The authority has no
    pendingNotes: True is the value under which no approve code can be offered."""
    if (type(state) is not dict or set(state) != _STATE_KEYS or type(state["phase"]) is not str
            or state["phase"] not in _PAGE_PHASES or type(state["revision"]) is not int
            or not 0 <= state["revision"] < 1 << 53):
        return None
    page = {**state, "phase": _PAGE_PHASES[state["phase"]], "pendingNotes": True}
    del page["revision"]  # The page has no field for it.
    return page


def _confirmed(state, report, generation):
    """Whether the report that `readiness` published still shows the state the
    authority attached with, for this console generation. Only it carries admissions.
    launch_report() belongs to the agent phase, and its sequence is refused."""
    seen = getattr(report, "state", None)
    return (generation is not None and getattr(report, "origin", None) is generation
            and getattr(report, "sequence", None) == _READINESS_SEQUENCE
            and type(getattr(report, "requested_at", None)) is int  # None: not an answer to a challenge.
            and type(seen) is dict and type(seen.get("revision")) is int
            and seen == {**{key: state[key] for key in _SEEN_KEYS}, "admissions": "live"})


def _one_way(updates):
    """Whether this is the read end of a pipe, so the listener can't answer on it."""
    try:
        return (type(updates) is io.FileIO and updates.fileno() > 2
                and stat.S_ISFIFO(os.fstat(updates.fileno()).st_mode)
                and fcntl.fcntl(updates.fileno(), fcntl.F_GETFL) & os.O_ACCMODE == os.O_RDONLY)
    except (OSError, ValueError):  # ValueError: already closed.
        return False


def _opening(approval, state, updates):
    """The host must supply a completed, separate anonymous pipe from the
    pinned authority. Never drain it into Python or wait for another write."""
    if (type(approval) is not dict or set(approval) != {"pipe", "state", "pendingNotes", "uncertain"}
            or state["phase"] != "skeleton" or _page_binding(approval["state"]) is None
            or approval["state"] != state or type(approval["pendingNotes"]) is not bool
            or approval["uncertain"] is not False or not _one_way(approval["pipe"])):
        return False
    fd = approval["pipe"].fileno()
    if not os.readlink(f"/proc/self/fd/{fd}").startswith("pipe:[") or os.path.samestat(os.fstat(fd), os.fstat(updates.fileno())):
        return False
    poll = polling.poll()
    poll.register(fd, polling.POLLIN)
    poll.register(updates.fileno(), polling.POLLIN)
    # A queued commit, even at the same revision, invalidates this opening.
    return poll.poll(0) == [(fd, polling.POLLIN | polling.POLLHUP)]


def make_adapter(select):
    """select(context) returns node, captures, state, generation and
    updates: the `node` record that preflight published, the absolute capture store directory, the
    binding the authority attachment returned, the console's generation, and the read end of the
    pipe on which the authority sends its full binding after each commit. That is an
    unbuffered file object, not a number: this phase closes it once the worker has its
    copy, and the phase that made it can still close it safely. Only the authority may
    hold the write end: the listener takes end of file as a lost authority.
    The console's report isn't selected: it is always the one `readiness` published.
    Optional approval carries a separate one-shot pipe and the host's notes
    and outcome evidence for this exact state. The page still requires C5."""
    def adapter(context):
        def refuse(code):
            return {"phase": context.phase, "ok": False, "code": code}

        chosen = select(context)
        required = {"node", "captures", "state", "generation", "updates"}
        if type(chosen) is not dict or set(chosen) not in (required, required | {"approval"}):
            return refuse("evidence-invalid")
        node, captures, binding = chosen["node"], chosen["captures"], _page_binding(chosen["state"])
        updates = chosen["updates"]
        if node is None:
            return refuse("prerequisite-unavailable")
        if (type(node) is not dict or not {"path", "sha256", "allowSelfOwned"} <= set(node) or not _is_canonical_abs(captures)
                or binding is None or not _confirmed(chosen["state"], context.published("readiness"), chosen["generation"])
                or not _one_way(updates)):
            return refuse("evidence-invalid")
        pipe = updates.fileno()  # The worker's copy has the same number.
        request = {"op": "open", "captures": captures, "state": chosen["state"], "updates": pipe}
        opening = ()
        if "approval" in chosen:
            approval = chosen["approval"]
            if not _opening(approval, chosen["state"], updates):
                return refuse("evidence-invalid")
            opening = (approval["pipe"].fileno(),)
            binding["pendingNotes"] = approval["pendingNotes"]
            request["approval"] = {"fd": opening[0], "pendingNotes": approval["pendingNotes"],
                                   "uncertain": approval["uncertain"]}

        link = context.own_stream(_Link, _Link.close)
        try:
            child = _start(context, node, link, updates, *opening)
        except context.NotAcquired as error:
            if str(error) in ("evidence-invalid", "prerequisite-unavailable"):  # Not the file preflight saw.
                return refuse(str(error))
            raise  # The start itself failed.
        # Only once the worker is owned: a close can fail. Then only the worker has the
        # read end, so the authority sees a dead listener at once.
        link.child.close()
        updates.close()
        if opening:
            approval["pipe"].close()
        port = link.ask(request, context.remaining())["port"]
        if type(port) is not int or not 1 <= port <= 65535:
            return refuse("evidence-invalid")
        listener = Listener(child, chosen["generation"], port, link)
        _check_answers(listener, binding, context.remaining())
        context.publish(listener)
        return {"phase": context.phase, "ok": True}
    return adapter
