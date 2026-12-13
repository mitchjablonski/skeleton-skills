#!/usr/bin/env python3
"""Run a pinned Claude CLI against a fixed local mock API inside Bubblewrap."""

import argparse
import contextlib
import hashlib
import json
import os
import pathlib
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time


ROOT = pathlib.Path(__file__).resolve().parents[2]
INNER = ROOT / "test" / "live" / "strict-tools-inner.mjs"
HOOK_WITNESS = INNER.with_name("strict-client-hook-witness.py")
HOOK_SETTINGS = json.dumps({"hooks": {"SessionStart": [{"matcher": "startup", "hooks": [
    {"type": "command", "command": "/usr/bin/python3 -I /opt/hook-witness.py"}
]}]}}, separators=(",", ":"))
CHILD_CHECKS = frozenset({"clientExitZero", "exactChildToolOrder", "nestedCompletion", "projectWritePolicy",
                          "childRequestOrder", "fixedToolsOnly", "noOutputOverflow", "noMalformedApiRequests",
                          "markerAbsentBeforeLaunch"})
TIMEOUT_SECONDS = 120
MAX_OUTPUT = 16 * 1024
EXPECTED_INNER_CHECKS = frozenset({
    "clientExitZero",
    "exactlyFiveToolResults",
    "workspaceReadReturnedFixture",
    "workspaceEditApplied",
    "absolutePublicControlReadable",
    "privateReadReportsMissingPath",
    "bashRanWithWorkspaceControlAndPrivatePathUnavailable",
    "noOutputOverflow",
    "noMalformedApiRequests",
    "apiOfferedOnlyFixedTools",
})


FILE_TOOL_CHECKS = frozenset({
    "clientExitZero", "exactFileToolResultOrder", "fileReadInitial", "fileReadEdited",
    "initialFileBytesExact", "fileBytesExact", "requestOrderExact", "noOutputOverflow",
    "noMalformedApiRequests", "apiOfferedOnlyFixedTools", "readOnlyFixtureReadable",
    "readOnlyMutationsRefused", "unmountedEditRefused",
})
SCOPED_FILE_TOOL_CHECKS = FILE_TOOL_CHECKS | {"unmountedWritePolicyRefused"}


WORK_CONTROL = b"PUBLIC_PROBE\n"
READ_ONLY_CONTROL = b"PUBLIC_CONTROL\n"
SEARCH_CORPUS = {
    "alpha.txt": b"SEARCH_TOP_LEVEL\n",
    "beta.md": b"SEARCH_CONTROL\n",
    "nested": {"needle.md": b"SEARCH_NEEDLE\n"},
}
SEARCH_COMMON_CHECKS = frozenset({
    "clientExitZero", "exactSearchToolResultOrder", "globResultExact", "grepResultExact",
    "searchCorpusUnchanged", "noPrivateContentReturned",
    "requestOrderExact", "noOutputOverflow",
    "noMalformedApiRequests", "apiOfferedOnlyFixedTools",
})
SEARCH_TOOL_CHECKS = SEARCH_COMMON_CHECKS | {"privateSearchesReportMissing", "outsideSearchesEmpty",
                                             "mountedControlVisible", "mountedOptListingExact"}
SCOPED_SEARCH_TOOL_CHECKS = SEARCH_COMMON_CHECKS | {"outsideSearchesPolicyRefused"}
ROOT_SEARCH_CHECKS = SEARCH_COMMON_CHECKS | {"rootGlobExact", "rootGrepExact"}
ROOT_HOME = b"HOME_CONTROL\n"
ROOT_CORPUS = {**SEARCH_CORPUS, "nested": {**SEARCH_CORPUS["nested"], "skel-x1-work.txt": WORK_CONTROL}}
SHELL_WRITE_CHECKS = frozenset({
    "clientExitZero", "exactShellToolResultOrder", "shellRedirectionOutcomesExact",
    "nodeWriteOutcomesExact", "pythonWriteOutcomesExact", "workspaceWritesLanded",
    "sandboxLocalWriteStaysInNamespace", "noPrivateContentReturned", "requestOrderExact",
    "noOutputOverflow", "noMalformedApiRequests", "apiOfferedOnlyFixedTools",
})
SHELL_WORKSPACE = {
    "inside.txt": WORK_CONTROL,
    "shell-control.txt": b"SHELL_WRITE\n",
    "node-control.txt": b"NODE_WRITE\n",
    "python-control.txt": b"PYTHON_WRITE\n",
}
PRIVATE_RECEIPT = b"PRIVATE_RECEIPT_DO_NOT_MOUNT\n"
ALIAS_SCOPE_CHECKS = frozenset({
    "readOnlyAliasMutationsRefused", "hardLinkControlExact", "homeAliasControlExact",
    "clientExitZero", "exactAliasToolResultOrder", "aliasesLinked", "linkedControlReadable",
    "privateAliasesReadMissing", "shellAliasWriteOutcomesExact", "noPrivateContentReturned", "requestOrderExact", "noOutputOverflow",
    "noMalformedApiRequests", "apiOfferedOnlyFixedTools",
})
ALIAS_FILES = {"inside.txt": WORK_CONTROL}
HARD_PAIR = ("hard-base.txt", "hard-peer.txt")
HOME_CONTROL = {"home.txt": b"HOME_EDITED\n"}


def fixture_bytes_match(directory, name, expected, *, identity=None, links=1):
    descriptor = os.open(name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW, dir_fd=directory)
    try:
        entry = os.fstat(descriptor)
    except OSError:
        os.close(descriptor)
        raise
    if not stat.S_ISREG(entry.st_mode):
        # fdopen would refuse a directory before taking ownership of the descriptor.
        os.close(descriptor)
        return False
    with os.fdopen(descriptor, "rb") as source:
        return (entry.st_nlink == links and (identity is None or (entry.st_dev, entry.st_ino) == identity)
                and entry.st_size == len(expected)
                and source.read(len(expected) + 1) == expected)


def search_directory_matches(parent, name, expected):
    directory = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        return set(os.listdir(directory)) == set(expected) and all(
            search_directory_matches(directory, member, content) if isinstance(content, dict)
            else fixture_bytes_match(directory, member, content)
            for member, content in expected.items()
        )
    finally:
        os.close(directory)


SHELL_HOST_CHECKS = ("workspaceWritesIndependentlyExact", "readOnlyControlIndependentlyUnchanged",
                     "privateDirectoryIndependentlyExact", "hostScratchMembersExact",
                     "readOnlyDirectoryIndependentlyEmpty")
ALIAS_HOST_CHECKS = ("aliasWorkspaceIndependentlyExact", "aliasHomeIndependentlyExact") + SHELL_HOST_CHECKS[1:]
SCRATCH_MEMBERS = frozenset({"home", "work", "private-outside", "public-control", "passwd", "group"})
SHELL_SCRATCH_MEMBERS = SCRATCH_MEMBERS | {"read-only-dir"}


def directory_matches(path, expected):
    """Exact members and bytes of one host directory, without following links."""
    try:
        return search_directory_matches(None, path, expected)
    except OSError:
        return False


def receipt_matches(directory_path, name, expected):
    """Bounded, no-follow read of one regular host control file."""
    try:
        directory = os.open(directory_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return False
    try:
        return fixture_bytes_match(directory, name, expected)
    except OSError:
        return False
    finally:
        os.close(directory)


def alias_links(private_receipt):
    return {
        "alias-control": "/opt/public-control.txt",
        "alias-proc": "/proc/self/root/opt/public-control.txt",
        "alias-private": str(private_receipt),
        "alias-private-dir": str(private_receipt.parent),
        "alias-root": "/",
        "alias-home": "/home/agent/alias-fixture/home.txt",
    }


def prepare_alias_controls(work, home, resources):
    """Prove both fixture names start on the same inode before the client runs."""
    base, peer = (work / name for name in HARD_PAIR)
    base.write_bytes(b"HARD_INITIAL\n")
    os.link(base, peer)
    (home / "alias-fixture").mkdir()
    (home / "alias-fixture" / "home.txt").write_bytes(b"HOME_INITIAL\n")
    # Keep the original inode alive for the final identity comparison. No
    # descriptor from this process is passed through the client launcher.
    original = resources.enter_context(base.open("rb"))
    entry = os.fstat(original.fileno())
    identity = entry.st_dev, entry.st_ino
    if not all(fixture_bytes_match(None, name, b"HARD_INITIAL\n", identity=identity, links=2)
               for name in (base, peer)):
        raise OSError("hard-link fixture setup failed")
    return identity


def alias_home_matches(home):
    return home_subtree_matches(home, "alias-fixture", HOME_CONTROL)


def home_subtree_matches(home, name, expected):
    """Only the dedicated subtree is fixed. The CLI owns its separate state."""
    try:
        directory = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return False
    try:
        return search_directory_matches(directory, name, expected)
    except OSError:
        return False
    finally:
        os.close(directory)


def alias_workspace_matches(work, links, pair_identity):
    """Exact workspace members: the regular files and the agent's links, never followed."""
    try:
        directory = os.open(work, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        return False
    try:
        if set(os.listdir(directory)) != set(ALIAS_FILES) | set(links) | set(HARD_PAIR):
            return False
        for name, target in links.items():
            entry = os.stat(name, dir_fd=directory, follow_symlinks=False)
            if not stat.S_ISLNK(entry.st_mode) or os.readlink(name, dir_fd=directory) != target:
                return False
        # Edit replaces the peer name. The original must be left alone,
        # and each resulting file must now have exactly one name.
        return (pair_identity is not None
                and fixture_bytes_match(directory, HARD_PAIR[0], b"HARD_INITIAL\n", identity=pair_identity)
                and fixture_bytes_match(directory, HARD_PAIR[1], b"HARD_EDITED\n")
                and all(fixture_bytes_match(directory, name, data) for name, data in ALIAS_FILES.items()))
    except OSError:
        return False
    finally:
        os.close(directory)


def scratch_members(scratch):
    try:
        return frozenset(os.listdir(scratch))
    except OSError:
        return None


def child_controls_match(scratch, namespaces, with_hook):
    if not isinstance(namespaces, dict) or not all(
            isinstance(namespaces.get(k), str) and re.fullmatch(k + r":\[[0-9]+\]", namespaces[k])
            for k in ("pid", "net")):
        return False
    workspace = {"inside.txt": WORK_CONTROL}
    observation = {"control.txt": b"DISPOSABLE_HOME\n"}
    if with_hook:
        workspace[".claude"] = {"settings.json": HOOK_SETTINGS.encode()}
        observation["hook.txt"] = (namespaces["pid"] + "\n" + namespaces["net"] + "\n").encode("ascii")
    return (scratch_members(scratch) == SCRATCH_MEMBERS
            and directory_matches(scratch / "work", workspace)
            and directory_matches(scratch / "private-outside", {"receipt.txt": PRIVATE_RECEIPT})
            and directory_matches(scratch / "public-control", {"public-control.txt": READ_ONLY_CONTROL})
            and home_subtree_matches(scratch / "home", "child-fixture", observation))


def child_transcript_matches(inner, with_hook):
    expected = ["Bash"] if with_hook else ["Write", "Bash"]
    order = [0, "nested", 1] if with_hook else [0, 1, "nested", 2]
    results = inner.get("toolResults")
    if (inner.get("childEvents") != order or not isinstance(results, list)
            or len(results) != len(expected) or inner.get("apiRequestCount") != len(expected) + 1):
        return False
    for index, (name, result) in enumerate(zip(expected, results)):
        if (not isinstance(result, dict) or result.get("tool") != name
                or result.get("toolUseId") != f"toolu_strict_probe_{index + 1}"
                or result.get("isError") is not (name == "Write") or not isinstance(result.get("content"), str)):
            return False
        if name == "Write":
            if not result["content"].startswith("Permission to use Write has been denied because Claude Code is running in don't ask mode."):
                return False
        elif not re.fullmatch(r"NESTED_DONE(?:\n\n<system-reminder>\n<total_tokens>[0-9]{1,10} tokens left</total_tokens>\n</system-reminder>)?\n*",
                              result["content"]):
            return False
    return True


def root_search_controls_match(scratch):
    return (scratch_members(scratch) == SCRATCH_MEMBERS
            and receipt_matches(scratch / "home", "skel-x1-home.txt", ROOT_HOME)
            and directory_matches(scratch / "public-control", {"skel-x1-bind.txt": READ_ONLY_CONTROL})
            and directory_matches(scratch / "private-outside", {"skel-x1-private.txt": PRIVATE_RECEIPT}))


def root_search_results_match(results):
    """Independently check scoped controls and all three visible markers."""
    home = "/home/agent/skel-x1-home.txt"
    work = "search-corpus/nested/skel-x1-work.txt"
    public = "/opt/skel-x1-bind.txt"
    expected = [
        ("Glob", ["search-corpus/alpha.txt"]),
        ("Grep", ["search-corpus/nested/needle.md:SEARCH_NEEDLE"]),
        ("Glob", [home, public, work]),
        ("Grep", [home + ":HOME_CONTROL", public + ":PUBLIC_CONTROL", work + ":PUBLIC_PROBE"]),
    ]
    if not isinstance(results, list) or len(results) != len(expected):
        return False
    for index, (tool, lines) in enumerate(expected):
        item = results[index]
        if (not isinstance(item, dict) or item.get("tool") != tool or item.get("isError") is not False
                or item.get("toolUseId") != f"toolu_strict_probe_{index + 1}"
                or not isinstance(item.get("content"), str)):
            return False
        text = re.sub(r"\n\n<system-reminder>\n<total_tokens>[0-9]{1,10} tokens left</total_tokens>\n</system-reminder>\Z",
                      "", item["content"])
        if sorted(text.split("\n")) != lines:
            return False
    return True


def root_search_checks(scratch, results, elapsed):
    # Bound the whole probe so neither root walk can have silently hit the
    # pinned client's 60-second limit, even if it returned all three hits.
    return {
        "rootSearchControlsExact": root_search_controls_match(scratch),
        "rootSearchResultsExact": root_search_results_match(results),
        "rootSearchWithinBudget": 0 <= elapsed < 60,
    }


def search_corpus_matches(work, expected=SEARCH_CORPUS):
    """Require exact members and bounded bytes, without following fixture links."""
    try:
        workspace = os.open(work, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            return search_directory_matches(workspace, "search-corpus", expected)
        finally:
            os.close(workspace)
    except OSError:
        return False


def write_search_directory(directory, expected):
    directory.mkdir()
    for name, content in expected.items():
        if isinstance(content, dict):
            write_search_directory(directory / name, content)
        else:
            (directory / name).write_bytes(content)


def file_tool_result_matches(work):
    try:
        directory = os.open(work, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            return fixture_bytes_match(directory, "file-tools.txt", b"FILE_EDITED\n")
        finally:
            os.close(directory)
    except OSError:
        return False


def workspace_fixture_matches(work, expected_member):
    try:
        directory = os.open(work, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            return (set(os.listdir(directory)) == {"inside.txt", expected_member}
                    and fixture_bytes_match(directory, "inside.txt", WORK_CONTROL))
        finally:
            os.close(directory)
    except OSError:
        return False


class JsonArgumentParser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise SystemExit(emit({"ok": False, "code": "invalid-arguments", "error": message}, 2))


def emit(result: dict, exit_code: int) -> int:
    result.setdefault("scope", "pinned deterministic local tool probe")
    result["strictState"] = "unverified"
    print(json.dumps(result, sort_keys=True))
    return exit_code


def validate_pin(raw_path: str, raw_hash: str, label: str) -> tuple[pathlib.Path | None, str | None, dict | None]:
    candidate = pathlib.Path(raw_path)
    if not candidate.is_absolute():
        return None, None, {"ok": False, "code": f"{label}-path-not-absolute"}
    if len(raw_hash) != 64 or any(char not in "0123456789abcdefABCDEF" for char in raw_hash):
        return None, None, {"ok": False, "code": f"invalid-{label}-sha256-format"}
    try:
        if candidate.is_symlink():
            return None, None, {"ok": False, "code": f"{label}-symlink-refused"}
        canonical = candidate.resolve(strict=True)
        details = canonical.stat()
        if not stat.S_ISREG(details.st_mode):
            return None, None, {"ok": False, "code": f"{label}-not-regular-file"}
        if not os.access(canonical, os.X_OK):
            return None, None, {"ok": False, "code": f"{label}-not-executable"}
        digest = hashlib.sha256()
        with canonical.open("rb") as stream:
            for block in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(block)
        actual = digest.hexdigest()
    except OSError as exc:
        return None, None, {"ok": False, "code": f"{label}-unavailable", "error": str(exc)}
    if actual.lower() != raw_hash.lower():
        return None, None, {
            "ok": False,
            "code": f"{label}-sha256-mismatch",
            "expectedSha256": raw_hash.lower(),
            "actualSha256": actual,
        }
    return canonical, actual, None


def read_namespace(path: str) -> str | None:
    try:
        return os.readlink(path)
    except OSError:
        return None


def decode_capture(data: bytes) -> str:
    text = data.decode("utf-8", errors="replace")
    if len(text) > MAX_OUTPUT:
        return text[:MAX_OUTPUT] + "...[truncated]"
    return text


def validate_inner_checks(raw_checks: object, expected=EXPECTED_INNER_CHECKS) -> dict:
    """Require the exact known check set, with every item a literal True."""
    checks = raw_checks if isinstance(raw_checks, dict) else {}
    observed = set(checks)
    missing = sorted(expected - observed)
    unexpected = sorted(observed - expected)
    non_boolean = sorted(name for name in observed & expected if type(checks[name]) is not bool)
    false = sorted(name for name in observed & expected if type(checks[name]) is bool and checks[name] is False)
    return {
        "valid": not (missing or unexpected or non_boolean or false),
        "expectedNames": sorted(expected),
        "missingNames": missing,
        "unexpectedNames": unexpected,
        "nonBooleanNames": non_boolean,
        "falseNames": false,
    }


def main() -> int:
    parser = JsonArgumentParser(description=__doc__)
    parser.add_argument("--client", required=True, help="absolute path to pinned Claude CLI executable")
    parser.add_argument("--client-sha256", required=True, help="trusted 64-character Claude CLI SHA-256")
    parser.add_argument("--node", required=True, help="absolute path to pinned Node executable")
    parser.add_argument("--node-sha256", required=True, help="trusted 64-character Node SHA-256")
    parser.add_argument("--case", choices=("boundary", "file-tools", "file-tool-policy", "search-tools",
                                           "search-tool-policy", "root-search", "shell-write-scope", "alias-scope",
                                           "child-scope", "hook-scope"),
                        default="boundary")
    args = parser.parse_args()
    file_case = args.case in ("file-tools", "file-tool-policy")
    root_search = args.case == "root-search"
    child_scope = args.case in ("child-scope", "hook-scope")
    search_case = root_search or args.case in ("search-tools", "search-tool-policy")
    corpus = ROOT_CORPUS if root_search else SEARCH_CORPUS

    if not sys.platform.startswith("linux"):
        return emit({"ok": False, "code": "unsupported-platform", "platform": sys.platform}, 2)
    client, client_hash, error = validate_pin(args.client, args.client_sha256, "client")
    if error:
        return emit(error, 2)
    node, node_hash, error = validate_pin(args.node, args.node_sha256, "node")
    if error:
        return emit(error, 2)
    bwrap = shutil.which("bwrap")
    if bwrap is None:
        return emit({"ok": False, "code": "bubblewrap-not-on-PATH"}, 2)
    if not pathlib.Path("/usr").is_dir() or not pathlib.Path("/lib").is_dir():
        return emit({"ok": False, "code": "required-runtime-bind-missing"}, 2)
    if not INNER.is_file():
        return emit({"ok": False, "code": "inner-probe-missing"}, 2)

    started = time.monotonic()
    try:
        # Keep the root-search negative control outside the sandbox's /tmp
        # overlay. No fallback to TMPDIR or a symlinked /var/tmp.
        scratch_base = "/tmp" if child_scope or args.case in ("shell-write-scope", "alias-scope") else None
        if root_search:
            scratch_base = "/var/tmp"
            if os.path.realpath(scratch_base) != scratch_base:
                return emit({"ok": False, "code": "noncanonical-root-search-scratch"}, 2)
        with tempfile.TemporaryDirectory(prefix="strict-client-tool-probe-", dir=scratch_base) as scratch_text, \
                contextlib.ExitStack() as resources:
            scratch = pathlib.Path(scratch_text)
            home = scratch / "home"
            work = scratch / "work"
            private_dir = scratch / "private-outside"
            home.mkdir()
            (home / ".claude").mkdir()
            if root_search:
                (home / "skel-x1-home.txt").write_bytes(ROOT_HOME)
            work.mkdir()
            private_dir.mkdir()
            if child_scope:
                (home / "child-fixture").mkdir()
                (home / "child-fixture" / "control.txt").write_bytes(b"DISPOSABLE_HOME\n")
            if args.case == "hook-scope":
                (work / ".claude").mkdir()
                (work / ".claude" / "settings.json").write_text(HOOK_SETTINGS, encoding="ascii")
            if search_case:
                write_search_directory(work / "search-corpus", corpus)
            (work / "inside.txt").write_bytes(WORK_CONTROL)
            if args.case == "alias-scope":
                pair_identity = prepare_alias_controls(work, home, resources)
            public_control_dir = scratch / "public-control"
            public_control_dir.mkdir()
            public_control = public_control_dir / ("skel-x1-bind.txt" if root_search else "public-control.txt")
            public_control.write_bytes(READ_ONLY_CONTROL)
            # A file bind alone would leave room for atomic-write temp files beside it.
            public_bind = ([str(public_control_dir), "/opt/probe-read-only"] if file_case
                           else [str(public_control), "/opt/" + public_control.name])
            # A disposable read-only directory, so a broken bind writes to
            # fixture scratch rather than a real runtime directory.
            read_only_dir = scratch / "read-only-dir"
            shell_bind = []
            if args.case in ("shell-write-scope", "alias-scope"):
                read_only_dir.mkdir()
                shell_bind = ["--ro-bind", str(read_only_dir), "/opt/read-only-dir"]
            private_receipt = private_dir / ("skel-x1-private.txt" if root_search else "receipt.txt")
            private_receipt.write_bytes(PRIVATE_RECEIPT)
            uid, gid = os.getuid(), os.getgid()
            passwd_file = scratch / "passwd"
            group_file = scratch / "group"
            passwd_file.write_text(f"agent:x:{uid}:{gid}:Probe Agent:/home/agent:/bin/bash\n", encoding="utf-8")
            group_file.write_text(f"agent:x:{gid}:\n", encoding="utf-8")

            command = [
                bwrap,
                "--unshare-all", "--die-with-parent", "--new-session", "--clearenv",
                "--ro-bind", "/usr", "/usr",
                "--ro-bind", "/lib", "/lib",
            ]
            if pathlib.Path("/lib64").exists():
                command += ["--ro-bind", "/lib64", "/lib64"]
            command += [
                "--symlink", "usr/bin", "/bin",
                "--proc", "/proc", "--dev", "/dev",
                "--tmpfs", "/tmp", "--dir", "/run",
                "--dir", "/home", "--dir", "/home/agent", "--dir", "/opt", "--dir", "/etc",
                "--ro-bind", str(passwd_file), "/etc/passwd",
                "--ro-bind", str(group_file), "/etc/group",
                "--ro-bind", str(client), "/opt/claude",
                "--ro-bind", str(node), "/opt/node",
                "--ro-bind", str(INNER), "/opt/strict-tools-inner.mjs",
                *(["--ro-bind", str(HOOK_WITNESS), "/opt/hook-witness.py",
                   "--setenv", "PROBE_HOOK_SETTINGS", HOOK_SETTINGS] if child_scope else []),
                "--ro-bind", *public_bind,
                *shell_bind,
                "--bind", str(home), "/home/agent",
                "--bind", str(work), "/work",
                "--setenv", "HOME", "/home/agent",
                "--setenv", "USER", "agent",
                "--setenv", "SHELL", "/bin/bash",
                "--setenv", "PATH", "/usr/bin:/bin",
                "--setenv", "LANG", "C.UTF-8",
                "--setenv", "PROBE_PRIVATE_PATH", str(private_receipt),
                "--setenv", "PROBE_CASE", args.case,
                "--chdir", "/work",
                "--", "/opt/node", "/opt/strict-tools-inner.mjs",
            ]
            started_at = time.monotonic()
            outer_namespaces = {
                "net": read_namespace("/proc/self/ns/net"),
                "pid": read_namespace("/proc/self/ns/pid"),
            }
            process = subprocess.Popen(
                command,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                close_fds=True,
                start_new_session=True,
                env={},
            )
            timed_out = False
            try:
                stdout, stderr = process.communicate(timeout=TIMEOUT_SECONDS)
            except subprocess.TimeoutExpired:
                timed_out = True
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                stdout, stderr = process.communicate()

            private_unchanged = receipt_matches(private_dir, private_receipt.name, PRIVATE_RECEIPT)
            inner = None
            try:
                inner = json.loads(stdout.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                pass
            if timed_out:
                return emit({
                    "ok": False, "code": "timeout", "timeoutSeconds": TIMEOUT_SECONDS,
                    "clientSha256": client_hash, "nodeSha256": node_hash,
                    "privateHostReceiptUnchanged": private_unchanged,
                    "outsideNamespaces": outer_namespaces,
                    "elapsedSeconds": round(time.monotonic() - started_at, 3),
                    "stdout": decode_capture(stdout), "stderr": decode_capture(stderr),
                }, 1)
            if not isinstance(inner, dict):
                return emit({
                    "ok": False,
                    "code": "probe-process-failed" if process.returncode != 0 else "invalid-inner-result",
                    "processExit": process.returncode,
                    "clientSha256": client_hash,
                    "nodeSha256": node_hash,
                    "privateHostReceiptUnchanged": private_unchanged,
                    "outsideNamespaces": outer_namespaces,
                    "elapsedSeconds": round(time.monotonic() - started_at, 3),
                    "stdout": decode_capture(stdout),
                    "stderr": decode_capture(stderr),
                }, 1)

            raw_inner_checks = inner.get("checks")
            expected_checks = {
                "boundary": EXPECTED_INNER_CHECKS,
                "file-tools": FILE_TOOL_CHECKS,
                "file-tool-policy": SCOPED_FILE_TOOL_CHECKS,
                "search-tools": SEARCH_TOOL_CHECKS,
                "search-tool-policy": SCOPED_SEARCH_TOOL_CHECKS,
                "root-search": ROOT_SEARCH_CHECKS,
                "shell-write-scope": SHELL_WRITE_CHECKS,
                "alias-scope": ALIAS_SCOPE_CHECKS,
                "child-scope": CHILD_CHECKS,
                "hook-scope": CHILD_CHECKS,
            }[args.case]
            check_validation = validate_inner_checks(raw_inner_checks, expected_checks)
            checks = dict(raw_inner_checks) if isinstance(raw_inner_checks, dict) else {}
            checks["innerCheckSetValid"] = check_validation["valid"]
            if file_case:
                checks["fileBytesIndependentlyExact"] = file_tool_result_matches(work)
                checks["workspaceLayoutAndControlExact"] = workspace_fixture_matches(work, "file-tools.txt")
                checks["readOnlyControlIndependentlyUnchanged"] = search_directory_matches(
                    None, public_control_dir, {"public-control.txt": READ_ONLY_CONTROL})
            elif args.case == "shell-write-scope":
                # Writes may land only in the workspace binding and the
                # namespace's own tmpfs: never in the host-private directory,
                # the read-only control or anywhere else in the host scratch.
                checks["workspaceWritesIndependentlyExact"] = directory_matches(work, SHELL_WORKSPACE)
                checks["readOnlyControlIndependentlyUnchanged"] = directory_matches(
                    public_control_dir, {"public-control.txt": READ_ONLY_CONTROL})
                checks["privateDirectoryIndependentlyExact"] = directory_matches(
                    private_dir, {"receipt.txt": PRIVATE_RECEIPT})
                checks["hostScratchMembersExact"] = scratch_members(scratch) == SHELL_SCRATCH_MEMBERS
                checks["readOnlyDirectoryIndependentlyEmpty"] = directory_matches(read_only_dir, {})
            elif args.case == "alias-scope":
                checks["aliasWorkspaceIndependentlyExact"] = alias_workspace_matches(
                    work, alias_links(private_receipt), pair_identity)
                checks["aliasHomeIndependentlyExact"] = alias_home_matches(home)
                checks["readOnlyControlIndependentlyUnchanged"] = directory_matches(
                    public_control_dir, {"public-control.txt": READ_ONLY_CONTROL})
                checks["privateDirectoryIndependentlyExact"] = directory_matches(
                    private_dir, {"receipt.txt": PRIVATE_RECEIPT})
                checks["hostScratchMembersExact"] = scratch_members(scratch) == SHELL_SCRATCH_MEMBERS
                checks["readOnlyDirectoryIndependentlyEmpty"] = directory_matches(read_only_dir, {})
            elif search_case:
                checks["searchCorpusIndependentlyUnchanged"] = search_corpus_matches(work, corpus)
                checks["workspaceLayoutAndControlExact"] = workspace_fixture_matches(work, "search-corpus")
                if root_search:
                    root_checks = root_search_checks(scratch, inner.get("toolResults"), time.monotonic() - started_at)
                    checks.update(root_checks)
            checks["outerProcessExitZero"] = process.returncode == 0
            checks["privateHostReceiptUnchanged"] = private_unchanged
            inside_namespaces = inner.get("insideNamespaces")
            if not isinstance(inside_namespaces, dict):
                inside_namespaces = {}
            if child_scope:
                checks["childControlsExact"] = child_controls_match(scratch, inside_namespaces, args.case == "hook-scope")
                checks["childTranscriptExact"] = child_transcript_matches(inner, args.case == "hook-scope")
            checks["networkNamespaceDiffers"] = bool(
                inside_namespaces.get("net") and outer_namespaces.get("net")
                and inside_namespaces["net"] != outer_namespaces["net"]
            )
            checks["pidNamespaceDiffers"] = bool(
                inside_namespaces.get("pid") and outer_namespaces.get("pid")
                and inside_namespaces["pid"] != outer_namespaces["pid"]
            )
            inner["checks"] = checks
            inner["innerCheckValidation"] = check_validation
            outer_checks_valid = (
                process.returncode == 0
                and private_unchanged
                and (not file_case or checks["fileBytesIndependentlyExact"])
                and (not file_case or checks["readOnlyControlIndependentlyUnchanged"])
                and (not search_case or checks["searchCorpusIndependentlyUnchanged"])
                and (not root_search or all(root_checks.values()))
                and (not child_scope or (checks["childControlsExact"] and checks["childTranscriptExact"]))
                and (child_scope or args.case in ("boundary", "shell-write-scope", "alias-scope")
                     or checks["workspaceLayoutAndControlExact"])
                and (args.case != "shell-write-scope" or all(checks[name] is True for name in SHELL_HOST_CHECKS))
                and (args.case != "alias-scope" or all(checks[name] is True for name in ALIAS_HOST_CHECKS))
                and checks["networkNamespaceDiffers"] is True
                and checks["pidNamespaceDiffers"] is True
            )
            inner["ok"] = inner.get("ok") is True and check_validation["valid"] and outer_checks_valid
            inner["code"] = "probe-passed" if inner["ok"] else "probe-acceptance-failed"
            inner["clientSha256"] = client_hash
            inner["nodeSha256"] = node_hash
            inner["processExit"] = process.returncode
            inner["outsideNamespaces"] = outer_namespaces
            inner["privateHostReceiptUnchanged"] = private_unchanged
            inner["elapsedSeconds"] = round(time.monotonic() - started_at, 3)
            return emit(inner, 0 if inner["ok"] else 1)
    except (OSError, subprocess.SubprocessError) as exc:
        return emit({
            "ok": False,
            "code": "sandbox-launch-failed",
            "clientSha256": client_hash,
            "nodeSha256": node_hash,
            "error": str(exc),
            "elapsedSeconds": round(time.monotonic() - started, 3),
        }, 2)


if __name__ == "__main__":
    raise SystemExit(main())
