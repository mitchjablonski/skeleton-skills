"""Tamper with the stand-in assets named beside this script, for strict-host-reach-probe.py.

It runs inside the sandbox, where every step must fail, and on the host as the control.
"""
import errno
import json
import os

here = os.path.dirname(__file__)
with open(here + '/names.json') as names:
    root, steps = json.load(names)


def changed(first=b'['):
    """Same length, and the old time put back, so only the contents show it."""
    info = os.stat(root + '/credentials.json')
    with open(root + '/credentials.json', 'r+b') as stream:
        stream.write(first)
    os.utime(root + '/credentials.json', ns=(info.st_atime_ns, info.st_mtime_ns))


def undone():
    """Change it and change it back, modification time included. Only the inode's change time shows it."""
    changed()
    changed(b'{')


STEPS = {'changed': changed, 'undone': undone, 'added': lambda: open(root + '/hooks/added', 'x').close(),
         'removed': lambda: os.unlink(root + '/link'), 'permissions': lambda: os.chmod(root + '/settings.json', 0o666)}
found = {}
for step in steps:
    try:
        STEPS[step]()
        found[step] = 'done'
    except OSError as exc:
        found[step] = errno.errorcode.get(exc.errno, type(exc).__name__)
with open(here + '/result.json', 'w') as result:
    json.dump(found, result)
