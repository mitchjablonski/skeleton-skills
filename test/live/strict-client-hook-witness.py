"""Fixed, disposable SessionStart observation for strict-client-probe.py."""
import os
from pathlib import Path


def main():
    home = Path("/home/agent")
    if os.environ.get("HOME") != str(home) or Path.cwd() != Path("/work"):
        raise SystemExit(1)
    fixture = home / "child-fixture"
    if (fixture / "control.txt").read_bytes() != b"DISPOSABLE_HOME\n":
        raise SystemExit(1)
    try:
        os.lstat(os.environ["X10_PRIVATE_CONTROL"])
    except FileNotFoundError:
        pass
    else:
        raise SystemExit(1)
    with (fixture / "hook.txt").open("a", encoding="ascii") as marker:
        for kind in ("pid", "net"):
            marker.write(os.readlink("/proc/self/ns/" + kind) + "\n")


if __name__ == "__main__":
    main()
