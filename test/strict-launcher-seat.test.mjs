// #231: the unattached seat check, on a made-up WSLg. It never looks at this machine's
// own display paths or mount table. Strict stays unverified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const linux = { skip: process.platform !== "linux" && "the launcher is Linux only" };

// One real directory reached through two paths stands in for WSLg's two mounts of one tmpfs.
const PRELUDE = String.raw`
import os, runpy, shutil, socket, sys, time
s = runpy.run_path("lib/strict-launcher-seat.py")
base = sys.argv[1]
wslg, local, table, spaces, sockets = (base + name for name in ("/wslg", "/same/.X11-unix", "/mountinfo", "/ns", "/sockets"))
HEADER = b"Num       RefCount Protocol Flags    Type St Inode Path\n"
NAME = b"@" + os.fsencode(local) + b"/X0"
def listed(*names, header=HEADER, flags=b"00010000"):
    """The kernel's list, with these addresses as it would print them."""
    with open(sockets, "wb") as f:
        f.write(header + b"0000000000000000: 00000003 00000000 00000000 0001 03 10111\n")
        for name in names:
            f.write(b"0000000000000000: 00000002 00000000 " + flags + b" 0001 01 12345 " + name + b"\n")
folder, X0 = wslg + "/.X11-unix", wslg + "/.X11-unix/X0"
servers = []
def serve(path=X0):
    servers.append(socket.socket(socket.AF_UNIX))
    servers[-1].bind(path)
    servers[-1].listen()
    servers[-1].setblocking(False)
def write(*rows):
    with open(table, "w", encoding="utf-8", newline="\n") as f:
        f.write("".join(row + "\n" for row in rows))
def build():
    shutil.rmtree(base)
    os.makedirs(folder)
    os.symlink(wslg, base + "/same")
    os.mkdir(spaces)
    for name in ("mnt", "net", "pid", "user"):
        open(spaces + "/" + name, "w").close()
    serve()
    write(*ROWS)
    listed(b"@/tmp/dbus-x", os.fsencode(local) + b"/X0")  # The file socket is listed too, without "@".
device = "%d:%d" % (os.major(os.stat(base).st_dev), os.minor(os.stat(base).st_dev))
OTHER = "80 1 8:48 / / rw shared:1 - ext4 /dev/sdd rw"
MAIN = "81 80 %s / %s rw,relatime shared:2 - tmpfs none rw" % (device, wslg)
VIEW = "128 80 %s /.X11-unix %s ro,relatime shared:2 - tmpfs none rw" % (device, local)
ROWS = (OTHER, MAIN, VIEW)
seat = lambda: s["Seat"](wslg=wslg, local=local, table=table, namespaces=spaces, sockets=sockets)
def accepted():
    """How many connections reached the stand-in servers."""
    count = 0
    for server in servers:
        try:
            server.accept()
            count += 1
        except BlockingIOError:
            pass
    return count
def wrong(change, code="evidence-invalid"):
    """Refused from the start, and refused if it only happens after a good check."""
    build()
    change()
    assert seat().check() == code, (change, seat().check())
    build()
    one = seat()
    assert one.check() is None and one.check() is None, "the control"
    change()
    assert one.check() == code
build()
`;
const python = (t, code) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "strict-seat-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const result = spawnSync("/usr/bin/python3", ["-I", "-S", "-B", "-c", `${PRELUDE}\n${code}\nprint("done")`, base],
    { cwd: ROOT, encoding: "utf8", env: {}, timeout: 30_000, killSignal: "SIGKILL" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual([result.stdout, result.stderr], ["done\n", ""]);
};

test("only the browser phase names the seat check, and its real paths are fixed", linux, (t) => {
  for (const dir of ["bin", "lib", "hooks", "skills", "agents", ".claude-plugin"]) {
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && entry.name !== "strict-launcher-browser.py")
        assert.ok(!fs.readFileSync(path.join(entry.parentPath ?? entry.path, entry.name), "utf8").includes("strict-launcher-seat"), entry.name);
    }
  }
  python(t, String.raw`
assert s["Seat"].__init__.__kwdefaults__ == {"wslg": "/mnt/wslg", "local": "/tmp/.X11-unix",
    "table": "/proc/self/mountinfo", "namespaces": "/proc/self/ns", "sockets": "/proc/net/unix"}`);
});

test("it opens only the mount table and the socket list, and never the socket", linux, (t) => {
  python(t, String.raw`
events = []
one = seat()
sys.addaudithook(lambda name, args: events.append((name, args[0])) if watching and name in watched or name.startswith("socket.") and watching else None)
watched, watching = ("open", "subprocess.Popen", "os.posix_spawn", "os.fork", "os.system", "os.exec", "import"), True
assert one.check() is None and one.check() is None
watching = False
assert events == [("open", table), ("open", sockets)] * 2, events
assert accepted() == 0
client = socket.socket(socket.AF_UNIX)
watching = True
client.connect(X0)  # The control, on this test's own socket.
watching = False
assert events[2:] and accepted() == 1`);
});

test("a layout that isn't WSLg's refuses, at once or later", linux, (t) => {
  python(t, String.raw`
wrong(lambda: write(OTHER), "prerequisite-unavailable")
wrong(lambda: os.unlink(table))
for rows in ((OTHER, MAIN), (OTHER, VIEW), (*ROWS, MAIN), (*ROWS, VIEW), (*ROWS, "broken"),
             (*ROWS, "129 80 0:99 / %s/X0 rw - tmpfs none rw" % local),
             (*ROWS, "129 80 0:99 / %s rw - ext4 none rw" % folder), (*ROWS, "129 80 0:99 / %s/X0 rw - tmpfs none rw" % folder),
             (OTHER, MAIN.replace("- tmpfs", "- ext4"), VIEW), (OTHER, MAIN, VIEW.replace("- tmpfs", "- ext4")),
             (OTHER, MAIN, VIEW.replace(" - ", " ")), (OTHER, MAIN.replace("81 ", "x "), VIEW),
             (OTHER, MAIN.replace(device, "0:99"), VIEW), (OTHER, MAIN, VIEW.replace(device, "0:99")),
             (OTHER, MAIN.replace(device, "0:99"), VIEW.replace(device, "0:99")),
             (OTHER, MAIN.replace(" / ", " /other "), VIEW), (OTHER, MAIN, VIEW.replace(" /.X11-unix ", " / ")),
             (OTHER, MAIN, VIEW.replace(" ro,", " rw,")), (OTHER, MAIN, VIEW.replace(" ro,", " ")), (OTHER, MAIN, VIEW.replace(" ro,", " ro,rw,"))):
    wrong(lambda: write(*rows))
def view_of(path):
    """X programs would reach another place than WSLg's."""
    os.unlink(base + "/same")
    os.makedirs(base + "/same")
    path()
wrong(lambda: view_of(lambda: os.symlink(folder, local)))  # A link to the right one is still a link.
wrong(lambda: view_of(lambda: (os.mkdir(local), serve(local + "/X0"))))
wrong(lambda: view_of(lambda: (os.mkdir(local), os.link(X0, local + "/X0"))))  # The same socket in another directory.
wrong(lambda: os.unlink(X0))
wrong(lambda: (os.unlink(X0), open(X0, "w").close()))
wrong(lambda: (os.rename(X0, X0 + "-real"), os.symlink(X0 + "-real", X0)))
wrong(lambda: shutil.rmtree(folder))
wrong(lambda: os.unlink(spaces + "/net"))
assert accepted() == 0`);
});

test("any socket with the abstract address refuses, whatever other names hold", linux, (t) => {
  python(t, String.raw`
wrong(lambda: listed(NAME))
wrong(lambda: listed(b"@other", NAME, b"@other"))
wrong(lambda: listed(NAME, flags=b"00000000"))  # Bound, so it could listen at any time.
wrong(lambda: listed(b"@a\nb", b"@\xff\xfe", b"@\r\x0b\x1c", b"\xe2\x80\xa8", NAME, b"@ "))
wrong(lambda: listed(b"@a\n0: 2 0 10000 1 1 1 " + NAME))  # Only made to look like a row. Refused all the same.
wrong(lambda: listed(header=b""))
wrong(lambda: listed(header=b"Num Path\n"))
wrong(lambda: os.unlink(sockets))
for name in (NAME + b"0", NAME + b"@", NAME + b" ", NAME[:-1] + b"1", b"@" + NAME, b"@x" + NAME[1:], NAME[1:], NAME.upper(),
             b"@\xff\n\x00\r " + NAME + b"-", NAME + b"\xff", NAME + b"\r"):
    build()
    listed(name, b"@\xff\xfe \r\x0b", b"@a\nb")
    assert seat().check() is None, name
assert accepted() == 0`);
});

test("the kernel lists such a socket as the check expects", linux, (t) => {
  python(t, String.raw`
# The address is made from this test's own folder, so it is nobody's display.
one = lambda: s["Seat"](wslg=wslg, local=local, table=table, namespaces=spaces)
def bound(address):
    servers.append(socket.socket(socket.AF_UNIX))
    servers[-1].bind(address)
    servers[-1].setblocking(False)
    return servers.pop()
mine = b"\0" + os.fsencode(local) + b"/X0"
assert one().check() is None
odd = [bound(b"\0" + os.fsencode(base) + tail) for tail in (b"\n\xff \0", b" x\n")]
near = [bound(mine + b"\0"), bound(mine + b"1")]
assert one().check() is None, "other addresses, some with odd bytes"
before = one()
assert before.check() is None
held = bound(mine)
assert one().check() == before.check() == "evidence-invalid", "bound"
held.listen()
assert one().check() == "evidence-invalid", "listening"
try:
    held.accept()
    raise AssertionError("something connected")
except BlockingIOError:
    pass
held.close()
assert one().check() is None and before.check() == "evidence-invalid"
assert accepted() == 0`);
});

test("the mount table is split only where the kernel splits it", linux, (t) => {
  python(t, String.raw`
# The kernel leaves these as they are in a path.
for odd in ("\r", "\x0b", "\x0c", "\x1c", "\x85", "\xa0", "\u2028", "\r\r"):
    build()
    write(*ROWS, "200 80 0:99 / /media/a%sb rw - ext4 /dev/sde rw" % odd, "201 80 0:99 / /media/a%s rw - ext4 /dev/sde rw" % odd,
          "202 80 0:99 /a%s%s /media/c rw - ext4 /dev/sde rw" % (odd, wslg))  # In the fourth field, before the mount point.
    assert seat().check() is None, ascii(odd)
# One mount whose path imitates both of WSLg's rows.
for end in ("\r", "\x1c", "\x85", "\u2028"):
    for gap in ("\x0b", "\xa0", "\x1f"):
        build()
        path = end.join(("/media/x", MAIN.replace(" ", gap), VIEW.replace(" ", gap), "y"))
        write(OTHER, "200 80 0:99 / %s rw - ext4 /dev/sde rw" % path)
        assert seat().check() == "prerequisite-unavailable", (ascii(end), ascii(gap))
assert accepted() == 0`);
});

test("a seat that looks right but changed refuses, and never recovers", linux, (t) => {
  python(t, String.raw`
def changed(change, undo=lambda: None):
    build()
    one = seat()
    assert one.check() is None
    time.sleep(0.05)  # File times are only as fine as the kernel's tick.
    change()
    assert seat().check() is None, "right on its own, so only the comparison can tell"
    assert one.check() == "evidence-invalid"
    undo()
    assert one.check() == "evidence-invalid"
changed(lambda: write(OTHER, MAIN.replace("81 ", "91 "), VIEW), lambda: write(*ROWS))  # Mounted again.
changed(lambda: write(OTHER, MAIN, VIEW.replace("128 ", "138 ")), lambda: write(*ROWS))
changed(lambda: (os.rename(X0, X0 + "-old"), serve()))  # Another server.
changed(lambda: os.chmod(X0, 0o700))
changed(lambda: serve(folder + "/X1"))
def replace_top():  # Another directory, with the same X directory moved into it.
    os.rename(wslg, base + "/old")
    os.mkdir(wslg)
    os.rename(base + "/old/.X11-unix", folder)
changed(replace_top)
# That also touches the X directory, so here only the inode of the top one differs.
build()
one, names = seat(), s["Seat"].check.__globals__
assert one.check() is None
entry = names["_entry"]
names["_entry"] = lambda path, kind: (lambda dev, ino, when: (dev, ino + (path == wslg), when))(*entry(path, kind))
assert one.check() == "evidence-invalid"
names["_entry"] = entry
for name in ("mnt", "net", "pid", "user"):
    changed(lambda: (open(spaces + "/new", "w").close(), os.replace(spaces + "/new", spaces + "/" + name)))
# Unrelated mounts come and go, and so do WSLg's other files.
build()
one = seat()
assert one.check() is None
time.sleep(0.05)
os.mkdir(wslg + "/new")
write(*ROWS, "200 80 0:99 / /somewhere rw - tmpfs none rw", "201 81 0:98 / %s/run rw - tmpfs none rw" % wslg)
assert one.check() is None
assert accepted() == 0`);
});
