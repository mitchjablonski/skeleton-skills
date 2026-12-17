"""Single-source-of-truth re-export of lib/strict-desktop-seccomp.py."""

from pathlib import Path
import runpy

_MOD = runpy.run_path(str(Path(__file__).resolve().parents[2] / "lib" / "strict-desktop-seccomp.py"))

AF_VSOCK = _MOD["AF_VSOCK"]
NR_SOCKET = _MOD["NR_SOCKET"]
NR_IO_URING_SETUP = _MOD["NR_IO_URING_SETUP"]
EAFNOSUPPORT = _MOD["EAFNOSUPPORT"]
ENOSYS = _MOD["ENOSYS"]
SUPPORTED_ARCHES = _MOD["SUPPORTED_ARCHES"]
SECCOMP_MODE_FILTER = _MOD["SECCOMP_MODE_FILTER"]
EXPECTED_PROGRAM_SHA256 = _MOD["EXPECTED_PROGRAM_SHA256"]
seccomp_program = _MOD["seccomp_program"]
seccomp_program_for_arch = _MOD["seccomp_program_for_arch"]
evaluate_x13_preflight = _MOD["evaluate_x13_preflight"]
