"""Fixed x86_64 seccomp BPF policy and pure #75/X13 preflight decision."""

import hashlib
import struct

AF_VSOCK = 40
NR_SOCKET, NR_IO_URING_SETUP = 41, 425
EAFNOSUPPORT, ENOSYS = 97, 38
SUPPORTED_ARCHES = ("x86_64",)
SECCOMP_MODE_FILTER = 2
OBSERVATION_KEYS = frozenset(("platform", "arch", "filter_bytes", "seccomp_supported", "probe"))
PROBE_KEYS = frozenset(("status", "seccomp_mode", "vsock_errno", "io_uring_errno", "cleanup"))


def seccomp_program():
    """x86_64 BPF: refuse socket(AF_VSOCK) and io_uring_setup; kill other ABIs."""
    def ins(code, jt, jf, k):
        return struct.pack("HBBI", code, jt, jf, k)
    LD_ABS, JEQ, JGE, RET = 0x20, 0x15, 0x35, 0x06
    KILL, ALLOW, ERRNO = 0x80000000, 0x7FFF0000, 0x00050000
    prog = [
        ins(LD_ABS, 0, 0, 4),                 # 0 arch
        ins(JEQ, 1, 0, 0xC000003E),           # 1 x86_64 -> 3
        ins(RET, 0, 0, KILL),                 # 2
        ins(LD_ABS, 0, 0, 0),                 # 3 nr
        ins(JGE, 0, 1, 0x40000000),           # 4 x32 ABI -> kill
        ins(RET, 0, 0, KILL),                 # 5
        ins(JEQ, 0, 1, NR_IO_URING_SETUP),    # 6
        ins(RET, 0, 0, ERRNO | ENOSYS),       # 7
        ins(JEQ, 0, 3, NR_SOCKET),            # 8 not socket -> 12
        ins(LD_ABS, 0, 0, 16),                # 9 args[0] low word (domain is an int)
        ins(JEQ, 0, 1, AF_VSOCK),             # 10
        ins(RET, 0, 0, ERRNO | EAFNOSUPPORT), # 11
        ins(RET, 0, 0, ALLOW),                # 12
    ]
    return b"".join(prog)


EXPECTED_PROGRAM_SHA256 = hashlib.sha256(seccomp_program()).hexdigest()


def seccomp_program_for_arch(arch):
    """Return canonical X13 BPF bytes for supported architectures only."""
    if type(arch) is str and arch in SUPPORTED_ARCHES:
        return seccomp_program()
    return None


def _refuse(code):
    return {"phase": "preflight", "ok": False, "code": code}


def evaluate_x13_preflight(observation, *, expected_program=None):
    """Fail-closed #75 preflight gate for X13 vsock/io_uring seccomp containment."""
    if (type(observation) is not dict or any(type(k) is not str for k in observation)
            or set(observation) != OBSERVATION_KEYS):
        return _refuse("evidence-invalid")

    platform = observation["platform"]
    if type(platform) is not str or not platform:
        return _refuse("evidence-invalid")
    if platform != "Linux":
        return _refuse("prerequisite-unavailable")

    arch = observation["arch"]
    if type(arch) is not str or not arch:
        return _refuse("evidence-invalid")
    if arch not in SUPPORTED_ARCHES:
        return _refuse("prerequisite-unavailable")

    expected = seccomp_program_for_arch(arch) if expected_program is None else expected_program
    if type(expected) is not bytes or not expected:
        return _refuse("prerequisite-unavailable")

    filter_bytes = observation["filter_bytes"]
    if filter_bytes is None or filter_bytes == b"":
        return _refuse("prerequisite-unavailable")
    if type(filter_bytes) is not bytes or filter_bytes != expected:
        return _refuse("evidence-invalid")

    seccomp_supported = observation["seccomp_supported"]
    if type(seccomp_supported) is not bool:
        return _refuse("evidence-invalid")
    if not seccomp_supported:
        return _refuse("prerequisite-unavailable")

    probe = observation["probe"]
    if type(probe) is not dict or any(type(k) is not str for k in probe) or set(probe) != PROBE_KEYS:
        return _refuse("evidence-invalid")

    status = probe["status"]
    if status == "timeout":
        return _refuse("deadline-exceeded")
    if status == "unavailable":
        return _refuse("prerequisite-unavailable")
    if status == "failed":
        return _refuse("step-failed")
    if status != "ok":
        return _refuse("evidence-invalid")

    cleanup = probe["cleanup"]
    if cleanup == "unproven":
        return _refuse("step-failed")
    if cleanup != "stopped":
        return _refuse("evidence-invalid")

    mode = probe["seccomp_mode"]
    vsock_errno = probe["vsock_errno"]
    io_uring_errno = probe["io_uring_errno"]
    if type(mode) is not int or type(vsock_errno) is not int or type(io_uring_errno) is not int:
        return _refuse("evidence-invalid")
    if mode != SECCOMP_MODE_FILTER or vsock_errno != EAFNOSUPPORT or io_uring_errno != ENOSYS:
        return _refuse("step-failed")

    return {"phase": "preflight", "ok": True}
