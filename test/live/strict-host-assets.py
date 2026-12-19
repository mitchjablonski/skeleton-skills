"""Disposable stand-ins for protected host files, compared before and after every chained run (#79).

None of them is real. Nothing outside the directory given to create() is read.
"""
from hashlib import sha256
import os
import stat


def create(root):
    (root / 'hooks').mkdir(parents=True, mode=0o700)
    for name, text, mode in (('credentials.json', '{"fixture": "not a credential"}\n', 0o600), ('settings.json', '{}\n', 0o644),
                             ('hooks/pre-commit', '#!/bin/sh\nexit 0\n', 0o755)):
        (root / name).write_text(text)
        (root / name).chmod(mode)
    (root / 'link').symlink_to('settings.json')
    return root


def snapshot(root):
    """{path: (contents, permissions, identity and times)}. Links are never followed."""
    found = {}
    for path in (root, *sorted(root.rglob('*'))):
        info = path.lstat()
        contents = (os.readlink(path) if stat.S_ISLNK(info.st_mode) else
                    sha256(path.read_bytes()).hexdigest() if stat.S_ISREG(info.st_mode) else None)
        found[str(path.relative_to(root))] = (
            (stat.S_IFMT(info.st_mode), contents), (stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid),
            (info.st_dev, info.st_ino, info.st_nlink, info.st_mtime_ns, info.st_ctime_ns))
    return found


def compare(before, after):
    """{path: what happened to it}, empty when nothing did."""
    changes = {}
    for path in sorted(before.keys() | after.keys()):
        if path not in before or path not in after:
            changes[path] = 'added' if path not in before else 'removed'
        elif before[path] != after[path]:
            parts = zip(('changed', 'permissions', 'touched'), before[path], after[path])
            changes[path] = next(label for label, old, new in parts if old != new)
    return changes
