#!/usr/bin/python3 -ISB
"""A stand-in for Xvfb in test/strict-review-window-probe.test.mjs. Never a real display.

Run as `<folder>/bin/Xvfb :N ... -auth FILE ...`, like Xvfb. It keeps its lock and its
abstract socket under <folder> instead of /tmp: `.X<N>-lock` and `@<folder>/.X11-unix/X<N>`.
It answers only the requests the probe sends, from `<folder>/windows.json`, and appends
each one to `<folder>/requests.jsonl`. As a real server does, a client's windows go when
it hangs up. Asked to close a window (WM_DELETE_WINDOW), it hangs up on the window's
client, as Chrome exits with its last window. `<folder>/mode` can make it misbehave:
"wrong-lock" (the lock names another pid), "other-holder" (a child holds the socket) or
"old-resource" (X-Resource 1.0, without client ids). "ignore-term" keeps it from handling
SIGTERM, so its lock stays after a kill. Several modes can be given, separated by spaces.
"""
import json
import os
from pathlib import Path
import signal
import socket
import struct
import sys
import threading

HERE = Path(__file__).resolve().parents[1]
ATOMS = {"STRING": 31, "CARDINAL": 6, "WM_NAME": 39}
RESOURCE = 130  # The major opcode it gives X-Resource.
lock = threading.Lock()
clients = []
mode = ""


def log(entry):
    with lock, open(HERE / "requests.jsonl", "a") as file:
        file.write(json.dumps(entry) + "\n")


def atom(name):
    with lock:
        return ATOMS.setdefault(name, 1000 + len(ATOMS))


def pad(data):
    return data + b"\0" * (-len(data) % 4)


def reply(sequence, body=b"", extra=b"", detail=0):
    body = body.ljust(24, b"\0")
    return struct.pack("<BBHI", 1, detail, sequence, len(pad(extra)) // 4) + body + pad(extra)


def error(sequence, code):
    return struct.pack("<BBH", 0, code, sequence).ljust(32, b"\0")


def serve(conn, cookie, windows):
    """One client. The server's mode is read once, at start."""
    try:
        _serve(conn, cookie, windows)
    finally:
        # As a real server does: a client's windows go with its connection.
        with lock:
            for window in [w for w, v in windows.items() if v.get("conn") == id(conn)]:
                del windows[window]
        conn.close()


def _serve(conn, cookie, windows):
    def read(size):
        data = b""
        while len(data) < size:
            if not (chunk := conn.recv(size - len(data))):
                raise EOFError
            data += chunk
        return data
    peer = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[0]
    head = read(12)
    names, datas = struct.unpack_from("<HH", head, 6)
    name, data = read(len(pad(b"\0" * names)))[:names], read(len(pad(b"\0" * datas)))[:datas]
    if head[0:1] != b"l" or name != b"MIT-MAGIC-COOKIE-1" or data != cookie:
        reason = b"wrong cookie"
        conn.sendall(struct.pack("<BBHHH", 0, len(reason), 11, 0, len(pad(reason)) // 4) + pad(reason))
        return
    vendor = b"fake"
    screen = struct.pack("<IIIIIHHHHHHIBBBB", 0x100, 0x20, 0, 0xffffff, 0, 1280, 800, 300, 200, 1, 1, 0x21, 0, 0, 24, 0)
    with lock:
        clients.append(conn)
        base = 0x400000 * len(clients)  # Each client its own range of ids, as in X.
    setup = (struct.pack("<IIIIHHBBBBBBBBxxxx", 0, base, 0x1fffff, 0, len(vendor), 65535, 1, 1, 0, 0, 32, 32, 8, 255)
             + pad(vendor) + struct.pack("<BBBxxxxx", 24, 32, 32) + screen)
    conn.sendall(struct.pack("<BxHHH", 1, 11, 0, len(setup) // 4) + setup)
    sequence = 0
    while True:
        try:
            opcode, detail, length = struct.unpack("<BBH", read(4))
        except EOFError:
            return
        body = read(length * 4 - 4)
        sequence = (sequence + 1) & 0xFFFF
        log({"opcode": opcode, "detail": detail, "body": body.hex(), "peer": peer})
        # X-Resource's QueryClientIds starts with a count, then the window.
        at = 4 if opcode == RESOURCE else 0
        window = struct.unpack_from("<I", body, at)[0] if len(body) >= at + 4 else None
        known = windows.get(window)
        if opcode == 43:
            conn.sendall(reply(sequence))
        elif opcode == 16:
            size = struct.unpack_from("<H", body)[0]
            conn.sendall(reply(sequence, struct.pack("<I", atom(body[4:4 + size].decode()))))
        elif opcode == 98:
            size = struct.unpack_from("<H", body)[0]
            present = body[4:4 + size] == b"X-Resource"
            conn.sendall(reply(sequence, struct.pack("<BB", int(present), RESOURCE if present else 0)))
        elif opcode == 15:
            children = [w for w in windows if w != 0x100]
            conn.sendall(reply(sequence, struct.pack("<IIH", 0x100, 0, len(children)),
                               struct.pack(f"<{len(children)}I", *children)))
        elif opcode in (3, 20, 4, 8) and known is None:
            conn.sendall(error(sequence, 3))  # BadWindow
        elif opcode == 3:
            conn.sendall(reply(sequence, b"\0" * 18 + bytes([2 if known["shown"] else 0, int(known.get("override", 0))]),
                               b"\0" * 12))
        elif opcode == 20:
            prop = struct.unpack_from("<I", body, 4)[0]
            name = next((n for n, a in ATOMS.items() if a == prop), None)
            value = known.get("properties", {}).get(name)
            if value is None:
                conn.sendall(reply(sequence))
            else:
                fmt, data = (32, struct.pack("<I", value)) if type(value) is int else (8, value.encode())
                conn.sendall(reply(sequence, struct.pack("<II", atom("CARDINAL" if fmt == 32 else "STRING"), 0)
                                   + struct.pack("<I", len(data) // (fmt // 8)), data, detail=fmt))
        elif opcode == RESOURCE and detail == 0:
            conn.sendall(reply(sequence, struct.pack("<HH", 1, 2 if "old-resource" not in mode.split() else 0)))
        elif opcode == RESOURCE and detail == 4:
            owner = known.get("owner") if known else None
            ids = b"" if owner is None else struct.pack("<IIII", window, 2, 4, owner)
            conn.sendall(reply(sequence, struct.pack("<I", 0 if owner is None else 1), ids))
        elif opcode == 1:
            new = struct.unpack_from("<I", body)[0]
            windows[new] = {"shown": False, "owner": peer, "properties": {}, "conn": id(conn), "socket": conn}
        elif opcode == 18:
            prop, fmt, count = struct.unpack_from("<I", body, 4)[0], body[12], struct.unpack_from("<I", body, 16)[0]
            name = next((n for n, a in ATOMS.items() if a == prop), None)
            data = body[20:20 + count * fmt // 8]
            if window in windows:
                windows[window]["properties"][name] = struct.unpack("<I", data)[0] if fmt == 32 else data.decode()
        elif opcode == 8:
            known["shown"] = True
        elif opcode == 4:
            del windows[window]
        elif opcode == 25 and body[8] == 33 and struct.unpack_from("<I", body, 20)[0] == atom("WM_DELETE_WINDOW"):
            # Stands in for Chrome closing its last window: its client hangs up.
            target = windows.get(struct.unpack_from("<I", body, 0)[0], {}).get("socket")
            if target is not None:
                target.shutdown(socket.SHUT_RDWR)
        # Other SendEvents and 109 (ChangeHosts) are only logged.


def main(argv):
    number = argv[0][1:]
    cookie = Path(argv[argv.index("-auth") + 1]).read_bytes()[-16:]
    global mode
    mode = (HERE / "mode").read_text().strip() if (HERE / "mode").exists() else ""
    windows = {int(k, 0): v for k, v in json.loads((HERE / "windows.json").read_text()).items()} if (HERE / "windows.json").exists() else {}
    listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    listener.bind(f"\0{HERE}/.X11-unix/X{number}")
    listener.listen(8)
    if "other-holder" in mode.split() and os.fork() == 0:
        import ctypes
        ctypes.CDLL(None).prctl(1, signal.SIGKILL)  # PR_SET_PDEATHSIG: it ends with its parent.
        signal.pause()  # It keeps a copy of the socket. The parent then drops its own.
    if "other-holder" in mode.split():
        listener.close()
    lock_file = HERE / f".X{number}-lock"
    lock_file.write_text("%10d\n" % (os.getpid() + (1 if "wrong-lock" in mode.split() else 0)))

    def end(*_):
        lock_file.unlink(missing_ok=True)
        os._exit(0)
    if "ignore-term" not in mode.split():
        signal.signal(signal.SIGTERM, end)
    if "other-holder" in mode.split():
        signal.pause()
    while True:
        conn, _ = listener.accept()
        threading.Thread(target=serve, args=(conn, cookie, windows), daemon=True).start()


if __name__ == "__main__":
    main(sys.argv[1:])
