"""Production preflight observers for #75 (sts-21k3k PRs 1–3).

Stdlib-only module designed to run under ``/usr/bin/python3 -I -S``.
Unattached: no launcher slots are modified. Strict status remains ``unverified``.

Provides:
- ``validate_sandbox_args(sandbox_args)``: validates caller-supplied Bubblewrap
  namespace/mount arguments so probes test the exact sandbox configuration the
  launcher uses without duplicating a second copy.
- ``run_sandbox_probe(...)``: shared headless Bubblewrap probe runner that
  verifies both ``bwrap`` and the inner Python binary through
  ``strict-pinned-exec.py`` before execution, bounds waits to
  ``context.remaining()``, and proves process-group teardown (surfacing
  ``cleanup: "unproven"`` instead of masking it).
- ``make_seccomp_observer(...)``: returns ``observe_seccomp(context)`` producing
  exact ``evaluate_x13_preflight`` observations, including an unfiltered
  positive control confirming ``filtered_filters > control_filters``.
- ``make_isolation_observer(...)``: returns ``observe_isolation(context)`` for
  the four ``HOST_ISOLATION_CHECKS`` keys (``interop``, ``mnt``,
  ``session_bus``, ``browser_opener``) with fail-closed positive controls.
- ``make_display_observer(...)``: returns ``observe_display(context)`` producing
  exact ``evaluate_display_preflight`` observations with fail-closed positive
  controls (``stat()`` only on real display paths; connects only to an
  observer-owned synthetic abstract socket).
- ``make_runtime_observer(...)``: returns ``observe_runtime(pins, context)``
  verifying all four executable digests against ``pins`` before running any
  metadata or ``--version`` command, executing ``--version`` inside the
  Bubblewrap sandbox from open pinned descriptors (no network, empty env,
  fresh ``/home`` and ``/tmp``), collecting ``findmnt``/namespaces/userns
  sysctls, and returning a canonical ``strict-runtime-receipt/v1`` or
  ``{"kind": "cleanup-unproven"}`` without caching.

SAFETY:
- Never connects to any live WSLg, X11, Wayland, Pulse, or session-bus socket;
  real host paths and sockets are inspected with ``stat()`` only, and connect
  probes target only synthetic listeners owned by the observer.
- Never executes any Windows (MZ) binary, not even as a positive control;
  interop checks read ``/proc/sys/fs/binfmt_misc/WSLInterop`` and ``stat()``
  ``/run/WSL`` and the parsed interpreter path only.
- Never catches ``BaseException``.
"""

from contextlib import ExitStack
import errno
import hashlib
import json
import math
import os
from pathlib import Path
import platform
import runpy
import secrets
import shutil
import socket
import stat
import subprocess
import tempfile
import time

_LIB = Path(__file__).resolve().parent
_SECCOMP = runpy.run_path(str(_LIB / "strict-desktop-seccomp.py"))
_DISPLAY = runpy.run_path(str(_LIB / "strict-desktop-display.py"))
_EXEC = runpy.run_path(str(_LIB / "strict-pinned-exec.py"))
_PREFLIGHT = runpy.run_path(str(_LIB / "strict-launcher-preflight.py"))
_RUNTIME = runpy.run_path(str(_LIB / "strict-runtime-policy.py"))
_DIGESTS = runpy.run_path(str(_LIB / "strict-runtime-digests.py"))

_DISPLAY_ENV_VARS = tuple(sorted(_DISPLAY["DISPLAY_ENV_VARS"]))
_REQUIRED_DISPLAY_PATHS = tuple(_DISPLAY["REQUIRED_DISPLAY_PATHS"])
_DISPLAY_ENV_SENTINELS = {
    "DISPLAY": ":99",
    "WAYLAND_DISPLAY": "wayland-99",
    "XAUTHORITY": "/nonexistent/Xauthority",
    "XDG_RUNTIME_DIR": "/nonexistent/xdg",
    "DBUS_SESSION_BUS_ADDRESS": "unix:path=/nonexistent/bus",
    "PULSE_SERVER": "unix:/nonexistent/pulse",
    "WSL_INTEROP": "/run/WSL/1_interop",
    "WSLENV": "SENTINEL",
}

_seccomp_program_for_arch = _SECCOMP["seccomp_program_for_arch"]
_AF_VSOCK = _SECCOMP["AF_VSOCK"]
_NR_IO_URING_SETUP = _SECCOMP["NR_IO_URING_SETUP"]
_EAFNOSUPPORT = _SECCOMP["EAFNOSUPPORT"]
_ENOSYS = _SECCOMP["ENOSYS"]

_open_pinned_executable = _EXEC["open_pinned_executable"]
_spawn_open_pinned = _EXEC["spawn_open_pinned"]
_writable_parent = _EXEC["writable_parent"]
_digest_now = _EXEC["digest_now"]
_is_canonical_abs = _EXEC["is_canonical_abs"]
_is_digest = _EXEC["is_digest"]
_PinnedExecError = _EXEC["PinnedExecError"]
_make_group_controls = _EXEC["_make_group_controls"]
_io_without_reap = _EXEC["_io_without_reap"]
_safe_ancestors = _EXEC["safe_ancestors"]
_overlaps = _EXEC["overlaps"]
_stat_tuple = _EXEC["_stat_tuple"]

_PIN_FIELDS = _RUNTIME["PIN_FIELDS"]
_ReceiptUnavailable = _RUNTIME["ReceiptUnavailable"]
_receipt_from_observations = _RUNTIME["receipt_from_observations"]
_runtime_digests = _DIGESTS["runtime_digests"]
_DigestUnavailable = _DIGESTS["DigestUnavailable"]
_DigestCleanupFailed = _DIGESTS["DigestCleanupFailed"]
_MAX_DIGEST_BYTES = _DIGESTS["MAX_BYTES"]

HOST_ISOLATION_CHECKS = _PREFLIGHT["HOST_ISOLATION_CHECKS"]
MAX_PROBE_BYTES = 65536
MAX_BINFMT_BYTES = 4096
MAX_VERSION_BYTES = 65536
MAX_SYSCTL_BYTES = 4096
ABSENT_ERRNOS = frozenset((errno.ENOENT, errno.ENOTDIR))
_ECONNREFUSED = errno.ECONNREFUSED
_RUNTIME_CLEANUP_UNPROVEN = {"kind": "cleanup-unproven"}
_CLONE_POLICY_PATH = "/proc/sys/kernel/unprivileged_userns_clone"
_USERNS_MAX_PATH = "/proc/sys/user/max_user_namespaces"


class _RuntimeCleanupUnproven(Exception):
    pass

_INTEROP_ENV = ("WSL_INTEROP", "WSLENV")
_BUS_ENV = ("DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR")
_OPENER_ENV = ("BROWSER", "DISPLAY", "WAYLAND_DISPLAY", *_BUS_ENV, *_INTEROP_ENV)
_WSLINTEROP_PATHS = (
    "/proc/sys/fs/binfmt_misc/WSLInterop",
    "/proc/sys/fs/binfmt_misc/WSLInterop-late",
)
_FORBIDDEN_SANDBOX_FLAGS = frozenset(("--", "--seccomp", "--args", "--add-seccomp-fd"))
_FORBIDDEN_SANDBOX_PREFIXES = ("--seccomp=", "--args=", "--add-seccomp-fd=")

_SECCOMP_WORKER = r"""
import ctypes, json, os, resource, socket, sys
resource.setrlimit(resource.RLIMIT_FSIZE, (65536, 65536))
plan = json.loads(sys.argv[1])
mode, filters = -1, -1
try:
    with open("/proc/self/status", "r", encoding="ascii", errors="replace") as fh:
        for line in fh.read(65536).splitlines():
            if line.startswith("Seccomp:"):
                mode = int(line.split(":", 1)[1].strip())
            elif line.startswith("Seccomp_filters:"):
                filters = int(line.split(":", 1)[1].strip())
except (OSError, ValueError):
    pass
try:
    s = socket.socket(plan["afVsock"], socket.SOCK_STREAM)
    s.close()
    vsock_err = 0
except OSError as exc:
    vsock_err = exc.errno if exc.errno is not None else -1
libc = ctypes.CDLL(None, use_errno=True)
rc = libc.syscall(plan["nrIoUringSetup"], 1, ctypes.c_void_p(0))
if rc >= 0:
    os.close(rc)
    uring_err = 0
else:
    uring_err = ctypes.get_errno()
print(json.dumps({
    "seccomp_mode": mode,
    "probe_filters": filters,
    "vsock_errno": vsock_err,
    "io_uring_errno": uring_err,
}, separators=(",", ":")))
"""

_ISOLATION_WORKER = r"""
import errno, json, os, resource, socket, stat, sys
resource.setrlimit(resource.RLIMIT_FSIZE, (65536, 65536))
plan = json.loads(sys.argv[1])
out = {
    "env": sorted(k for k in plan["envKeys"] if k in os.environ),
    "stat": {},
    "connect": {},
}
for p in plan["stat"]:
    try:
        st = os.stat(p)
        out["stat"][p] = "socket" if stat.S_ISSOCK(st.st_mode) else "present"
    except OSError as exc:
        out["stat"][p] = exc.errno if exc.errno is not None else -1
for label, kind, addr in plan["connect"]:
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(1.0)
    try:
        target = ("\0" + addr[1:]) if kind == "abstract" else addr
        sock.connect(target)
        out["connect"][label] = "connected"
    except OSError as exc:
        out["connect"][label] = exc.errno if exc.errno is not None else -1
    finally:
        sock.close()
print(json.dumps(out, separators=(",", ":")))
"""


def validate_sandbox_args(sandbox_args):
    """Validate caller-supplied Bubblewrap args; refuse separators and hidden seccomp flags."""
    if type(sandbox_args) not in (tuple, list) or len(sandbox_args) == 0:
        raise ValueError("sandbox_args must be a non-empty tuple or list")
    out = []
    for item in sandbox_args:
        if type(item) is not str or not item or "\x00" in item:
            raise ValueError("sandbox_args items must be non-empty strings without NUL")
        if item in _FORBIDDEN_SANDBOX_FLAGS or item.startswith(_FORBIDDEN_SANDBOX_PREFIXES):
            raise ValueError(f"forbidden item in sandbox_args: {item}")
        out.append(item)
    return tuple(out)


def _valid_extra_args(extra_args):
    if type(extra_args) not in (tuple, list):
        return None
    for item in extra_args:
        if type(item) is not str or not item or "\x00" in item or item == "--":
            return None
    return tuple(extra_args)


def _positive_finite(value):
    return type(value) in (int, float) and math.isfinite(value) and value > 0


def _read_status_filters(path="/proc/self/status"):
    try:
        with open(path, "r", encoding="ascii", errors="replace") as fh:
            raw = fh.read(65536)
        for line in raw.splitlines():
            if line.startswith("Seccomp_filters:"):
                val = int(line.split(":", 1)[1].strip())
                return val if val >= 0 else None
    except (OSError, ValueError):
        return None
    return None


def _prove_stopped(proc, stop, exited):
    if exited(proc) is True:
        return True
    deadline = time.monotonic() + 0.25
    while time.monotonic() < deadline:
        if exited(proc) is True:
            return True
        time.sleep(0.01)
    stop(proc)
    return exited(proc) is True


def _probe_result(status, code, data, cleanup):
    return {"status": status, "code": code, "data": data, "cleanup": cleanup}


def _resolve_python_path(python_path):
    return os.path.realpath("/usr/bin/python3") if python_path is None else python_path


def _verify_pinned(exe_path, expected_sha256, *, excluded_roots, allow_self_owned):
    if not _is_canonical_abs(exe_path) or not _is_digest(expected_sha256):
        return None, _probe_result("failed", "evidence-invalid", None, "stopped")
    if _writable_parent(exe_path, allow_self_owned):
        return None, _probe_result("failed", "evidence-invalid", None, "stopped")
    try:
        pinned = _open_pinned_executable(
            exe_path,
            expected_sha256,
            excluded_roots=excluded_roots,
            allow_self_owned=allow_self_owned is True,
        )
    except _PinnedExecError as err:
        if err.code == "prerequisite-unavailable":
            return None, _probe_result("unavailable", "prerequisite-unavailable", None, "stopped")
        return None, _probe_result("failed", "evidence-invalid", None, "stopped")
    if not pinned.is_elf:
        pinned.close()
        return None, _probe_result("failed", "evidence-invalid", None, "stopped")
    return pinned, None


def run_sandbox_probe(
    context,
    *,
    bwrap_path,
    bwrap_sha256,
    sandbox_args,
    worker_code,
    plan,
    extra_bwrap_args=(),
    python_path=None,
    python_sha256=None,
    env=None,
    pass_fds=(),
    excluded_roots=(),
    allow_self_owned_bwrap=False,
    allow_self_owned_python=False,
    timeout_s=10.0,
):
    """Run one headless Bubblewrap probe using pinned ``bwrap`` and ``python3``.

    Returns ``{"status": "ok"|"failed"|"timeout"|"unavailable", "code": ...,
    "data": dict|None, "cleanup": "stopped"|"unproven"}``. Never catches
    ``BaseException``.
    """
    try:
        base_args = validate_sandbox_args(sandbox_args)
    except ValueError:
        return _probe_result("failed", "evidence-invalid", None, "stopped")
    extra = _valid_extra_args(extra_bwrap_args)
    if (
        extra is None
        or type(worker_code) is not str
        or type(plan) is not dict
        or not _positive_finite(timeout_s)
        or type(allow_self_owned_bwrap) is not bool
        or type(allow_self_owned_python) is not bool
    ):
        return _probe_result("failed", "evidence-invalid", None, "stopped")
    if not callable(getattr(context, "remaining", None)):
        return _probe_result("failed", "evidence-invalid", None, "stopped")
    not_acquired = getattr(context, "NotAcquired", None)
    if (
        not callable(getattr(context, "own_child", None))
        or not isinstance(not_acquired, type)
        or not issubclass(not_acquired, Exception)
    ):
        return _probe_result("failed", "evidence-invalid", None, "stopped")
    rem = context.remaining()
    if not _positive_finite(rem):
        return _probe_result("timeout", "deadline-exceeded", None, "stopped")
    try:
        plan_json = json.dumps(plan, separators=(",", ":"))
    except (TypeError, ValueError):
        return _probe_result("failed", "evidence-invalid", None, "stopped")

    py_path = _resolve_python_path(python_path)
    py_sha = python_sha256 if python_sha256 is not None else (_digest_now(py_path) if _is_canonical_abs(py_path) else "")
    pinned_py, err = _verify_pinned(
        py_path, py_sha, excluded_roots=excluded_roots, allow_self_owned=allow_self_owned_python
    )
    if err is not None:
        return err
    pinned_py.close()

    pinned_bwrap, err = _verify_pinned(
        bwrap_path, bwrap_sha256, excluded_roots=excluded_roots, allow_self_owned=allow_self_owned_bwrap
    )
    if err is not None:
        return err

    budget = min(timeout_s, context.remaining())
    if not _positive_finite(budget):
        pinned_bwrap.close()
        return _probe_result("timeout", "deadline-exceeded", None, "stopped")

    stop, exited = _make_group_controls()
    argv_rest = (*base_args, *extra, "--", py_path, "-I", "-S", "-B", "-c", worker_code, plan_json)

    try:
        def start():
            try:
                return _spawn_open_pinned(
                    pinned_bwrap.fd,
                    argv_rest,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    pass_fds=pass_fds,
                    cwd="/",
                    start_new_session=True,
                    preexec_fn=None,
                    cloexec_exe=True,
                    env=env,
                )
            except (OSError, subprocess.SubprocessError) as exc:
                raise not_acquired("spawn-failed") from exc

        try:
            proc = context.own_child(start, stop, exited, lasting=False)
        except not_acquired:
            return _probe_result("failed", "step-failed", None, "stopped")
        except Exception:
            return _probe_result("failed", "step-failed", None, "unproven")
    finally:
        pinned_bwrap.close()

    try:
        stdout, _stderr = _io_without_reap(proc, b"", max(0.05, min(budget, context.remaining())))
    except subprocess.TimeoutExpired:
        stop(proc)
        clean = _prove_stopped(proc, stop, exited)
        return _probe_result("timeout", "deadline-exceeded", None, "stopped" if clean else "unproven")

    if not _prove_stopped(proc, stop, exited):
        return _probe_result("failed", "step-failed", None, "unproven")
    if proc.returncode != 0 or not stdout or len(stdout) > MAX_PROBE_BYTES:
        return _probe_result("failed", "step-failed", None, "stopped")
    try:
        parsed = json.loads(stdout.decode("utf-8", "strict"))
    except (UnicodeError, ValueError):
        return _probe_result("failed", "step-failed", None, "stopped")
    if type(parsed) is not dict:
        return _probe_result("failed", "step-failed", None, "stopped")
    return _probe_result("ok", None, parsed, "stopped")


def _seccomp_obs(plat, arch, filter_bytes, supported, status, cleanup,
                 mode=-1, parent_filters=0, probe_filters=0, vsock_errno=-1, uring_errno=-1):
    return {
        "platform": plat,
        "arch": arch,
        "filter_bytes": filter_bytes,
        "seccomp_supported": supported,
        "probe": {
            "status": status,
            "seccomp_mode": mode,
            "parent_filters": parent_filters,
            "probe_filters": probe_filters,
            "vsock_errno": vsock_errno,
            "io_uring_errno": uring_errno,
            "cleanup": cleanup,
        },
    }


def make_seccomp_observer(
    *,
    bwrap_path,
    bwrap_sha256,
    sandbox_args,
    python_path=None,
    python_sha256=None,
    excluded_roots=(),
    allow_self_owned_bwrap=False,
    allow_self_owned_python=False,
    timeout_s=10.0,
):
    """Build ``observe_seccomp(context)`` matching ``evaluate_x13_preflight``.

    On hosts whose kernel lacks ``AF_VSOCK`` or ``io_uring``, the unfiltered
    control returns the same errnos, so ``filtered_filters > control_filters``
    establishes that ``--seccomp`` attached a new filter layer while the
    filtered probe's errnos confirm refusal under that filter.
    """
    validated_args = validate_sandbox_args(sandbox_args)

    def observe_seccomp(context):
        plat = platform.system()
        arch = platform.machine()
        expected = _seccomp_program_for_arch(arch)
        if plat != "Linux" or expected is None:
            return _seccomp_obs(plat, arch, expected, False, "unavailable", "stopped")
        parent_filters = _read_status_filters()
        if parent_filters is None:
            return _seccomp_obs(plat, arch, expected, False, "unavailable", "stopped")

        plan = {"afVsock": _AF_VSOCK, "nrIoUringSetup": _NR_IO_URING_SETUP}
        r_fd, w_fd = os.pipe()
        try:
            view = memoryview(expected)
            sent = 0
            while sent < len(view):
                n = os.write(w_fd, view[sent:])
                if n <= 0:
                    return _seccomp_obs(plat, arch, expected, True, "failed", "stopped", parent_filters=parent_filters)
                sent += n
            os.close(w_fd)
            w_fd = None
            filtered = run_sandbox_probe(
                context,
                bwrap_path=bwrap_path,
                bwrap_sha256=bwrap_sha256,
                sandbox_args=validated_args,
                extra_bwrap_args=("--seccomp", str(r_fd)),
                worker_code=_SECCOMP_WORKER,
                plan=plan,
                python_path=python_path,
                python_sha256=python_sha256,
                pass_fds=(r_fd,),
                excluded_roots=excluded_roots,
                allow_self_owned_bwrap=allow_self_owned_bwrap,
                allow_self_owned_python=allow_self_owned_python,
                timeout_s=timeout_s,
            )
        finally:
            if w_fd is not None:
                os.close(w_fd)
            os.close(r_fd)

        if filtered["status"] != "ok" or filtered["cleanup"] != "stopped":
            supported = filtered["status"] != "unavailable"
            return _seccomp_obs(
                plat, arch, expected, supported, filtered["status"], filtered["cleanup"],
                parent_filters=parent_filters,
            )

        control = run_sandbox_probe(
            context,
            bwrap_path=bwrap_path,
            bwrap_sha256=bwrap_sha256,
            sandbox_args=validated_args,
            worker_code=_SECCOMP_WORKER,
            plan=plan,
            python_path=python_path,
            python_sha256=python_sha256,
            excluded_roots=excluded_roots,
            allow_self_owned_bwrap=allow_self_owned_bwrap,
            allow_self_owned_python=allow_self_owned_python,
            timeout_s=timeout_s,
        )
        if control["cleanup"] != "stopped":
            return _seccomp_obs(plat, arch, expected, True, "failed", "unproven", parent_filters=parent_filters)
        if control["status"] != "ok":
            return _seccomp_obs(plat, arch, expected, True, control["status"], "stopped", parent_filters=parent_filters)

        fd = filtered["data"]
        cd = control["data"]
        f_mode = fd.get("seccomp_mode")
        f_filters = fd.get("probe_filters")
        c_filters = cd.get("probe_filters")
        f_vsock = fd.get("vsock_errno")
        f_uring = fd.get("io_uring_errno")
        if not all(type(v) is int for v in (f_mode, f_filters, c_filters, f_vsock, f_uring)):
            return _seccomp_obs(plat, arch, expected, True, "failed", "stopped", parent_filters=parent_filters)
        # Positive control: --seccomp must genuinely add a filter layer above the unfiltered sandbox.
        if f_filters <= c_filters:
            return _seccomp_obs(plat, arch, expected, True, "failed", "stopped", parent_filters=parent_filters)

        return _seccomp_obs(
            plat, arch, expected, True, "ok", "stopped",
            mode=f_mode,
            parent_filters=parent_filters,
            probe_filters=f_filters,
            vsock_errno=f_vsock,
            uring_errno=f_uring,
        )

    return observe_seccomp


def _host_stat_kind(path):
    """Return ``("socket"|"present", None)``, ``("absent", None)``, or ``("error", "step-failed")``."""
    try:
        st = os.stat(path)
        return ("socket" if stat.S_ISSOCK(st.st_mode) else "present"), None
    except OSError as exc:
        if exc.errno in ABSENT_ERRNOS:
            return "absent", None
        return "error", "step-failed"


def _inspect_wslinterop(paths=_WSLINTEROP_PATHS):
    """Read binfmt_misc WSLInterop entries without executing any Windows binary.

    Only ``FileNotFoundError``/``NotADirectoryError`` means absent; unreadable
    or malformed entries fail closed. When flag ``F`` (fix-binary) is set, the
    kernel holds an open handle to the interpreter from registration time, so
    path absence inside a sandbox is not evidence of isolation.
    """
    entries = []
    for path in paths:
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                raw = fh.read(MAX_BINFMT_BYTES)
        except (FileNotFoundError, NotADirectoryError):
            continue
        except OSError:
            return {"ok": False, "code": "step-failed"}
        lines = [line.strip() for line in raw.splitlines() if line.strip()]
        if not lines or lines[0] not in ("enabled", "disabled"):
            return {"ok": False, "code": "step-failed"}
        if lines[0] == "disabled":
            continue
        interp = None
        flag_str = ""
        for line in lines[1:]:
            if line.startswith("interpreter "):
                candidate = line.split(" ", 1)[1].strip()
                if not _is_canonical_abs(candidate):
                    return {"ok": False, "code": "step-failed"}
                interp = candidate
            elif line.startswith("flags:"):
                val = line.split(":", 1)[1].strip()
                if val and not (val.isascii() and val.isalpha()):
                    return {"ok": False, "code": "step-failed"}
                flag_str = val
        if interp is None:
            return {"ok": False, "code": "step-failed"}
        entries.append({"path": path, "interpreter": interp, "fix_binary": "F" in flag_str})
    return {"ok": True, "entries": entries}


def _parse_dbus_unix_path(addr):
    if type(addr) is not str or not addr.startswith("unix:path="):
        return None
    candidate = addr[len("unix:path="):].split(",", 1)[0]
    return candidate if _is_canonical_abs(candidate) else None


def _derive_no_clearenv(args):
    if "--clearenv" not in args:
        return None
    return tuple(item for item in args if item != "--clearenv")


def _derive_shared_net(args):
    has_net = "--unshare-net" in args
    has_all = "--unshare-all" in args
    if not has_net and not has_all:
        return None
    out = tuple(item for item in args if item != "--unshare-net")
    return (*out, "--share-net") if has_all else out


def _map_probe_code(probe):
    if probe["status"] == "timeout":
        return "deadline-exceeded"
    if probe["status"] == "unavailable":
        return "prerequisite-unavailable"
    if probe["code"] == "evidence-invalid":
        return "evidence-invalid"
    return "step-failed"


def _all_absent(stat_map, paths):
    return all(stat_map.get(p) in ABSENT_ERRNOS for p in paths)


def _all_present(stat_map, paths, expected_kinds):
    return all(stat_map.get(p) == expected_kinds[p] for p in paths)


def make_isolation_observer(
    *,
    bwrap_path,
    bwrap_sha256,
    sandbox_args,
    python_path=None,
    python_sha256=None,
    excluded_roots=(),
    allow_self_owned_bwrap=False,
    allow_self_owned_python=False,
    binfmt_paths=_WSLINTEROP_PATHS,
    timeout_s=10.0,
):
    """Build ``observe_isolation(context)`` for ``HOST_ISOLATION_CHECKS``."""
    validated_args = validate_sandbox_args(sandbox_args)

    def _refuse_all(code):
        return {key: {"ok": False, "code": code} for key in HOST_ISOLATION_CHECKS}

    def observe_isolation(context):
        if platform.system() != "Linux":
            return _refuse_all("prerequisite-unavailable")

        no_clearenv_args = _derive_no_clearenv(validated_args)
        shared_net_args = _derive_shared_net(validated_args)
        tmp = None
        tmp_removed = True
        path_listener = None
        abs_listener = None
        try:
            tmp = tempfile.mkdtemp(prefix="skel-iso-", dir="/tmp")
            os.chmod(tmp, 0o700)
            interop_sentinel = os.path.join(tmp, "interop-sentinel")
            mnt_sentinel = os.path.join(tmp, "mnt-sentinel")
            opener_sentinel = os.path.join(tmp, "opener-sentinel")
            for sp in (interop_sentinel, mnt_sentinel, opener_sentinel):
                with open(sp, "wb") as fh:
                    fh.write(b"1")
                os.chmod(sp, 0o600)

            bus_sock = os.path.join(tmp, "bus.sock")
            path_listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            path_listener.bind(bus_sock)
            os.chmod(bus_sock, 0o600)
            path_listener.listen(8)

            abs_addr = f"@skel-iso-{secrets.token_hex(8)}"
            abs_listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            abs_listener.bind("\0" + abs_addr[1:])
            abs_listener.listen(8)

            wsl = _inspect_wslinterop(binfmt_paths)
            uid = os.getuid()
            home = os.environ.get("HOME", "")
            bus_candidates = [f"/run/user/{uid}/bus"]
            dbus_from_env = _parse_dbus_unix_path(os.environ.get("DBUS_SESSION_BUS_ADDRESS", ""))
            if dbus_from_env and dbus_from_env not in bus_candidates:
                bus_candidates.append(dbus_from_env)

            opener_candidates = ["/run/WSL", "/tmp/.X11-unix", "/mnt/wslg", f"/run/user/{uid}"]
            if _is_canonical_abs(home):
                for rel in (".config/google-chrome", ".config/chromium", ".mozilla"):
                    opener_candidates.append(f"{home}/{rel}")

            interop_check_paths = ["/run/WSL", interop_sentinel]
            if wsl["ok"] is True:
                for entry in wsl["entries"]:
                    interop_check_paths.append(entry["path"])
                    # With F (fix-binary), the kernel holds the interpreter open from
                    # registration time, so path absence inside the sandbox proves nothing.
                    if not entry["fix_binary"]:
                        interop_check_paths.append(entry["interpreter"])
            interop_check_paths = list(dict.fromkeys(interop_check_paths))
            mnt_check_paths = ["/mnt", mnt_sentinel]
            bus_check_paths = list(dict.fromkeys(bus_candidates))
            opener_check_paths = list(dict.fromkeys([*opener_candidates, opener_sentinel]))

            all_stat_paths = list(dict.fromkeys([
                *interop_check_paths,
                *mnt_check_paths,
                *bus_check_paths,
                *opener_check_paths,
            ]))

            bind_targets = {}
            stat_errors = set()
            for p in all_stat_paths:
                if p.startswith("/proc/"):
                    continue
                kind, err = _host_stat_kind(p)
                if err is not None:
                    stat_errors.add(p)
                elif kind != "absent":
                    bind_targets[p] = kind

            bind_args = []
            for p in bind_targets:
                bind_args.extend(("--ro-bind", p, p))
            bind_args.extend(("--bind", bus_sock, bus_sock))

            probe_env = {
                "WSL_INTEROP": "/run/WSL/1_interop",
                "WSLENV": "SENTINEL",
                "DBUS_SESSION_BUS_ADDRESS": f"unix:path={bus_sock}",
                "XDG_RUNTIME_DIR": tmp,
                "BROWSER": "/bin/false",
                "DISPLAY": ":99",
                "WAYLAND_DISPLAY": "wayland-99",
            }
            strict_plan = {
                "envKeys": list(_OPENER_ENV),
                "stat": all_stat_paths,
                "connect": [["bus-sock", "path", bus_sock], ["abs-sock", "abstract", abs_addr]],
            }
            strict = run_sandbox_probe(
                context,
                bwrap_path=bwrap_path,
                bwrap_sha256=bwrap_sha256,
                sandbox_args=validated_args,
                worker_code=_ISOLATION_WORKER,
                plan=strict_plan,
                python_path=python_path,
                python_sha256=python_sha256,
                env=probe_env,
                excluded_roots=excluded_roots,
                allow_self_owned_bwrap=allow_self_owned_bwrap,
                allow_self_owned_python=allow_self_owned_python,
                timeout_s=timeout_s,
            )
            if strict["status"] != "ok" or strict["cleanup"] != "stopped":
                return _refuse_all(_map_probe_code(strict))

            if no_clearenv_args is not None:
                ctrl_env = run_sandbox_probe(
                    context,
                    bwrap_path=bwrap_path,
                    bwrap_sha256=bwrap_sha256,
                    sandbox_args=no_clearenv_args,
                    worker_code=_ISOLATION_WORKER,
                    plan={"envKeys": list(_OPENER_ENV), "stat": [], "connect": []},
                    python_path=python_path,
                    python_sha256=python_sha256,
                    env=probe_env,
                    excluded_roots=excluded_roots,
                    allow_self_owned_bwrap=allow_self_owned_bwrap,
                    allow_self_owned_python=allow_self_owned_python,
                    timeout_s=timeout_s,
                )
            else:
                ctrl_env = _probe_result("failed", "step-failed", None, "stopped")

            ctrl_bind = run_sandbox_probe(
                context,
                bwrap_path=bwrap_path,
                bwrap_sha256=bwrap_sha256,
                sandbox_args=validated_args,
                extra_bwrap_args=bind_args,
                worker_code=_ISOLATION_WORKER,
                plan={
                    "envKeys": [],
                    "stat": list(bind_targets),
                    "connect": [["bus-sock", "path", bus_sock]],
                },
                python_path=python_path,
                python_sha256=python_sha256,
                excluded_roots=excluded_roots,
                allow_self_owned_bwrap=allow_self_owned_bwrap,
                allow_self_owned_python=allow_self_owned_python,
                timeout_s=timeout_s,
            )

            if shared_net_args is not None:
                ctrl_net = run_sandbox_probe(
                    context,
                    bwrap_path=bwrap_path,
                    bwrap_sha256=bwrap_sha256,
                    sandbox_args=shared_net_args,
                    worker_code=_ISOLATION_WORKER,
                    plan={"envKeys": [], "stat": [], "connect": [["abs-sock", "abstract", abs_addr]]},
                    python_path=python_path,
                    python_sha256=python_sha256,
                    excluded_roots=excluded_roots,
                    allow_self_owned_bwrap=allow_self_owned_bwrap,
                    allow_self_owned_python=allow_self_owned_python,
                    timeout_s=timeout_s,
                )
            else:
                ctrl_net = _probe_result("failed", "step-failed", None, "stopped")

            sd = strict["data"]
            s_env = set(sd.get("env", ()))
            s_stat = sd.get("stat", {})
            s_conn = sd.get("connect", {})

            env_ok = ctrl_env["status"] == "ok" and ctrl_env["cleanup"] == "stopped"
            ce_keys = set(ctrl_env["data"].get("env", ())) if env_ok else set()
            bind_ok = ctrl_bind["status"] == "ok" and ctrl_bind["cleanup"] == "stopped"
            cb_stat = ctrl_bind["data"].get("stat", {}) if bind_ok else {}
            cb_conn = ctrl_bind["data"].get("connect", {}) if bind_ok else {}
            net_ok = (
                ctrl_net["status"] == "ok"
                and ctrl_net["cleanup"] == "stopped"
                and ctrl_net["data"].get("connect", {}).get("abs-sock") == "connected"
            )

            interop_bind = [p for p in interop_check_paths if p in bind_targets]
            mnt_bind = [p for p in mnt_check_paths if p in bind_targets]
            bus_bind = [p for p in bus_check_paths if p in bind_targets]
            opener_bind = [p for p in opener_check_paths if p in bind_targets]

            checks = {
                "interop": (
                    wsl["ok"] is True
                    and not (stat_errors & set(interop_check_paths))
                    and not (s_env & set(_INTEROP_ENV))
                    and _all_absent(s_stat, interop_check_paths)
                    and env_ok and set(_INTEROP_ENV).issubset(ce_keys)
                    and bind_ok and _all_present(cb_stat, interop_bind, bind_targets)
                ),
                "mnt": (
                    not (stat_errors & set(mnt_check_paths))
                    and _all_absent(s_stat, mnt_check_paths)
                    and bind_ok and _all_present(cb_stat, mnt_bind, bind_targets)
                ),
                "session_bus": (
                    not (stat_errors & set(bus_check_paths))
                    and not (s_env & set(_BUS_ENV))
                    and _all_absent(s_stat, bus_check_paths)
                    and s_conn.get("bus-sock") in ABSENT_ERRNOS
                    and s_conn.get("abs-sock") == _ECONNREFUSED
                    and env_ok and set(_BUS_ENV).issubset(ce_keys)
                    and bind_ok and _all_present(cb_stat, bus_bind, bind_targets)
                    and cb_conn.get("bus-sock") == "connected"
                    and net_ok
                ),
                "browser_opener": (
                    not (stat_errors & set(opener_check_paths))
                    and not (s_env & set(_OPENER_ENV))
                    and _all_absent(s_stat, opener_check_paths)
                    and s_conn.get("abs-sock") == _ECONNREFUSED
                    and env_ok and set(_OPENER_ENV).issubset(ce_keys)
                    and bind_ok and _all_present(cb_stat, opener_bind, bind_targets)
                    and net_ok
                ),
            }
            result = {
                key: {"ok": True} if passed else {"ok": False, "code": "step-failed"}
                for key, passed in checks.items()
            }
        finally:
            if abs_listener is not None:
                abs_listener.close()
            if path_listener is not None:
                path_listener.close()
            if tmp is not None:
                try:
                    shutil.rmtree(tmp)
                except OSError:
                    tmp_removed = False
        if not tmp_removed:
            return _refuse_all("step-failed")
        return result

    return observe_isolation


def _display_obs(
    plat,
    *,
    sandbox_vars=(),
    injected=_DISPLAY_ENV_VARS,
    observed=(),
    checked=_REQUIRED_DISPLAY_PATHS,
    sandbox_errnos=None,
    control_present=False,
    abstract_status="failed",
    sandbox_errno=-1,
    control_result="failed",
    cleanup="stopped",
):
    errnos = sandbox_errnos if sandbox_errnos is not None else {p: -1 for p in checked}
    return {
        "platform": plat,
        "display_vars": {
            "sandbox": list(sandbox_vars),
            "control": {"injected": list(injected), "observed": list(observed)},
        },
        "display_paths": {
            "checked": list(checked),
            "sandbox_errnos": dict(errnos),
            "control_present": control_present,
        },
        "abstract_probe": {
            "status": abstract_status,
            "sandbox_errno": sandbox_errno,
            "control_result": control_result,
        },
        "cleanup": cleanup,
    }


def _validate_extra_display_paths(extra_display_paths):
    if type(extra_display_paths) not in (tuple, list):
        raise ValueError("extra_display_paths must be a tuple or list")
    out = []
    for p in extra_display_paths:
        if not _is_canonical_abs(p) or p.startswith("/proc/"):
            raise ValueError(f"invalid extra_display_paths entry: {p!r}")
        out.append(p)
    return tuple(out)


def make_display_observer(
    *,
    bwrap_path,
    bwrap_sha256,
    sandbox_args,
    python_path=None,
    python_sha256=None,
    excluded_roots=(),
    allow_self_owned_bwrap=False,
    allow_self_owned_python=False,
    extra_display_paths=(),
    timeout_s=10.0,
):
    """Build ``observe_display(context)`` matching ``evaluate_display_preflight``.

    Reuses ``run_sandbox_probe``. Real display paths are checked with ``stat()``
    only (never connecting to live WSLg, X11, Wayland, Pulse, or session-bus
    sockets). Connect probes target only an observer-owned synthetic abstract
    socket. Any failed positive control or temp-dir cleanup error fails closed.
    """
    validated_args = validate_sandbox_args(sandbox_args)
    checked = tuple(dict.fromkeys([*_REQUIRED_DISPLAY_PATHS, *_validate_extra_display_paths(extra_display_paths)]))

    def observe_display(context):
        plat = platform.system()
        if plat != "Linux":
            return _display_obs(plat, checked=checked, abstract_status="unavailable")

        no_clearenv_args = _derive_no_clearenv(validated_args)
        shared_net_args = _derive_shared_net(validated_args)
        tmp = None
        tmp_removed = True
        abs_listener = None
        cleanup = "stopped"
        try:
            tmp = tempfile.mkdtemp(prefix="skel-disp-", dir="/tmp")
            os.chmod(tmp, 0o700)
            sentinel = os.path.join(tmp, "display-sentinel")
            with open(sentinel, "wb") as fh:
                fh.write(b"1")
            os.chmod(sentinel, 0o600)

            abs_addr = f"@skel-disp-{secrets.token_hex(8)}"
            abs_listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            abs_listener.bind("\0" + abs_addr[1:])
            abs_listener.listen(8)

            bind_targets = {}
            stat_error = False
            for p in (*checked, sentinel):
                kind, err = _host_stat_kind(p)
                if err is not None:
                    stat_error = True
                elif kind != "absent":
                    bind_targets[p] = kind

            bind_args = []
            for p in bind_targets:
                bind_args.extend(("--ro-bind", p, p))

            strict = run_sandbox_probe(
                context,
                bwrap_path=bwrap_path,
                bwrap_sha256=bwrap_sha256,
                sandbox_args=validated_args,
                worker_code=_ISOLATION_WORKER,
                plan={
                    "envKeys": list(_DISPLAY_ENV_VARS),
                    "stat": list((*checked, sentinel)),
                    "connect": [["abs-sock", "abstract", abs_addr]],
                },
                python_path=python_path,
                python_sha256=python_sha256,
                env=dict(_DISPLAY_ENV_SENTINELS),
                excluded_roots=excluded_roots,
                allow_self_owned_bwrap=allow_self_owned_bwrap,
                allow_self_owned_python=allow_self_owned_python,
                timeout_s=timeout_s,
            )
            if strict["cleanup"] != "stopped":
                cleanup = "unproven"
            if strict["status"] != "ok" or cleanup != "stopped":
                return _display_obs(plat, checked=checked, abstract_status=strict["status"], cleanup=cleanup)

            if no_clearenv_args is not None:
                ctrl_env = run_sandbox_probe(
                    context,
                    bwrap_path=bwrap_path,
                    bwrap_sha256=bwrap_sha256,
                    sandbox_args=no_clearenv_args,
                    worker_code=_ISOLATION_WORKER,
                    plan={"envKeys": list(_DISPLAY_ENV_VARS), "stat": [], "connect": []},
                    python_path=python_path,
                    python_sha256=python_sha256,
                    env=dict(_DISPLAY_ENV_SENTINELS),
                    excluded_roots=excluded_roots,
                    allow_self_owned_bwrap=allow_self_owned_bwrap,
                    allow_self_owned_python=allow_self_owned_python,
                    timeout_s=timeout_s,
                )
                if ctrl_env["cleanup"] != "stopped":
                    cleanup = "unproven"
            else:
                ctrl_env = _probe_result("failed", "step-failed", None, "stopped")

            ctrl_bind = run_sandbox_probe(
                context,
                bwrap_path=bwrap_path,
                bwrap_sha256=bwrap_sha256,
                sandbox_args=validated_args,
                extra_bwrap_args=bind_args,
                worker_code=_ISOLATION_WORKER,
                plan={"envKeys": [], "stat": list(bind_targets), "connect": []},
                python_path=python_path,
                python_sha256=python_sha256,
                excluded_roots=excluded_roots,
                allow_self_owned_bwrap=allow_self_owned_bwrap,
                allow_self_owned_python=allow_self_owned_python,
                timeout_s=timeout_s,
            )
            if ctrl_bind["cleanup"] != "stopped":
                cleanup = "unproven"

            if shared_net_args is not None:
                ctrl_net = run_sandbox_probe(
                    context,
                    bwrap_path=bwrap_path,
                    bwrap_sha256=bwrap_sha256,
                    sandbox_args=shared_net_args,
                    worker_code=_ISOLATION_WORKER,
                    plan={"envKeys": [], "stat": [], "connect": [["abs-sock", "abstract", abs_addr]]},
                    python_path=python_path,
                    python_sha256=python_sha256,
                    excluded_roots=excluded_roots,
                    allow_self_owned_bwrap=allow_self_owned_bwrap,
                    allow_self_owned_python=allow_self_owned_python,
                    timeout_s=timeout_s,
                )
                if ctrl_net["cleanup"] != "stopped":
                    cleanup = "unproven"
            else:
                ctrl_net = _probe_result("failed", "step-failed", None, "stopped")

            sd = strict["data"]
            s_stat = sd.get("stat", {})
            sandbox_errnos = {
                p: s_stat[p] if type(s_stat.get(p)) is int else -1
                for p in checked
            }
            if s_stat.get(sentinel) not in ABSENT_ERRNOS:
                sandbox_errnos[checked[0]] = -1
            observed_env = (
                ctrl_env["data"].get("env", ())
                if ctrl_env["status"] == "ok" and ctrl_env["cleanup"] == "stopped"
                else ()
            )
            cb_ok = (
                not stat_error
                and ctrl_bind["status"] == "ok"
                and ctrl_bind["cleanup"] == "stopped"
                and _all_present(ctrl_bind["data"].get("stat", {}), bind_targets, bind_targets)
            )
            raw_cn = (
                ctrl_net["data"].get("connect", {}).get("abs-sock")
                if ctrl_net["status"] == "ok" and ctrl_net["cleanup"] == "stopped"
                else None
            )
            cn_result = raw_cn if type(raw_cn) is str else "failed"
            s_errno = sd.get("connect", {}).get("abs-sock")
            if type(s_errno) is not int:
                s_errno = -1
            result = _display_obs(
                plat,
                sandbox_vars=sd.get("env", ()),
                injected=_DISPLAY_ENV_VARS,
                observed=observed_env,
                checked=checked,
                sandbox_errnos=sandbox_errnos,
                control_present=cb_ok,
                abstract_status="ok" if cleanup == "stopped" else "failed",
                sandbox_errno=s_errno,
                control_result=cn_result,
                cleanup=cleanup,
            )
        finally:
            if abs_listener is not None:
                abs_listener.close()
            if tmp is not None:
                try:
                    shutil.rmtree(tmp)
                except OSError:
                    tmp_removed = False
        if not tmp_removed:
            return _display_obs(plat, checked=checked, abstract_status="failed", cleanup="unproven")
        return result

    return observe_display


def _verify_pinned_entrypoint(ep_path, expected_sha256, *, excluded_roots, allow_self_owned):
    """Verify a non-executable or script entrypoint file without executing it."""
    if not _is_canonical_abs(ep_path) or not _is_digest(expected_sha256):
        raise _ReceiptUnavailable("invalid entrypoint path or digest")
    if ep_path == "/mnt" or ep_path.startswith("/mnt/"):
        raise _ReceiptUnavailable("entrypoint under /mnt refused")
    for root in excluded_roots:
        if _overlaps(ep_path, root):
            raise _ReceiptUnavailable("entrypoint overlaps excluded tree")
    allow_self = allow_self_owned is True
    if not _safe_ancestors(os.path.dirname(ep_path), require_root=not allow_self):
        raise _ReceiptUnavailable("unsafe entrypoint ancestor")
    if _writable_parent(ep_path, allow_self):
        raise _ReceiptUnavailable("writable entrypoint parent")
    allowed_uids = (0, os.geteuid()) if allow_self else (0,)
    fd = None
    try:
        fd = os.open(ep_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        before = os.fstat(fd)
        if (
            not stat.S_ISREG(before.st_mode)
            or before.st_uid not in allowed_uids
            or (before.st_mode & 0o022) != 0
            or before.st_size <= 0
            or before.st_size > _MAX_DIGEST_BYTES
        ):
            raise _ReceiptUnavailable("unsafe entrypoint metadata")
        digest = hashlib.sha256()
        while True:
            chunk = os.read(fd, 1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
        if digest.hexdigest() != expected_sha256:
            raise _ReceiptUnavailable("entrypoint digest mismatch")
        after = os.fstat(fd)
        if _stat_tuple(after) != _stat_tuple(before):
            raise _ReceiptUnavailable("entrypoint changed during verification")
    except _ReceiptUnavailable:
        raise
    except OSError as exc:
        raise _ReceiptUnavailable("entrypoint unreadable") from exc
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass


def _read_bounded_ascii(path):
    try:
        with open(path, "rb") as source:
            raw = source.read(MAX_SYSCTL_BYTES + 1)
    except OSError as exc:
        raise _ReceiptUnavailable("prerequisite metadata unavailable") from exc
    if len(raw) > MAX_SYSCTL_BYTES:
        raise _ReceiptUnavailable("metadata exceeds bound")
    try:
        val = raw.decode("ascii").strip()
    except UnicodeError as exc:
        raise _ReceiptUnavailable("prerequisite metadata invalid") from exc
    if not val:
        raise _ReceiptUnavailable("prerequisite metadata empty")
    return val


def _read_clone_policy(path=_CLONE_POLICY_PATH):
    """Absence of this kernel-specific knob is an observation, never a pass."""
    try:
        with open(path, "rb") as source:
            raw = source.read(MAX_SYSCTL_BYTES + 1)
    except FileNotFoundError:
        return "not-exposed"
    except OSError as exc:
        raise _ReceiptUnavailable("clone policy metadata unreadable") from exc
    if len(raw) > MAX_SYSCTL_BYTES:
        raise _ReceiptUnavailable("metadata exceeds bound")
    try:
        val = raw.decode("ascii").strip()
    except UnicodeError as exc:
        raise _ReceiptUnavailable("clone policy metadata invalid") from exc
    if not val:
        raise _ReceiptUnavailable("clone policy metadata empty")
    return val


def _run_owned_capture(context, exe_fd, argv_rest, *, pass_fds=(), env=None, timeout_s=10.0, label="helper"):
    budget = min(timeout_s, context.remaining())
    if not _positive_finite(budget):
        raise TimeoutError("deadline-exceeded")
    stop, exited = _make_group_controls()
    not_acquired = context.NotAcquired

    def start():
        try:
            return _spawn_open_pinned(
                exe_fd,
                argv_rest,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                pass_fds=pass_fds,
                cwd="/",
                start_new_session=True,
                preexec_fn=None,
                cloexec_exe=True,
                env=env,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise not_acquired("spawn-failed") from exc

    try:
        proc = context.own_child(start, stop, exited, lasting=False)
    except not_acquired as exc:
        raise _ReceiptUnavailable(f"{label} failed to start") from exc
    except Exception as exc:
        raise _RuntimeCleanupUnproven(f"{label} ownership unproven") from exc

    try:
        stdout, _stderr = _io_without_reap(proc, b"", max(0.05, min(budget, context.remaining())))
    except subprocess.TimeoutExpired as exc:
        stop(proc)
        if not _prove_stopped(proc, stop, exited):
            raise _RuntimeCleanupUnproven(f"{label} cleanup unproven") from exc
        raise TimeoutError("deadline-exceeded") from exc

    if not _prove_stopped(proc, stop, exited):
        raise _RuntimeCleanupUnproven(f"{label} cleanup unproven")
    if proc.returncode != 0 or not stdout or len(stdout) > MAX_VERSION_BYTES:
        raise _ReceiptUnavailable(f"{label} failed or exceeded bound")
    try:
        text = stdout.decode("utf-8", errors="strict").strip()
    except UnicodeError as exc:
        raise _ReceiptUnavailable(f"{label} produced invalid UTF-8") from exc
    if not text:
        raise _ReceiptUnavailable(f"{label} produced empty output")
    return text


def _run_sandboxed_version(context, pinned_bwrap, target_fd, validated_args, timeout_s):
    """Run ``<target> --version`` inside the Bubblewrap sandbox from an open verified fd."""
    exec_fd = os.dup(target_fd) if target_fd == pinned_bwrap.fd else target_fd
    try:
        argv_rest = (
            *validated_args,
            "--clearenv",
            "--tmpfs",
            "/home",
            "--tmpfs",
            "/tmp",
            "--chdir",
            "/",
            "--",
            f"/proc/self/fd/{exec_fd}",
            "--version",
        )
        return _run_owned_capture(
            context,
            pinned_bwrap.fd,
            argv_rest,
            pass_fds=(exec_fd,),
            env={},
            timeout_s=timeout_s,
            label="sandboxed version",
        )
    finally:
        if exec_fd != target_fd:
            try:
                os.close(exec_fd)
            except OSError:
                pass


def _run_pinned_findmnt(context, pinned_findmnt, store_parent, timeout_s):
    raw = _run_owned_capture(
        context,
        pinned_findmnt.fd,
        ("--json", "--target", store_parent, "--output", "FSTYPE,SOURCE,OPTIONS"),
        env={"LC_ALL": "C"},
        timeout_s=timeout_s,
        label="findmnt",
    )
    mount = json.loads(raw)["filesystems"]
    if type(mount) is not list or len(mount) != 1:
        raise _ReceiptUnavailable("ambiguous filesystem")
    fs = mount[0]
    if (
        type(fs) is not dict
        or any(
            type(fs.get(k)) is not str or not fs[k] or len(fs[k].encode("utf-8")) > 4096
            for k in ("fstype", "source", "options")
        )
    ):
        raise _ReceiptUnavailable("incomplete filesystem metadata")
    return fs


def make_runtime_observer(
    *,
    client_path,
    client_entrypoint=None,
    node_path,
    bwrap_path,
    store_parent,
    sandbox_args,
    client_role="pinned-cli",
    findmnt_path=None,
    findmnt_sha256=None,
    excluded_roots=(),
    allow_self_owned_client=False,
    allow_self_owned_node=False,
    allow_self_owned_bwrap=False,
    allow_self_owned_findmnt=False,
    timeout_s=10.0,
):
    """Build ``observe_runtime(pins, context)`` returning ``strict-runtime-receipt/v1``.

    Verifies all four executable digests match ``pins`` before running any
    ``findmnt`` or ``--version`` command. Executes all ``--version`` commands
    inside the Bubblewrap sandbox from verified open descriptors (empty env,
    no network, fresh ``/home`` and ``/tmp``). Never caches across invocations.
    Returns ``{"kind": "cleanup-unproven"}`` when digest or helper teardown
    cannot be proven; raises ``ReceiptUnavailable`` on pin mismatch or bad
    metadata, and ``TimeoutError`` on deadline expiration.
    """
    validated_args = validate_sandbox_args(sandbox_args)
    if "--clearenv" not in validated_args:
        raise ValueError("sandbox_args must include --clearenv")
    if ("--unshare-net" not in validated_args and "--unshare-all" not in validated_args) or "--share-net" in validated_args:
        raise ValueError("sandbox_args must unshare network without --share-net")
    if "--die-with-parent" not in validated_args:
        raise ValueError("sandbox_args must include --die-with-parent")
    if "--unshare-pid" not in validated_args and "--unshare-all" not in validated_args:
        raise ValueError("sandbox_args must unshare PID namespace")
    if client_role not in ("pinned-cli", "node-channel-control"):
        raise ValueError(f"invalid client_role: {client_role!r}")
    for label, p in (
        ("client_path", client_path),
        ("node_path", node_path),
        ("bwrap_path", bwrap_path),
        ("store_parent", store_parent),
    ):
        if not _is_canonical_abs(p):
            raise ValueError(f"{label} must be a canonical absolute path")
    if client_entrypoint is not None and not _is_canonical_abs(client_entrypoint):
        raise ValueError("client_entrypoint must be a canonical absolute path")
    if findmnt_path is not None and not _is_canonical_abs(findmnt_path):
        raise ValueError("findmnt_path must be a canonical absolute path")
    if findmnt_sha256 is not None and not _is_digest(findmnt_sha256):
        raise ValueError("findmnt_sha256 must be a 64-hex digest")
    if type(excluded_roots) not in (tuple, list) or any(not _is_canonical_abs(r) for r in excluded_roots):
        raise ValueError("excluded_roots must be canonical absolute paths")
    for flag in (allow_self_owned_client, allow_self_owned_node, allow_self_owned_bwrap, allow_self_owned_findmnt):
        if type(flag) is not bool:
            raise ValueError("allow_self_owned flags must be bool")
    if not _positive_finite(timeout_s):
        raise ValueError("timeout_s must be positive and finite")

    def observe_runtime(pins, context):
        if platform.system() != "Linux":
            raise _ReceiptUnavailable("Linux required")
        if type(pins) is not dict or set(pins) != set(_PIN_FIELDS) or not all(_is_digest(v) for v in pins.values()):
            raise _ReceiptUnavailable("invalid selected executable pins")
        if not callable(getattr(context, "remaining", None)):
            raise _ReceiptUnavailable("invalid context")
        not_acquired = getattr(context, "NotAcquired", None)
        if (
            not callable(getattr(context, "own_child", None))
            or not isinstance(not_acquired, type)
            or not issubclass(not_acquired, Exception)
        ):
            raise _ReceiptUnavailable("invalid context")
        if not _positive_finite(context.remaining()):
            raise TimeoutError("deadline-exceeded")

        ep_path = client_path if client_entrypoint is None else client_entrypoint
        fm_path = os.path.realpath("/usr/bin/findmnt") if findmnt_path is None else findmnt_path

        try:
            # 1a. Complete all four digest checks before running any command.
            try:
                raw_digests = _runtime_digests((client_path, ep_path, node_path, bwrap_path))
            except _DigestCleanupFailed:
                return dict(_RUNTIME_CLEANUP_UNPROVEN)
            except _DigestUnavailable as exc:
                raise _ReceiptUnavailable("runtime digest unavailable") from exc
            hashes = dict(zip(_PIN_FIELDS, raw_digests, strict=True))
            if hashes != pins:
                raise _ReceiptUnavailable("selected executable pin mismatch")

            # 1b. Open and verify pinned descriptors (no TOCTOU between digest and exec).
            with ExitStack() as stack:
                pinned_bwrap, err = _verify_pinned(
                    bwrap_path, pins["bwrap_sha256"],
                    excluded_roots=excluded_roots, allow_self_owned=allow_self_owned_bwrap,
                )
                if err is not None:
                    raise _ReceiptUnavailable("bwrap verification failed")
                stack.callback(pinned_bwrap.close)

                pinned_client, err = _verify_pinned(
                    client_path, pins["client_sha256"],
                    excluded_roots=excluded_roots, allow_self_owned=allow_self_owned_client,
                )
                if err is not None:
                    raise _ReceiptUnavailable("client verification failed")
                stack.callback(pinned_client.close)

                pinned_node, err = _verify_pinned(
                    node_path, pins["node_sha256"],
                    excluded_roots=excluded_roots, allow_self_owned=allow_self_owned_node,
                )
                if err is not None:
                    raise _ReceiptUnavailable("node verification failed")
                stack.callback(pinned_node.close)

                if ep_path == client_path:
                    if pins["client_entrypoint_sha256"] != pins["client_sha256"]:
                        raise _ReceiptUnavailable("client entrypoint pin mismatch")
                else:
                    _verify_pinned_entrypoint(
                        ep_path, pins["client_entrypoint_sha256"],
                        excluded_roots=excluded_roots, allow_self_owned=allow_self_owned_client,
                    )

                if not os.path.isdir(store_parent):
                    raise _ReceiptUnavailable("store_parent unavailable")

                fm_sha = (
                    findmnt_sha256
                    if findmnt_sha256 is not None
                    else (_digest_now(fm_path) if _is_canonical_abs(fm_path) else "")
                )
                pinned_findmnt, err = _verify_pinned(
                    fm_path, fm_sha,
                    excluded_roots=excluded_roots, allow_self_owned=allow_self_owned_findmnt,
                )
                if err is not None:
                    raise _ReceiptUnavailable("findmnt verification failed")
                stack.callback(pinned_findmnt.close)

                # 2. Collect mount metadata and sandboxed --version outputs fresh on every call.
                fs = _run_pinned_findmnt(context, pinned_findmnt, store_parent, timeout_s)
                client_version = _run_sandboxed_version(context, pinned_bwrap, pinned_client.fd, validated_args, timeout_s)
                node_version = _run_sandboxed_version(context, pinned_bwrap, pinned_node.fd, validated_args, timeout_s)
                bwrap_version = _run_sandboxed_version(context, pinned_bwrap, pinned_bwrap.fd, validated_args, timeout_s)

            # 3. Collect namespace and userns sysctl observations.
            namespaces = ",".join(sorted(p.name for p in Path("/proc/self/ns").iterdir()))
            userns_max = _read_bounded_ascii(_USERNS_MAX_PATH)
            clone_policy = _read_clone_policy()

            # 4. Build canonical strict-runtime-receipt/v1.
            return _receipt_from_observations({
                "platform": "Linux",
                "kernel_release": platform.release(),
                "machine": platform.machine(),
                "uid": str(os.getuid()),
                "gid": str(os.getgid()),
                "client_role": client_role,
                "client_entrypoint_sha256": hashes["client_entrypoint_sha256"],
                "client_sha256": hashes["client_sha256"],
                "client_version": client_version,
                "node_sha256": hashes["node_sha256"],
                "node_version": node_version,
                "bwrap_sha256": hashes["bwrap_sha256"],
                "bwrap_version": bwrap_version,
                "filesystem_type": fs["fstype"],
                "filesystem_source_sha256": hashlib.sha256(fs["source"].encode("utf-8")).hexdigest(),
                "mount_options_sha256": hashlib.sha256(fs["options"].encode("utf-8")).hexdigest(),
                "namespace_types": namespaces,
                "userns_max": userns_max,
                "unprivileged_userns_clone": clone_policy,
            })
        except _RuntimeCleanupUnproven:
            return dict(_RUNTIME_CLEANUP_UNPROVEN)
        except (TimeoutError, _ReceiptUnavailable):
            raise
        except (OSError, ValueError, KeyError, TypeError) as exc:
            raise _ReceiptUnavailable("runtime metadata unavailable") from exc

    return observe_runtime
