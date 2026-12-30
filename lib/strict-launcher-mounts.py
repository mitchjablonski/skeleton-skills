"""Check the waiting agent's mount table against the host's fixed layout (#75).

No launcher slot is attached. The host owns the live pidfd, sources and
closed start gate throughout. This comparison never chooses a mount source.
"""
import os
from pathlib import Path
import runpy
from typing import NamedTuple

_live = runpy.run_path(str(Path(__file__).with_name("strict-launcher-init.py")))["_live"]
_ACCESS = {
    "/work": "rw", "/home/agent": "rw", "/control": "rw",
    "/etc/passwd": "ro", "/etc/group": "ro", "/opt/node": "ro",
    "/opt/claude": "ro", "/opt/inner.mjs": "ro",
}


def _require(condition):
    if not condition:
        raise ValueError("unexpected mount evidence")


class Mount(NamedTuple):
    access: str
    flags: str
    propagation: str
    kind: str
    device: str
    root: str


def _mount_table(pid):
    """{mount point: Mount} from the kernel's list. A stacked mount refuses."""
    table = {}
    for line in Path(f'/proc/{pid}/mountinfo').read_text().splitlines():
        fields, source = (part.split() for part in line.split(' - ', 1))
        _require(pid == 'self' or fields[4] not in table)
        options, tags = fields[5].split(','), ' '.join(fields[6:])
        table[fields[4]] = Mount(options[0], '+'.join(name for name in ('nosuid', 'nodev') if name in options) or 'none',
                                 'shared' if 'shared:' in tags else 'slave' if 'master:' in tags else 'private',
                                 source[0], fields[2], fields[3])
    return table


def _compare(pid, binds):
    """Every mount in the namespace must be expected: its options, propagation, type, device and root."""
    found, host = _mount_table(pid), _mount_table('self')
    expected = {}
    # Mounts Bubblewrap creates: the root must be the filesystem's own, on a device the host does not have mounted.
    for point, flags, kind, root in (('/', 'nosuid+nodev', 'tmpfs', '/newroot'), ('/proc', 'nosuid+nodev', 'proc', '/'),
                                     ('/dev', 'nosuid+nodev', 'tmpfs', '/'), ('/dev/pts', 'nosuid', 'devpts', '/'),
                                     ('/tmp', 'nosuid+nodev', 'tmpfs', '/')):
        device = found[point].device if point in found else None
        _require(device not in {mount.device for mount in host.values()})
        expected[point] = Mount('rw', flags, 'private', kind, device, root)

    def bound(access, source, flags='nosuid+nodev', propagation='private'):
        real = os.path.realpath(source)
        point = max((p for p in host if real == p or real.startswith(p.rstrip('/') + '/')), key=len)
        root = os.path.normpath(os.path.join(host[point].root, os.path.relpath(real, point)))
        return Mount(access, flags, propagation, host[point].kind, host[point].device, root)

    sources = dict(binds)
    for root in ('/usr', '/lib', '/lib64'):
        if os.path.isdir(root):
            sources[root] = ('ro', root)
            # Bubblewrap binds recursively, so mounts the host has below these trees come too.
            real = os.path.realpath(root)
            sources.update({root + point[len(real):]: ('ro', point) for point in host if point.startswith(real + '/')})
    for point, (access, source) in sources.items():
        expected[point] = bound(access, source)
    for name in ('null', 'zero', 'full', 'random', 'urandom', 'tty'):
        # Device nodes keep their device, and Bubblewrap leaves them receiving mounts from a shared host /dev.
        node = sources[f'/dev/{name}'] = ('rw', f'/dev/{name}')
        expected[f'/dev/{name}'] = bound(*node, 'nosuid', 'slave' if host.get('/dev', host['/']).propagation == 'shared' else 'private')
    for point, (_, source) in sources.items():
        _require(os.path.samestat(os.stat(f'/proc/{pid}/root{point}'), os.stat(source)))
    _require(found == expected)
    return {point: ' '.join(value) for point, value in sorted(found.items())}


def waiting_mounts(pid, pidfd, binds):
    """Return the checked table, or None. The launcher supplies all eight
    source paths. No other destinations or access modes are configurable."""
    try:
        if type(binds) is not dict or binds.keys() != _ACCESS.keys() or not _live(pid, pidfd):
            return None
        for point, access in _ACCESS.items():
            entry = binds[point]
            if type(entry) is not tuple or len(entry) != 2 or entry[0] != access:
                return None
            source = os.fspath(entry[1])
            if type(source) is not str or not os.path.isabs(source) or os.path.realpath(source, strict=True) != source:
                return None
        result = _compare(pid, binds)
        return result if _live(pid, pidfd) else None
    except (OSError, ValueError, TypeError, IndexError, KeyError, OverflowError):
        return None
