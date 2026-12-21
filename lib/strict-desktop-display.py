"""Display-isolation preflight evaluator and read-only agent sandbox verifier (#231 slice 4).

Stdlib-only module designed to run under ``/usr/bin/python3 -I -S``.

SAFETY: never connects to any live WSLg, X11, Wayland, Pulse, or session-bus
socket. Connecting and closing live WSLg sockets crashed weston with SIGPIPE on
the measured host (docs/strict-display-interop.md). Real desktop paths are
checked strictly with ``lstat`` / ``readlink`` / ``/proc`` reads only.

Strict status remains ``unverified``: passing these checks confirms only the
observed host preflight report or /proc snapshot at check time. It does not
prove the absence of Windows-side capture/input tools or other unsandboxed X11
clients of the same user.
"""

import errno
import os
import stat

CHECK_NAME = "n4-display"
SANDBOX_CHECK_NAME = "n4-display-sandbox"

ECONNREFUSED = errno.ECONNREFUSED  # 111 on Linux
ENOENT = errno.ENOENT              # 2 on Linux
ENOTDIR = errno.ENOTDIR            # 20 on Linux
ALLOWED_ABSENT_ERRNOS = (ENOENT, ENOTDIR)

MAX_ENVIRON_BYTES = 1024 * 1024

DISPLAY_ENV_VARS = frozenset((
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "PULSE_SERVER",
    "WSL_INTEROP",
    "WSLENV",
))
DISPLAY_ENV_VARS_BYTES = frozenset(name.encode("ascii") for name in DISPLAY_ENV_VARS)

REQUIRED_DISPLAY_PATHS = ("/tmp/.X11-unix", "/mnt/wslg")
SANDBOX_DESKTOP_PATHS = (
    "/tmp/.X11-unix",
    "/mnt/wslg",
    "/run/WSL",
    "/proc/sys/fs/binfmt_misc/WSLInterop",
)
FORBIDDEN_FD_PREFIXES = ("/tmp/.X11-unix", "/mnt/wslg", "/run/WSL")

OBSERVATION_KEYS = frozenset(("platform", "display_vars", "display_paths", "abstract_probe", "cleanup"))
DISPLAY_VARS_KEYS = frozenset(("sandbox", "control"))
CONTROL_VARS_KEYS = frozenset(("injected", "observed"))
DISPLAY_PATHS_KEYS = frozenset(("checked", "sandbox_errnos", "control_present"))
ABSTRACT_PROBE_KEYS = frozenset(("status", "sandbox_errno", "control_result"))


def _refuse(check, code, reason=None):
    out = {"check": check, "ok": False, "code": code}
    if reason is not None:
        out["reason"] = reason
    return out


def _is_str_seq(value):
    return type(value) in (list, tuple) and all(type(item) is str for item in value)


def _is_canonical_abs_path(value):
    if type(value) is not str or not value.startswith("/") or "\x00" in value:
        return False
    if value == "/":
        return False
    if value.endswith("/") or "//" in value:
        return False
    parts = value.split("/")[1:]
    return all(part not in ("", ".", "..") for part in parts)


def _exact_dict(value, expected_keys):
    return (
        type(value) is dict
        and all(type(key) is str for key in value)
        and set(value) == expected_keys
    )


def evaluate_display_preflight(observation):
    """Validate a trusted host-supervisor display-isolation preflight report.

    ``observation`` contains only metadata collected from a disposable
    preflight sandbox and its positive controls (never from connecting to a live
    WSLg, X11, Wayland, Pulse, or session-bus socket).
    """
    if not _exact_dict(observation, OBSERVATION_KEYS):
        return _refuse(CHECK_NAME, "evidence-invalid")

    platform = observation["platform"]
    if type(platform) is not str or not platform:
        return _refuse(CHECK_NAME, "evidence-invalid")
    if platform != "Linux":
        return _refuse(CHECK_NAME, "prerequisite-unavailable")

    cleanup = observation["cleanup"]
    if type(cleanup) is not str:
        return _refuse(CHECK_NAME, "evidence-invalid")
    if cleanup == "unproven":
        return _refuse(CHECK_NAME, "step-failed")
    if cleanup != "stopped":
        return _refuse(CHECK_NAME, "evidence-invalid")

    display_vars = observation["display_vars"]
    if not _exact_dict(display_vars, DISPLAY_VARS_KEYS):
        return _refuse(CHECK_NAME, "evidence-invalid")
    sandbox_vars = display_vars["sandbox"]
    if not _is_str_seq(sandbox_vars):
        return _refuse(CHECK_NAME, "evidence-invalid")
    if len(sandbox_vars) != 0:
        return _refuse(CHECK_NAME, "step-failed")

    control_vars = display_vars["control"]
    if not _exact_dict(control_vars, CONTROL_VARS_KEYS):
        return _refuse(CHECK_NAME, "evidence-invalid")
    injected = control_vars["injected"]
    observed = control_vars["observed"]
    if not _is_str_seq(injected) or not _is_str_seq(observed) or len(injected) == 0:
        return _refuse(CHECK_NAME, "evidence-invalid")
    if any(name not in DISPLAY_ENV_VARS for name in injected):
        return _refuse(CHECK_NAME, "evidence-invalid")
    if not set(injected).issubset(set(observed)):
        return _refuse(CHECK_NAME, "step-failed")

    display_paths = observation["display_paths"]
    if not _exact_dict(display_paths, DISPLAY_PATHS_KEYS):
        return _refuse(CHECK_NAME, "evidence-invalid")
    checked = display_paths["checked"]
    if (
        not _is_str_seq(checked)
        or len(checked) == 0
        or len(set(checked)) != len(checked)
        or any(not _is_canonical_abs_path(p) for p in checked)
    ):
        return _refuse(CHECK_NAME, "evidence-invalid")
    if not set(REQUIRED_DISPLAY_PATHS).issubset(set(checked)):
        return _refuse(CHECK_NAME, "evidence-invalid")

    sandbox_errnos = display_paths["sandbox_errnos"]
    if not _exact_dict(sandbox_errnos, set(checked)):
        return _refuse(CHECK_NAME, "evidence-invalid")
    for path in checked:
        err = sandbox_errnos[path]
        if type(err) is not int:
            return _refuse(CHECK_NAME, "evidence-invalid")
        if err not in ALLOWED_ABSENT_ERRNOS:
            return _refuse(CHECK_NAME, "step-failed")

    control_present = display_paths["control_present"]
    if type(control_present) is not bool:
        return _refuse(CHECK_NAME, "evidence-invalid")
    if not control_present:
        return _refuse(CHECK_NAME, "step-failed")

    abstract_probe = observation["abstract_probe"]
    if not _exact_dict(abstract_probe, ABSTRACT_PROBE_KEYS):
        return _refuse(CHECK_NAME, "evidence-invalid")
    status = abstract_probe["status"]
    if type(status) is not str:
        return _refuse(CHECK_NAME, "evidence-invalid")
    if status == "timeout":
        return _refuse(CHECK_NAME, "deadline-exceeded")
    if status == "unavailable":
        return _refuse(CHECK_NAME, "prerequisite-unavailable")
    if status == "failed":
        return _refuse(CHECK_NAME, "step-failed")
    if status != "ok":
        return _refuse(CHECK_NAME, "evidence-invalid")

    sandbox_errno = abstract_probe["sandbox_errno"]
    if type(sandbox_errno) is not int:
        return _refuse(CHECK_NAME, "evidence-invalid")
    if sandbox_errno != ECONNREFUSED:
        return _refuse(CHECK_NAME, "step-failed")

    control_result = abstract_probe["control_result"]
    if type(control_result) is not str:
        return _refuse(CHECK_NAME, "evidence-invalid")
    if control_result != "connected":
        return _refuse(CHECK_NAME, "step-failed")

    return {"check": CHECK_NAME, "ok": True}


def _target_matches_forbidden_prefix(target):
    if type(target) is not str:
        return False
    for prefix in FORBIDDEN_FD_PREFIXES:
        if target == prefix or target.startswith(prefix + "/"):
            return True
    return False


def check_agent_display_isolation(pid, *, proc_root="/proc", host_net_ns=None, host_mnt_ns=None):
    """Verify one agent sandbox PID cannot see host display resources via ``proc_root``.

    Reads only ``readlink``, ``lstat``, and ``environ``. Never opens or connects
    to any desktop socket.
    """
    if type(pid) is not int or pid <= 0:
        return _refuse(SANDBOX_CHECK_NAME, "evidence-invalid", "invalid-pid")
    if type(proc_root) is not str or not proc_root:
        return _refuse(SANDBOX_CHECK_NAME, "evidence-invalid", "invalid-proc-root")

    if host_net_ns is None:
        try:
            host_net_ns = os.readlink(f"{proc_root}/self/ns/net")
        except OSError:
            return _refuse(SANDBOX_CHECK_NAME, "step-failed", "ns-unreadable")
    if host_mnt_ns is None:
        try:
            host_mnt_ns = os.readlink(f"{proc_root}/self/ns/mnt")
        except OSError:
            return _refuse(SANDBOX_CHECK_NAME, "step-failed", "ns-unreadable")

    try:
        pid_net_ns = os.readlink(f"{proc_root}/{pid}/ns/net")
        pid_mnt_ns = os.readlink(f"{proc_root}/{pid}/ns/mnt")
    except OSError:
        return _refuse(SANDBOX_CHECK_NAME, "step-failed", "ns-unreadable")

    if pid_net_ns == host_net_ns:
        return _refuse(SANDBOX_CHECK_NAME, "step-failed", "shared-net-ns")
    if pid_mnt_ns == host_mnt_ns:
        return _refuse(SANDBOX_CHECK_NAME, "step-failed", "shared-mnt-ns")

    try:
        with open(f"{proc_root}/{pid}/environ", "rb") as env_file:
            raw_env = env_file.read(MAX_ENVIRON_BYTES + 1)
    except OSError:
        return _refuse(SANDBOX_CHECK_NAME, "step-failed", "environ-unreadable")
    if len(raw_env) > MAX_ENVIRON_BYTES:
        return _refuse(SANDBOX_CHECK_NAME, "step-failed", "environ-unreadable")
    names = {entry.split(b"=", 1)[0] for entry in raw_env.split(b"\0") if entry}
    if DISPLAY_ENV_VARS_BYTES & names:
        return _refuse(SANDBOX_CHECK_NAME, "step-failed", "display-env-present")

    for desktop_path in SANDBOX_DESKTOP_PATHS:
        target = f"{proc_root}/{pid}/root{desktop_path}"
        try:
            info = os.lstat(target)
        except (FileNotFoundError, NotADirectoryError):
            continue
        except OSError:
            return _refuse(SANDBOX_CHECK_NAME, "step-failed", "display-path-unreadable")
        # Presence of any entry (dir, socket, symlink, file) refuses fail-closed.
        if stat.S_IFMT(info.st_mode) >= 0:
            return _refuse(SANDBOX_CHECK_NAME, "step-failed", "display-path-present")

    fd_dir = f"{proc_root}/{pid}/fd"
    try:
        entries = os.listdir(fd_dir)
    except OSError:
        return _refuse(SANDBOX_CHECK_NAME, "step-failed", "fd-unreadable")
    for name in entries:
        try:
            link_target = os.readlink(f"{fd_dir}/{name}")
        except FileNotFoundError:
            continue  # transiently closed descriptor
        except OSError:
            return _refuse(SANDBOX_CHECK_NAME, "step-failed", "fd-unreadable")
        if _target_matches_forbidden_prefix(link_target):
            return _refuse(SANDBOX_CHECK_NAME, "step-failed", "display-fd-present")

    return {"check": SANDBOX_CHECK_NAME, "ok": True}


def check_agent_sandbox_display(pids, *, proc_root="/proc", host_net_ns=None, host_mnt_ns=None):
    """Verify every PID in an agent sandbox passes ``check_agent_display_isolation``."""
    if type(pids) not in (list, tuple, set, frozenset):
        return _refuse(SANDBOX_CHECK_NAME, "evidence-invalid", "invalid-pids")
    pid_list = list(pids)
    if (
        len(pid_list) == 0
        or any(type(p) is not int or p <= 0 for p in pid_list)
        or len(set(pid_list)) != len(pid_list)
    ):
        return _refuse(SANDBOX_CHECK_NAME, "evidence-invalid", "invalid-pids")

    for pid in pid_list:
        res = check_agent_display_isolation(
            pid,
            proc_root=proc_root,
            host_net_ns=host_net_ns,
            host_mnt_ns=host_mnt_ns,
        )
        if res.get("ok") is not True:
            return res

    return {"check": SANDBOX_CHECK_NAME, "ok": True, "checked": len(pid_list)}
