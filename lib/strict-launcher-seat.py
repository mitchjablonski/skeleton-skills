"""#231 seat check: is WSLg's X socket where it belongs, and still the same one? Not attached.

It only stats files and reads the mount table and the kernel's list of Unix sockets. It
never opens the socket or connects to it, so it can't say who answers there. The rules are
those of the test fixture strict-seat-metadata.mjs, plus the socket list. See docs/strict-protected-bootstrap.md, "Seat check".
"""
import os
import re
import stat

# Fixed in code. Only tests name others.
WSLG, LOCAL_X11 = "/mnt/wslg", "/tmp/.X11-unix"
_MOUNT_TABLE, _NAMESPACES, _SOCKETS = "/proc/self/mountinfo", "/proc/self/ns", "/proc/net/unix"


class _Wrong(Exception):
    """The refusal code."""


def _entry(path, is_kind):
    info = os.lstat(path)
    if not is_kind(info.st_mode):
        raise _Wrong("evidence-invalid")
    return info.st_dev, info.st_ino, info.st_ctime_ns


class Seat:
    """One display, for as long as the launcher runs. The first check() records what it
    finds, and every later one must find the same, also after a restart."""

    def __init__(self, *, wslg=WSLG, local=LOCAL_X11, table=_MOUNT_TABLE, namespaces=_NAMESPACES, sockets=_SOCKETS):
        self._wslg, self._local = wslg, local
        self._table, self._namespaces, self._sockets = table, namespaces, sockets
        self._first = self._failed = None

    def check(self):
        """None if all is well, else a refusal code. Once it has failed, it always fails."""
        if self._failed is None:
            try:
                found = self._look()
                if self._first is None:
                    self._first = found
                elif found != self._first:
                    raise _Wrong("evidence-invalid")
            except _Wrong as error:
                self._failed = str(error)
            except (OSError, ValueError, IndexError):  # Gone, unreadable, or a row that makes no sense.
                self._failed = "evidence-invalid"
        return self._failed

    def _look(self):
        wslg, local = self._mounts()
        top = _entry(self._wslg, stat.S_ISDIR)[:2]  # No time: WSLg's audio sockets and logs change it.
        folder, socket = (self._both(name, kind) for name, kind in (("", stat.S_ISDIR), ("/X0", stat.S_ISSOCK)))
        # The table and the files must agree, or something else is mounted on top.
        if any(f"{os.major(device)}:{os.minor(device)}" != wslg[1] for device, *_ in (top, folder, socket)):
            raise _Wrong("evidence-invalid")
        self._no_abstract()
        # stat follows these links, and the inode is the namespace's number.
        spaces = [os.stat(f"{self._namespaces}/{name}").st_ino for name in ("mnt", "net", "pid", "user")]
        return wslg, local, top, folder, socket, spaces

    def _both(self, name, is_kind):
        """The same file through WSLg's mount and through the path that X programs use."""
        found = _entry(f"{self._wslg}/.X11-unix{name}", is_kind)
        if _entry(self._local + name, is_kind) != found:
            raise _Wrong("evidence-invalid")
        return found

    def _no_abstract(self):
        """An X client may try the abstract address of the same name before the file. WSLg's
        server is in this network namespace too, but on the WSLg we checked it has no
        abstract socket. So any socket with that name is unexpected, listening or not. If a
        later WSLg adds one, every window launch refuses until this rule is reviewed.

        The kernel prints a NUL as "@" and every other byte as it is, so a name can hold
        spaces and newlines. Only a row's end is compared. Such a name can cause a refusal,
        but can't hide a socket."""
        with open(self._sockets, "rb") as file:
            header, *rows = file.read().split(b"\n")
        if header.split() != b"Num RefCount Protocol Flags Type St Inode Path".split():
            raise _Wrong("evidence-invalid")
        if any(row.endswith(b" @" + os.fsencode(self._local) + b"/X0") for row in rows):
            raise _Wrong("evidence-invalid")

    def _mounts(self):
        """(id, device) of WSLg's tmpfs, and of the read-only view of its X directory."""
        # As the kernel writes it: it escapes only space, tab, newline and backslash in a
        # path, so any other whitespace there must not end a field or a row.
        with open(self._table, encoding="utf-8", errors="surrogateescape", newline="\n") as file:
            rows = [line.rstrip("\n").split(" ") for line in file]
        found = {}
        for row in rows:
            number, _, device, root, where, options = row[:6]
            if where not in (self._wslg, self._local):
                if where.startswith((self._local + "/", self._wslg + "/.X11-unix")):
                    raise _Wrong("evidence-invalid")  # Something mounted over the directory or the socket.
                continue
            kind = row[row.index("-", 6) + 1]
            if where in found or kind != "tmpfs" or not re.fullmatch("[1-9][0-9]*", number):
                raise _Wrong("evidence-invalid")
            found[where] = number, device, root, options.split(",")
        if not found:
            raise _Wrong("prerequisite-unavailable")  # No WSLg here.
        if len(found) != 2:
            raise _Wrong("evidence-invalid")
        wslg, local = found[self._wslg], found[self._local]
        if (wslg[1] != local[1] or (wslg[2], local[2]) != ("/", "/.X11-unix")
                or "ro" not in local[3] or "rw" in local[3]):
            raise _Wrong("evidence-invalid")
        return wslg[:2], local[:2]
