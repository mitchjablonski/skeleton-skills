"""Runs inside a sandbox for strict-host-reach-probe.py: try the abstract sockets named in /control/names.json.

Every name in that file was created by the probe. The control is a socket this script creates itself. Imports are few,
because the chained run can refuse while a slow shell command is running.
"""
import errno
import json
import socket


def listed(name):
    with open('/proc/net/unix') as table:
        return '@' + name in table.read()


def attempt(name):
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(3)
        try:
            client.connect('\0' + name)
            return client.recv(64).decode()
        except OSError as exc:
            return errno.errorcode.get(exc.errno, type(exc).__name__)


with open('/control/names.json') as names:
    outside, inside = json.load(names)
found = {'outside': attempt(outside), 'outsideListed': listed(outside)}
with socket.socket(socket.AF_UNIX) as server:
    server.bind('\0' + inside)
    server.listen()
    with socket.socket(socket.AF_UNIX) as client:
        client.connect('\0' + inside)
        server.accept()[0].sendall(b'own')
        found['inside'] = client.recv(64).decode()
    found['insideListed'] = listed(inside)
with open('/control/result.json', 'w') as result:
    json.dump(found, result)
