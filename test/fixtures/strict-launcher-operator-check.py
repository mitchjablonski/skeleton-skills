"""Exercise private operator input using the host test's real config and observers."""
import json
import os
from pathlib import Path
import runpy
import tempfile
from unittest.mock import patch

operator = runpy.run_path("lib/strict-launcher-operator.py")
bind = operator["make_private_host"]


def check(config, options):
    wire = json.dumps(config).encode()
    with tempfile.TemporaryDirectory() as tmp:
        parent = Path(tmp)
        file, alias = parent / "launcher-config.json", parent / "other"
        directory = os.open(parent, os.O_DIRECTORY | os.O_RDONLY)

        def install(data=wire):
            file.write_bytes(data)
            file.chmod(0o600)

        def read(**override):
            before = set(os.listdir("/proc/self/fd"))
            host = bind(directory, **{**options, **override})
            assert before == set(os.listdir("/proc/self/fd"))
            return host

        try:
            assert read() is None
            for fd in (False, 0, 1, 2):
                assert bind(fd, **options) is None
            os.mkfifo(file, 0o600)
            assert read() is None
            file.unlink()
            install()
            assert read().pins(None)["selection"] == config["selection"]
            assert read(fingerprint="0"*64) is None and read(opens="fill") is None
            os.link(file, alias)
            assert read() is None
            alias.unlink()
            file.rename(alias)
            file.symlink_to(alias)
            assert read() is None
            file.unlink()
            alias.rename(file)
            for target, bad, good in ((file, 0o640, 0o600), (parent, 0o750, 0o700)):
                target.chmod(bad)
                assert read() is None
                target.chmod(good)
            with patch.object(os, "geteuid", return_value=os.geteuid() + 1):
                assert read() is None
            def unexpected(*args, **kwargs):
                raise AssertionError("invalid number reached the host factory")
            with patch.dict(operator["_HOST"], make_host=unexpected):
                for token in (b"NaN", b"Infinity", b"-Infinity", b"1e999", b"0.0"):
                    install(wire.replace(b'"revision": 0', b'"revision": ' + token))
                    assert read() is None
            for data in (b"[]", b"\xff", b"[" * 2000, wire + b"{}", b'{"extra":1,' + wire[1:],
                         wire.replace(b'"revision": 0', b'"revision":0,"revi\\u0073ion":0'),
                         json.dumps(dict(config, enrollmentIndex=str(parent / "inside"))).encode(),
                         json.dumps(dict(config, storeParent=str(parent.parent))).encode()):
                install(data)
                assert read() is None
            install(wire.ljust(512 * 1024 + 1))
            with patch.object(os, "read", side_effect=AssertionError("oversize read")):
                assert read() is None
            install(wire.ljust(len(wire) + 1))
            with patch.object(os, "read", return_value=wire):
                assert read() is None
            install()
            original = operator["_HOST"]["make_host"]
            def replace(*args, **kwargs):
                host = original(*args, **kwargs)
                assert host is not None
                file.rename(alias)
                install()
                return host
            with patch.dict(operator["_HOST"], make_host=replace):
                assert read() is None
            assert alias.read_bytes() == wire and read() is not None
            close = os.close
            def uncertain(fd):
                close(fd)
                raise OSError("close status unknown")
            with patch.object(os, "close", uncertain):
                assert read() is None
        finally:
            os.close(directory)
        assert bind(directory, **options) is None
