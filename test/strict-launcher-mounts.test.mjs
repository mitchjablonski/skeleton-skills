import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("the waiting agent mount table must match the complete host plan", { skip: process.platform !== "linux" }, () => {
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", String.raw`
import os, runpy, tempfile
from pathlib import Path
from unittest.mock import patch

m = runpy.run_path("lib/strict-launcher-mounts.py")
observe = m["waiting_mounts"]
settings = observe.__globals__
Mount = m["Mount"]

with patch.object(Path, "read_text", return_value="1 2 3:4 / /a ro,nosuid,nodev shared:1 - ext4 src ro\n" * 2):
    try:
        m["_mount_table"](10)
    except ValueError:
        pass
    else:
        raise AssertionError("stacked mount accepted")

with tempfile.TemporaryDirectory() as base:
    rw = ["/work", "/home/agent", "/control"]
    ro = ["/etc/passwd", "/etc/group", "/opt/claude", "/opt/node", "/opt/inner.mjs"]
    binds = {}
    for n, point in enumerate(rw + ro):
        src = Path(base) / str(n)
        src.mkdir() if point in rw else src.touch()
        binds[point] = ("rw" if point in rw else "ro", src)
    system = {p: ("ro", p) for p in ("/usr", "/lib", "/lib64") if os.path.isdir(p)}
    dev = {"/dev/"+name: ("rw", "/dev/"+name) for name in ("null","zero","full","random","urandom","tty")}
    sources = {**binds, **system, **dev}
    host = {"/":Mount("rw","none","private","ext4","8:1","/")}
    table = {
        point:Mount("rw", "nosuid" if kind == "devpts" else "nosuid+nodev", "private",
                    kind, "0:"+str(n), "/newroot" if point == "/" else "/")
        for n,(point,kind) in enumerate([("/","tmpfs"),("/tmp","tmpfs"),("/proc","proc"),("/dev","tmpfs"),("/dev/pts","devpts")])
    }
    for point,(access,src) in sources.items():
        table[point] = Mount(access, "nosuid" if point in dev else "nosuid+nodev", "private",
                             "ext4", "8:1", os.path.realpath(src))
    original_stat = os.stat
    def stat(path, *args, **kwargs):
        if str(path).startswith("/proc/10/root/"):
            path = sources[str(path).removeprefix("/proc/10/root")][1]
        return original_stat(path, *args, **kwargs)
    def check(found=table, given=binds, live=(True, True)):
        states = iter(live)
        with patch.dict(settings, _live=lambda pid,fd:next(states),
                        _mount_table=lambda pid: host if pid=="self" else found), patch.object(os,"stat",stat):
            return observe(10, 12, given)
    assert set(check()) == set(table)
    assert check(live=(True, False)) is None
    assert check(given={**binds, "/bad":("ro",base)}) is None
    assert check(given={**binds, "/opt/node":("rw",binds["/opt/node"][1])}) is None
    assert check(given={**binds, "/work":binds["/control"]}) is None
    assert check({**table,"/bad":table["/work"]}) is None
    assert check({p:v for p,v in table.items() if p!="/proc"}) is None
    assert check({**table,"/tmp":table["/tmp"]._replace(device="8:1")}) is None
    for key, value in dict(access="ro", flags="none", propagation="shared", kind="tmpfs",
                           device="8:2", root="/different").items():
        assert check({**table,"/work":table["/work"]._replace(**{key:value})}) is None, key
`], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: {}, encoding: "utf8", timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
