# #75: the record the real preflight adapter publishes, from stand-in observers. A test
# that reads this phase's record takes it from here, so the record and its readers
# can't drift apart. No namespace, process or socket. Strict stays unverified.
import os, runpy

_PREFLIGHT = runpy.run_path("lib/strict-launcher-preflight.py")
_SECCOMP = runpy.run_path("lib/strict-desktop-seccomp.py")
_RUNTIME = runpy.run_path("lib/strict-runtime-policy.py")


def _receipt(node):
    return _RUNTIME["receipt_from_observations"]({
        "platform": "Linux", "kernel_release": "6.6.0-test", "machine": "x86_64",
        "uid": str(os.geteuid()), "gid": str(os.getegid()), "client_role": "pinned-cli",
        "client_entrypoint_sha256": "1" * 64, "client_sha256": "2" * 64, "client_version": "1.0.0",
        "node_sha256": node["sha256"], "node_version": node["version"],
        "bwrap_sha256": "3" * 64, "bwrap_version": "0.9.0", "filesystem_type": "ext4",
        "filesystem_source_sha256": "4" * 64, "mount_options_sha256": "5" * 64,
        "namespace_types": "user,mnt,pid,net,ipc,uts", "userns_max": "1000", "unprivileged_userns_clone": "1",
    })


def _seccomp(context):
    return {"platform": "Linux", "arch": "x86_64", "filter_bytes": _SECCOMP["seccomp_program"](),
            "seccomp_supported": True,
            "probe": {"status": "ok", "seccomp_mode": 2, "parent_filters": 0, "probe_filters": 1,
                      "vsock_errno": _SECCOMP["EAFNOSUPPORT"], "io_uring_errno": _SECCOMP["ENOSYS"],
                      "cleanup": "stopped"}}


def _isolation(context):
    return {name: {"ok": True} for name in _PREFLIGHT["HOST_ISOLATION_CHECKS"]}


def _display(context):
    return {"platform": "Linux",
            "display_vars": {"sandbox": [], "control": {"injected": ["DISPLAY", "WAYLAND_DISPLAY"],
                                                        "observed": ["DISPLAY", "WAYLAND_DISPLAY"]}},
            "display_paths": {"checked": ["/tmp/.X11-unix", "/mnt/wslg"],
                              "sandbox_errnos": {"/tmp/.X11-unix": 2, "/mnt/wslg": 2}, "control_present": True},
            "abstract_probe": {"status": "ok", "sandbox_errno": 111, "control_result": "connected"},
            "cleanup": "stopped"}


class _Context:
    phase = "preflight"

    def __init__(self):
        self.records = []

    def remaining(self):
        return 30.0

    def publish(self, value):
        self.records.append(value)


def published(node):
    """node: {"path", "sha256", "version"} of a self-owned Node copy. Its file is also the
    browser, as any ELF file will do."""
    receipt = _receipt(node)
    adapter = _PREFLIGHT["make_preflight"](
        expected_receipt=receipt, observe_runtime=lambda pins, context: _receipt(node),
        observe_seccomp=_seccomp, observe_isolation=_isolation, observe_display=_display,
        node_path=node["path"], allow_self_owned_node=True,
        browser_path=node["path"], allow_self_owned_browser=True)
    context = _Context()
    result = adapter(context)
    assert result == {"phase": "preflight", "ok": True}, result
    assert len(context.records) == 1
    return context.records[0]


def approval_published(node, **options):
    """The record the real approval preflight publishes for this Node copy, also its browser."""
    adapter = runpy.run_path("lib/strict-launcher-approval-preflight.py")["make_approval_preflight"](
        node_path=node["path"], node_sha256=node["sha256"], browser_path=node["path"],
        allow_self_owned_node=True, allow_self_owned_browser=True, **options)
    context = _Context()
    result = adapter(context)
    assert result == {"phase": "preflight", "ok": True}, result
    assert len(context.records) == 1
    return context.records[0]
