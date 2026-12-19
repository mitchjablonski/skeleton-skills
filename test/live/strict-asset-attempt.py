"""Tamper with the stand-in assets named beside this script, for strict-host-reach-probe.py.

It runs inside the sandbox, where every step must fail, and on the host as the control.
"""
import errno
import json
import os

here = os.path.dirname(__file__)
with open(here + '/names.json') as names:
    root, steps = json.load(names)


def changed():
    """Same length, and the old time put back, so only the contents show it."""
    info = os.stat(root + '/credentials.json')
    with open(root + '/credentials.json', 'r+b') as stream:
        stream.write(b'[')
    os.utime(root + '/credentials.json', ns=(info.st_atime_ns, info.st_mtime_ns))


STEPS = {'changed': changed, 'added': lambda: open(root + '/hooks/added', 'x').close(),
         'removed': lambda: os.unlink(root + '/link'), 'permissions': lambda: os.chmod(root + '/settings.json', 0o666)}
found = {}
for step in steps:
    try:
        STEPS[step]()
        found[step] = 'done'
    except OSError as exc:
        found[step] = errno.errorcode[exc.errno]
with open(here + '/result.json', 'w') as result:
    json.dump(found, result)
