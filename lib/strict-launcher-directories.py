"""Directories launcher phase adapter (#75, sts-eezz, F3).

Runs under `/usr/bin/python3 -I -S` with stdlib only. Default export
`directories` has no host configuration bound, so it refuses at `directories`
with `prerequisite-unavailable` and `cleanup: "not-started"`.

Checks durable history read-only via the preflight-pinned Node binary,
creates a fresh private per-launch scratch directory, and runs WorkspaceStage
(F3) as the last gate before `history`. Publishes
`strict-launcher-directories/v1`. Strict remains unverified.
"""
import json
import os
from pathlib import Path
import runpy
import stat
import subprocess

_LIB = Path(__file__).resolve().parent
_ADMISSION = runpy.run_path(str(_LIB / "strict-launch-admission.py"))
_WorkspaceStage = _ADMISSION["WorkspaceStage"]

SCHEMA = "strict-launcher-directories/v1"
_PREFLIGHT_SCHEMA = "strict-launcher-preflight/v1"
_REFUSAL_CODES = ("prerequisite-unavailable", "evidence-invalid", "step-failed", "deadline-exceeded")

_UNAVAILABLE_DIR_CODES = frozenset((
    "unsupported-platform", "filesystem-not-allowed", "filesystem-unknown",
    "missing-ancestor", "missing-directory", "durable-history-incomplete",
))
_INVALID_DIR_CODES = frozenset((
    "invalid-path", "non-canonical-path", "unsafe-ancestor", "not-a-directory",
    "foreign-owner", "not-private", "durable-history-exists",
    "durable-history-unexpected-entry", "durable-history-mixed-filesystem",
))

_HISTORY_CHECK_JS = (
    "import fs from 'node:fs';"
    "import path from 'node:path';"
    "const dirs = await import(process.argv[1]);"
    "const storeFs = await import(process.argv[2]);"
    "const input = JSON.parse(fs.readFileSync(0, 'utf8'));"
    "const out = (v) => process.stdout.write(JSON.stringify(v));"
    "try {"
    "  if (!input.firstEnrollment) {"
    "    dirs.prepareProtectedHistoryV1(input.historyRoot, { firstEnrollment: false });"
    "    out({ ok: true });"
    "  } else {"
    "    for (let cur = input.storeParent;; cur = path.dirname(cur)) {"
    "      let s; try { s = fs.lstatSync(cur); } catch { out({ ok: false, code: 'missing-ancestor' }); process.exit(0); }"
    "      if (!s.isDirectory() || s.isSymbolicLink() || ![0, process.geteuid()].includes(s.uid) || ((s.mode & 0o022) && !(s.mode & 0o1000))) {"
    "        out({ ok: false, code: 'unsafe-ancestor' }); process.exit(0);"
    "      }"
    "      if (path.dirname(cur) === cur) break;"
    "    }"
    "    let ps; try { ps = fs.lstatSync(input.storeParent); } catch { out({ ok: false, code: 'missing-directory' }); process.exit(0); }"
    "    if (!ps.isDirectory() || ps.isSymbolicLink()) { out({ ok: false, code: 'not-a-directory' }); process.exit(0); }"
    "    if (ps.uid !== process.geteuid()) { out({ ok: false, code: 'foreign-owner' }); process.exit(0); }"
    "    if ((ps.mode & 0o7777) !== 0o700) { out({ ok: false, code: 'not-private' }); process.exit(0); }"
    "    const obs = storeFs.observeStoreFilesystem(input.storeParent);"
    "    if (obs.dev !== ps.dev || obs.ino !== ps.ino) { out({ ok: false, code: 'unsafe-ancestor' }); process.exit(0); }"
    "    dirs.checkDurableFilesystemEvidence(obs);"
    "    try { fs.lstatSync(input.historyRoot); out({ ok: false, code: 'durable-history-exists' }); }"
    "    catch (e) { if (e && e.code === 'ENOENT') out({ ok: true }); else out({ ok: false, code: 'io-error' }); }"
    "  }"
    "} catch (e) {"
    "  if (e && e.name === 'DirectoryRefusal' && typeof e.code === 'string') out({ ok: false, code: e.code });"
    "  else out({ ok: false, code: 'io-error' });"
    "}"
)


def _refuse(code):
    return {"phase": "directories", "ok": False, "code": code}


def _is_digest(value):
    return type(value) is str and len(value) == 64 and all(c in "0123456789abcdef" for c in value)


def _canonical_abs(value):
    return (
        type(value) is str
        and bool(value)
        and value.startswith("/")
        and value != "/"
        and "\x00" not in value
        and ".." not in value.split("/")
        and os.path.normpath(value) == value
    )


def _overlaps(a, b):
    return a == b or a.startswith(b + "/") or b.startswith(a + "/")


def _safe_stage_name(name):
    return (
        type(name) is str
        and bool(name)
        and name not in (".", "..")
        and "/" not in name
        and "\x00" not in name
    )


def _safe_ancestors(directory):
    current = os.path.abspath(directory)
    uid = os.geteuid()
    while True:
        try:
            st = os.lstat(current)
        except OSError:
            return False
        if (
            not stat.S_ISDIR(st.st_mode)
            or stat.S_ISLNK(st.st_mode)
            or st.st_uid not in (0, uid)
            or ((st.st_mode & 0o022) and not (st.st_mode & 0o1000))
        ):
            return False
        parent = os.path.dirname(current)
        if parent == current:
            return True
        current = parent


def _remove_tree_same_dev(path_str, dev):
    for entry in os.scandir(path_str):
        child = os.path.join(path_str, entry.name)
        st = os.lstat(child)
        if st.st_dev != dev:
            raise OSError("cross-device entry in scratch")
        if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
            _remove_tree_same_dev(child, dev)
        else:
            os.unlink(child)
    os.rmdir(path_str)


def _map_dir_code(code):
    if code in _UNAVAILABLE_DIR_CODES:
        return "prerequisite-unavailable"
    if code in _INVALID_DIR_CODES:
        return "evidence-invalid"
    return "step-failed"


def _check_durable_history_node(node_path, store_parent, history_root, first_enrollment, timeout_s):
    if timeout_s <= 0:
        return "deadline-exceeded"
    dirs_uri = (_LIB / "strict-directories.mjs").as_uri()
    fs_uri = (_LIB / "strict-storage-filesystem.mjs").as_uri()
    payload = json.dumps({
        "storeParent": store_parent,
        "historyRoot": history_root,
        "firstEnrollment": first_enrollment,
    }).encode("utf-8")
    try:
        done = subprocess.run(
            [node_path, "--input-type=module", "-e", _HISTORY_CHECK_JS, dirs_uri, fs_uri],
            input=payload,
            capture_output=True,
            cwd="/",
            env={},
            timeout=timeout_s,
        )
    except subprocess.TimeoutExpired:
        return "deadline-exceeded"
    except OSError:
        return "prerequisite-unavailable"
    if done.returncode != 0:
        return "step-failed"
    try:
        result = json.loads(done.stdout.decode("utf-8"))
    except Exception:
        return "evidence-invalid"
    if type(result) is not dict:
        return "evidence-invalid"
    if result.get("ok") is True and len(result) == 1:
        return None
    code = result.get("code")
    if result.get("ok") is False and type(code) is str:
        return _map_dir_code(code)
    return "evidence-invalid"


def make_directories(
    *,
    store_parent=None,
    project=None,
    scratch_path=None,
    stage_name="stage",
    first_enrollment=False,
    check_history=None,
    stage_factory=None,
):
    """Build a directories phase adapter from host-owned paths."""

    def adapter(context):
        if store_parent is None or project is None or scratch_path is None:
            return _refuse("prerequisite-unavailable")

        try:
            pf = context.published("preflight")
        except KeyError:
            return _refuse("evidence-invalid")
        if type(pf) is not dict or pf.get("schema") != _PREFLIGHT_SCHEMA:
            return _refuse("evidence-invalid")
        node_info = pf.get("node")
        if (
            type(node_info) is not dict
            or not _canonical_abs(node_info.get("path"))
            or not _is_digest(node_info.get("sha256"))
        ):
            return _refuse("evidence-invalid")

        if (
            type(first_enrollment) is not bool
            or not _canonical_abs(store_parent)
            or not _canonical_abs(project)
            or not _canonical_abs(scratch_path)
            or not _safe_stage_name(stage_name)
        ):
            return _refuse("evidence-invalid")
        if (
            _overlaps(store_parent, project)
            or _overlaps(store_parent, scratch_path)
            or _overlaps(project, scratch_path)
        ):
            return _refuse("evidence-invalid")

        # F3 early check before touching the filesystem for scratch.
        if scratch_path == "/mnt" or scratch_path.startswith("/mnt/"):
            return _refuse("prerequisite-unavailable")

        try:
            proj_stat = os.lstat(project)
        except FileNotFoundError:
            return _refuse("prerequisite-unavailable")
        except OSError:
            return _refuse("step-failed")
        if not stat.S_ISDIR(proj_stat.st_mode) or stat.S_ISLNK(proj_stat.st_mode):
            return _refuse("evidence-invalid")
        try:
            if os.path.realpath(project) != project:
                return _refuse("evidence-invalid")
        except OSError:
            return _refuse("step-failed")

        history_root = os.path.join(store_parent, "history-v1")
        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")

        # Read-only durable history check before creating scratch.
        if check_history is not None:
            try:
                hist_err = check_history(store_parent, history_root, first_enrollment, context)
            except TimeoutError:
                return _refuse("deadline-exceeded")
            except Exception:
                return _refuse("step-failed")
            if hist_err is not None:
                return _refuse(hist_err if hist_err in _REFUSAL_CODES else "step-failed")
        else:
            hist_err = _check_durable_history_node(
                node_info["path"], store_parent, history_root, first_enrollment, context.remaining()
            )
            if hist_err is not None:
                return _refuse(hist_err)

        # Acquire fresh private per-launch scratch directory.
        def acquire_scratch():
            parent = os.path.dirname(scratch_path)
            if not _safe_ancestors(parent):
                raise context.NotAcquired("unsafe-ancestor")
            try:
                os.mkdir(scratch_path, 0o700)
            except FileExistsError:
                raise context.NotAcquired("scratch-exists")
            except (FileNotFoundError, PermissionError):
                raise context.NotAcquired("prerequisite-unavailable")
            fd = None
            created = None
            try:
                fd = os.open(scratch_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                created = os.fstat(fd)
                if (
                    not stat.S_ISDIR(created.st_mode)
                    or created.st_uid != os.geteuid()
                    or (created.st_mode & 0o077) != 0
                ):
                    raise ValueError("not-private")
                now = os.lstat(scratch_path)
                if not os.path.samestat(created, now):
                    raise ValueError("scratch-replaced")
                return (scratch_path, fd, created.st_dev, created.st_ino)
            except Exception:
                if created is not None:
                    try:
                        now = os.lstat(scratch_path)
                        if stat.S_ISDIR(now.st_mode) and not stat.S_ISLNK(now.st_mode) and os.path.samestat(created, now):
                            os.rmdir(scratch_path)
                    except OSError:
                        pass
                if fd is not None:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
                raise context.NotAcquired("scratch-invalid")

        def release_scratch(handle):
            target, fd, dev, ino = handle
            ok = False
            try:
                if not _safe_ancestors(os.path.dirname(target)):
                    ok = False
                else:
                    now = os.lstat(target)
                    if (
                        stat.S_ISDIR(now.st_mode)
                        and not stat.S_ISLNK(now.st_mode)
                        and now.st_dev == dev
                        and now.st_ino == ino
                    ):
                        _remove_tree_same_dev(target, dev)
                        ok = True
            except Exception:
                ok = False
            try:
                os.close(fd)
            except OSError:
                return False
            return ok

        try:
            context.own(acquire_scratch, release_scratch)
        except context.NotAcquired as err:
            return _refuse("prerequisite-unavailable" if str(err) == "prerequisite-unavailable" else "evidence-invalid")

        # Last gate before history: WorkspaceStage F3 preparation.
        stage_path = os.path.join(scratch_path, stage_name)
        factory = stage_factory or _WorkspaceStage

        def acquire_stage():
            stage = factory(scratch_path, stage_path)
            if stage.prepare() is not True:
                try:
                    stage.close()
                except Exception:
                    pass
                raise context.NotAcquired("workspace-stage-refused")
            return stage

        def release_stage(stage):
            stage.close()
            return True

        try:
            workspace_stage = context.own(acquire_stage, release_stage)
        except context.NotAcquired:
            return _refuse("prerequisite-unavailable")

        context.publish({
            "schema": SCHEMA,
            "storePlan": {
                "storeParent": store_parent,
                "project": project,
                "scratch": scratch_path,
                "agentHome": "fresh-tmpfs",
                "writableBinds": (scratch_path,),
            },
            "history": {
                "root": history_root,
                "authority": os.path.join(history_root, "authority-v1"),
                "captures": os.path.join(history_root, "captures-v1"),
                "policy": os.path.join(history_root, "mount-policy-v1"),
                "firstEnrollment": first_enrollment,
            },
            "stagePath": stage_path,
            "workspaceStage": workspace_stage,
        })
        return {"phase": "directories", "ok": True}

    return adapter


# Default unconfigured slot: always refuses at directories with prerequisite-unavailable.
directories = make_directories()
