// #75/X13: offline tests for canonical seccomp BPF export and fail-closed
// preflight evaluation integrated with #517 bootstrap status. Runs offline
// only; strict remains unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { parseBootstrapRefusal, renderBootstrapRefusal } from "../lib/strict-bootstrap-status.mjs";

function pyJson(script) {
  const out = execFileSync("python3", ["-c", script], {
    cwd: new URL("..", import.meta.url),
    encoding: "utf8",
  });
  return JSON.parse(out);
}

test("#75/X13: fixture shim re-exports the exact canonical BPF bytes and arch gate from lib", () => {
  const got = pyJson(`
import hashlib, json, runpy
lib = runpy.run_path("lib/strict-desktop-seccomp.py")
shim = runpy.run_path("test/live/strict-desktop-seccomp.py")
p_lib = lib["seccomp_program"]()
p_shim = shim["seccomp_program"]()
assert p_lib == p_shim
assert lib["seccomp_program_for_arch"]("x86_64") == p_lib
for arch in ("aarch64", "i686", "riscv64", "", None, 123):
    assert lib["seccomp_program_for_arch"](arch) is None
for k in ("AF_VSOCK", "NR_SOCKET", "NR_IO_URING_SETUP", "EAFNOSUPPORT", "ENOSYS", "SUPPORTED_ARCHES", "EXPECTED_PROGRAM_SHA256"):
    assert lib[k] == shim[k]
print(json.dumps({
    "len": len(p_lib),
    "sha256": hashlib.sha256(p_lib).hexdigest(),
    "expected": lib["EXPECTED_PROGRAM_SHA256"],
    "arches": list(lib["SUPPORTED_ARCHES"]),
}))
`);
  assert.equal(got.len, 104);
  assert.equal(got.sha256, got.expected);
  assert.deepEqual(got.arches, ["x86_64"]);
});

test("#75/X13: evaluate_x13_preflight accepts valid x86_64 containment and fails closed across missing, unsupported, failed, timed-out, and malformed inputs", () => {
  const got = pyJson(`
import copy, json, runpy
lib = runpy.run_path("lib/strict-desktop-seccomp.py")
ev = lib["evaluate_x13_preflight"]
prog = lib["seccomp_program"]()

def good():
    return {
        "platform": "Linux",
        "arch": "x86_64",
        "filter_bytes": prog,
        "seccomp_supported": True,
        "probe": {
            "status": "ok",
            "seccomp_mode": 2,
            "vsock_errno": lib["EAFNOSUPPORT"],
            "io_uring_errno": lib["ENOSYS"],
            "cleanup": "stopped",
        },
    }

def obs_with(**kw):
    d = good()
    d.update(kw)
    return d

def probe_with(**kw):
    d = good()
    d["probe"] = dict(d["probe"], **kw)
    return d

class DictSub(dict):
    pass

bad_tampered = bytearray(prog)
bad_tampered[0] ^= 0xff

extra_key = good(); extra_key["extra"] = 1
missing_key = good(); del missing_key["probe"]
non_str_key = good(); non_str_key[1] = "x"
probe_extra = good(); probe_extra["probe"]["extra"] = 1
probe_missing = good(); del probe_missing["probe"]["cleanup"]
probe_non_str = good(); probe_non_str["probe"][1] = 2

cases = [
    ("valid", good()),
    ("missing-none", obs_with(filter_bytes=None)),
    ("missing-empty", obs_with(filter_bytes=b"")),
    ("arch-aarch64", obs_with(arch="aarch64")),
    ("arch-i686", obs_with(arch="i686")),
    ("platform-darwin", obs_with(platform="Darwin")),
    ("seccomp-unsupported", obs_with(seccomp_supported=False)),
    ("probe-unavailable", probe_with(status="unavailable")),
    ("probe-timeout", probe_with(status="timeout")),
    ("probe-failed", probe_with(status="failed")),
    ("cleanup-unproven", probe_with(cleanup="unproven")),
    ("mode-0", probe_with(seccomp_mode=0)),
    ("mode-strict-1", probe_with(seccomp_mode=1)),
    ("vsock-0", probe_with(vsock_errno=0)),
    ("vsock-eperm", probe_with(vsock_errno=1)),
    ("iouring-0", probe_with(io_uring_errno=0)),
    ("iouring-eperm", probe_with(io_uring_errno=1)),
    ("tampered-filter", obs_with(filter_bytes=bytes(bad_tampered))),
    ("filter-str", obs_with(filter_bytes="bad")),
    ("obs-none", None),
    ("obs-subclass", DictSub(good())),
    ("obs-extra", extra_key),
    ("obs-missing", missing_key),
    ("obs-non-str-key", non_str_key),
    ("platform-empty", obs_with(platform="")),
    ("platform-int", obs_with(platform=1)),
    ("arch-empty", obs_with(arch="")),
    ("seccomp-supported-int", obs_with(seccomp_supported=1)),
    ("probe-none", obs_with(probe=None)),
    ("probe-subclass", obs_with(probe=DictSub(good()["probe"]))),
    ("probe-extra", probe_extra),
    ("probe-missing", probe_missing),
    ("probe-non-str", probe_non_str),
    ("status-bogus", probe_with(status="bogus")),
    ("cleanup-retained", probe_with(cleanup="retained")),
    ("cleanup-bogus", probe_with(cleanup="bogus")),
    ("mode-bool", probe_with(seccomp_mode=True)),
    ("vsock-bool", probe_with(vsock_errno=True)),
    ("iouring-bool", probe_with(io_uring_errno=True)),
]

print(json.dumps({label: ev(val) for label, val in cases}))
`);
  assert.deepEqual(got.valid, { phase: "preflight", ok: true });
  for (const k of ["missing-none", "missing-empty", "arch-aarch64", "arch-i686", "platform-darwin", "seccomp-unsupported", "probe-unavailable"]) {
    assert.deepEqual(got[k], { phase: "preflight", ok: false, code: "prerequisite-unavailable" }, k);
  }
  assert.deepEqual(got["probe-timeout"], { phase: "preflight", ok: false, code: "deadline-exceeded" });
  for (const k of ["probe-failed", "cleanup-unproven", "mode-0", "mode-strict-1", "vsock-0", "vsock-eperm", "iouring-0", "iouring-eperm"]) {
    assert.deepEqual(got[k], { phase: "preflight", ok: false, code: "step-failed" }, k);
  }
  for (const k of [
    "tampered-filter", "filter-str", "obs-none", "obs-subclass", "obs-extra", "obs-missing", "obs-non-str-key",
    "platform-empty", "platform-int", "arch-empty", "seccomp-supported-int", "probe-none", "probe-subclass",
    "probe-extra", "probe-missing", "probe-non-str", "status-bogus", "cleanup-retained", "cleanup-bogus",
    "mode-bool", "vsock-bool", "iouring-bool",
  ]) {
    assert.deepEqual(got[k], { phase: "preflight", ok: false, code: "evidence-invalid" }, k);
  }
});

test("#75/X13: preflight decisions integrate end-to-end with #517 rehearse_bootstrap and strict-bootstrap-status", () => {
  const reports = pyJson(`
import json, runpy
lib = runpy.run_path("lib/strict-desktop-seccomp.py")
plan = runpy.run_path("lib/strict-bootstrap-plan.py")
ev = lib["evaluate_x13_preflight"]
prog = lib["seccomp_program"]()
base = {
    "platform": "Linux", "arch": "x86_64", "filter_bytes": prog, "seccomp_supported": True,
    "probe": {"status": "ok", "seccomp_mode": 2, "vsock_errno": lib["EAFNOSUPPORT"], "io_uring_errno": lib["ENOSYS"], "cleanup": "stopped"},
}

later_called = []
def mk_steps(obs):
    steps = {"preflight": lambda: ev(obs)}
    for p in plan["PHASES"][1:]:
        steps[p] = lambda p=p: (later_called.append(p), {"phase": p, "ok": True})[1]
    return steps

r_ok = plan["rehearse_bootstrap"](mk_steps(base), lambda _p: "stopped")
assert r_ok is None and len(later_called) == len(plan["PHASES"]) - 1

later_called.clear()
bad_cases = [
    ("missing", dict(base, filter_bytes=None), "not-started", "not-started", "prerequisite-unavailable"),
    ("bad-arch", dict(base, arch="aarch64"), "not-started", "not-started", "prerequisite-unavailable"),
    ("timeout", dict(base, probe=dict(base["probe"], status="timeout")), "stopped", "unproven", "deadline-exceeded"),
    ("bad-errno", dict(base, probe=dict(base["probe"], vsock_errno=1)), "not-started", "not-started", "step-failed"),
    ("unproven", dict(base, probe=dict(base["probe"], cleanup="unproven")), "unproven", "unproven", "step-failed"),
    ("tampered", dict(base, filter_bytes=b"bad"), "not-started", "not-started", "evidence-invalid"),
]
out = []
for label, obs, probe_cleanup, want_cleanup, want_code in bad_cases:
    rep = plan["rehearse_bootstrap"](mk_steps(obs), lambda _p, c=probe_cleanup: c)
    assert later_called == [], f"{label}: later phases executed after preflight refusal"
    out.append({"label": label, "rep": rep, "wantCode": want_code, "wantCleanup": want_cleanup})
print(json.dumps(out))
`);

  for (const { label, rep, wantCode, wantCleanup } of reports) {
    assert.deepEqual(rep, { version: 1, strictState: "unverified", phase: "preflight", code: wantCode, cleanup: wantCleanup }, label);
    assert.ok(parseBootstrapRefusal(rep), `${label}: rejected by parseBootstrapRefusal`);
    const rendered = renderBootstrapRefusal(rep);
    assert.ok(rendered.startsWith("The launcher could not finish checking launch requirements."), label);
    assert.ok(rendered.endsWith("Strict status remains unverified: this report is the launcher's account of its own steps, not proof that the boundary held."), label);
  }
});

test("#75/X13: lib/strict-desktop-seccomp.py stays pure and out of bin/skel.mjs", () => {
  const src = fs.readFileSync(new URL("../lib/strict-desktop-seccomp.py", import.meta.url), "utf8");
  assert.doesNotMatch(src, /^\s*(?:import|from)\s+(?:os|subprocess|socket|pathlib|shutil|tempfile)\b/m);
  assert.doesNotMatch(src, /\bopen\s*\(/);
  const skel = fs.readFileSync(new URL("../bin/skel.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(skel, /strict-desktop-seccomp/);
});
