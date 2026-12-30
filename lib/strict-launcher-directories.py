"""Directories launcher phase adapter (#75, sts-eezz, F3).

Runs under `/usr/bin/python3 -I -S` with stdlib only. Default export
`directories` has no host configuration bound, so it refuses at `directories`
with `prerequisite-unavailable` and `cleanup: "not-started"`.

Checks durable history read-only via a pinned-descriptor, launcher-owned Node
helper (`lib/strict-pinned-exec.py`), creates a fresh private per-launch scratch
directory with descriptor-based no-follow teardown, and runs `WorkspaceStage`
(F3) as the last gate before `history`. Publishes
`strict-launcher-directories/v1`. Strict remains unverified.
"""
import errno
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import stat

_LIB = Path(__file__).resolve().parent
_ADMISSION = runpy.run_path(str(_LIB / "strict-launch-admission.py"))
_EXEC = runpy.run_path(str(_LIB / "strict-pinned-exec.py"))

_WorkspaceStage = _ADMISSION["WorkspaceStage"]
_is_digest = _EXEC["is_digest"]
_is_canonical_abs = _EXEC["is_canonical_abs"]
_overlaps = _EXEC["overlaps"]
_safe_ancestors = _EXEC["safe_ancestors"]
_run_pinned_helper = _EXEC["run_pinned_helper"]
_PinnedExecError = _EXEC["PinnedExecError"]

SCHEMA = "strict-launcher-directories/v1"
_PREFLIGHT_SCHEMA = "strict-launcher-preflight/v1"
# The approval command's lighter preflight. Only its host names it, so a fill refuses it here.
_PREFLIGHT_SCHEMAS = (_PREFLIGHT_SCHEMA, "strict-launcher-approval-preflight/v1")
_PRIVATE_PATH_MAX_BYTES = 50
# The mkdir errors that prove nothing was made: the parent is missing or forbidden, the
# disk or quota is full, or the filesystem is read-only.
_NOTHING_MADE = (errno.ENOENT, errno.EACCES, errno.EPERM, errno.ENOSPC, errno.EDQUOT, errno.EROFS)
_LAUNCH_NAME = re.compile(r"[sp]-[0-9a-f]{8}")  # s: scratch, p: private.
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


def _safe_stage_name(name):
    return (
        type(name) is str
        and bool(name)
        and name not in (".", "..")
        and "/" not in name
        and "\x00" not in name
    )


def _remove_tree_same_dev_fd(dir_fd, dev):
    """Recursively remove entries inside `dir_fd` without following symlinks."""
    for name in os.listdir(dir_fd):
        st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
        if st.st_dev != dev:
            raise OSError("cross-device entry in scratch")
        if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
            child_fd = os.open(
                name,
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                dir_fd=dir_fd,
            )
            try:
                child_stat = os.fstat(child_fd)
                if not os.path.samestat(st, child_stat) or child_stat.st_dev != dev:
                    raise OSError("scratch subdirectory replaced")
                _remove_tree_same_dev_fd(child_fd, dev)
            finally:
                os.close(child_fd)
            os.rmdir(name, dir_fd=dir_fd)
        else:
            os.unlink(name, dir_fd=dir_fd)


def _remove_empty_scratch_proven(target, created):
    """Remove `target` only if it matches `created`, and verify absence."""
    if created is None:
        return False
    try:
        now = os.lstat(target)
        if not (
            stat.S_ISDIR(now.st_mode)
            and not stat.S_ISLNK(now.st_mode)
            and os.path.samestat(created, now)
        ):
            return False
        os.rmdir(target)
    except OSError:
        return False
    try:
        os.lstat(target)
        return False
    except FileNotFoundError:
        return True
    except OSError:
        return False


def _map_dir_code(code):
    if code in _UNAVAILABLE_DIR_CODES:
        return "prerequisite-unavailable"
    if code in _INVALID_DIR_CODES:
        return "evidence-invalid"
    return "step-failed"


def _check_durable_history_node(
    context,
    node_path,
    node_sha256,
    allow_self_owned,
    store_parent,
    project,
    scratch_path,
    private_path,
    history_root,
    first_enrollment,
):
    dirs_uri = (_LIB / "strict-directories.mjs").as_uri()
    fs_uri = (_LIB / "strict-storage-filesystem.mjs").as_uri()
    payload = json.dumps({
        "storeParent": store_parent,
        "historyRoot": history_root,
        "firstEnrollment": first_enrollment,
    }).encode("utf-8")
    try:
        rc, stdout, _stderr = _run_pinned_helper(
            context,
            node_path,
            node_sha256,
            ["--input-type=module", "-e", _HISTORY_CHECK_JS, dirs_uri, fs_uri],
            stdin_bytes=payload,
            excluded_roots=(store_parent, project, scratch_path, private_path),
            allow_self_owned=allow_self_owned,
        )
    except _PinnedExecError as err:
        return err.code if err.code in _REFUSAL_CODES else "step-failed"
    if rc != 0:
        return "step-failed"
    try:
        result = json.loads(stdout.decode("utf-8"))
    except Exception:
        return "evidence-invalid"
    if type(result) is not dict or any(type(k) is not str for k in result):
        return "evidence-invalid"
    if result.get("ok") is True and len(result) == 1:
        return None
    code = result.get("code")
    if result.get("ok") is False and len(result) == 2 and type(code) is str:
        return _map_dir_code(code)
    return "evidence-invalid"


def _fresh_name(kind):
    return f"{kind}-{secrets.token_hex(4)}"


def _earlier_launches(parents):
    """Every launch directory already under the parents, as sorted paths. Nothing here
    opens, reuses or removes one: it may hold evidence, or belong to a running launch."""
    found = set()
    for parent in parents:
        info = os.lstat(parent)
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.geteuid()
            or info.st_mode & 0o077
            or not _safe_ancestors(parent)
        ):
            raise ValueError("unsafe parent")
        with os.scandir(parent) as entries:
            found.update(entry.path for entry in entries
                         if _LAUNCH_NAME.fullmatch(entry.name) and entry.is_dir(follow_symlinks=False))
    return tuple(sorted(found))


def _make_private_dir_hooks(context, target_path, label):
    """Return `(acquire, release)` hooks for a fresh `0o700` per-launch directory."""

    def acquire():
        parent = os.path.dirname(target_path)
        if not _safe_ancestors(parent):
            raise context.NotAcquired("unsafe-ancestor")
        try:
            os.mkdir(target_path, 0o700)
        except FileExistsError:
            raise context.NotAcquired(f"{label}-exists")
        except OSError as error:
            if error.errno in _NOTHING_MADE:
                raise context.NotAcquired("prerequisite-unavailable")
            raise  # After an I/O error, for one, the directory may be there.
        # After mkdir succeeded, raise NotAcquired ONLY if removal is proven.
        fd = None
        created = None
        try:
            fd = os.open(target_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            created = os.fstat(fd)
            if (
                not stat.S_ISDIR(created.st_mode)
                or created.st_uid != os.geteuid()
                or (created.st_mode & 0o077) != 0
            ):
                raise ValueError("not-private")
            now = os.lstat(target_path)
            if not os.path.samestat(created, now):
                raise ValueError(f"{label}-replaced")
            return (target_path, fd, created.st_dev, created.st_ino)
        except Exception:
            if fd is not None:
                try:
                    os.close(fd)
                except OSError:
                    pass
            if _remove_empty_scratch_proven(target_path, created):
                raise context.NotAcquired(f"{label}-invalid")
            raise RuntimeError(f"{label} cleanup unproven")

    def release(handle):
        target, fd, dev, ino = handle
        ok = False
        parent_fd = None
        sub_fd = None
        try:
            parent_path = os.path.dirname(target)
            base_name = os.path.basename(target)
            if _safe_ancestors(parent_path):
                parent_fd = os.open(parent_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                now = os.stat(base_name, dir_fd=parent_fd, follow_symlinks=False)
                if (
                    stat.S_ISDIR(now.st_mode)
                    and not stat.S_ISLNK(now.st_mode)
                    and now.st_dev == dev
                    and now.st_ino == ino
                ):
                    sub_fd = os.open(
                        base_name,
                        os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                        dir_fd=parent_fd,
                    )
                    sub_stat = os.fstat(sub_fd)
                    if sub_stat.st_dev == dev and sub_stat.st_ino == ino:
                        _remove_tree_same_dev_fd(sub_fd, dev)
                        os.close(sub_fd)
                        sub_fd = None
                        os.rmdir(base_name, dir_fd=parent_fd)
                        ok = True
        except Exception:
            ok = False
        if sub_fd is not None:
            try:
                os.close(sub_fd)
            except OSError:
                ok = False
        if parent_fd is not None:
            try:
                os.close(parent_fd)
            except OSError:
                ok = False
        try:
            os.close(fd)
        except OSError:
            return False
        return ok

    return (acquire, release)


def make_directories(
    *,
    store_parent=None,
    project=None,
    scratch_parent=None,
    private_parent=None,
    stage_name="stage",
    first_enrollment=False,
    check_history=None,
    stage_factory=None,
    fresh_name=_fresh_name,
    preflight_schema=_PREFLIGHT_SCHEMA,
):
    """Build a directories phase adapter from host-owned paths. Each launch, and each
    restart, gets new directories under the two parents, which the host makes once:
    owned by this user, mode 0700. They can be the same one. `fresh_name` is for tests.
    `preflight_schema` is the one preflight record this command takes: the full one, or
    the approval command's."""

    def adapter(context):
        if store_parent is None or project is None or scratch_parent is None or private_parent is None:
            return _refuse("prerequisite-unavailable")
        if type(preflight_schema) is not str or preflight_schema not in _PREFLIGHT_SCHEMAS:
            return _refuse("evidence-invalid")

        try:
            pf = context.published("preflight")
        except KeyError:
            return _refuse("evidence-invalid")
        if type(pf) is not dict or pf.get("schema") != preflight_schema:
            return _refuse("evidence-invalid")
        node_info = pf.get("node")
        if (
            type(node_info) is not dict
            or not _is_canonical_abs(node_info.get("path"))
            or not _is_digest(node_info.get("sha256"))
            or type(node_info.get("allowSelfOwned", False)) is not bool
        ):
            return _refuse("evidence-invalid")
        node_path = node_info["path"]
        node_sha256 = node_info["sha256"]
        allow_self_owned = node_info.get("allowSelfOwned", False)

        if (
            type(first_enrollment) is not bool
            or not _is_canonical_abs(store_parent)
            or not _is_canonical_abs(project)
            or not _is_canonical_abs(scratch_parent)
            or not _is_canonical_abs(private_parent)
            or not _safe_stage_name(stage_name)
        ):
            return _refuse("evidence-invalid")
        scratch_path = os.path.join(scratch_parent, fresh_name("s"))
        private_path = os.path.join(private_parent, fresh_name("p"))
        try:
            private_bytes = private_path.encode("utf-8")
        except UnicodeEncodeError:
            return _refuse("evidence-invalid")
        if len(private_bytes) > _PRIVATE_PATH_MAX_BYTES:
            return _refuse("evidence-invalid")
        history_root = os.path.join(store_parent, "history-v1")
        if (
            _overlaps(store_parent, project)
            or _overlaps(store_parent, scratch_path)
            or _overlaps(project, scratch_path)
            or _overlaps(private_path, store_parent)
            or _overlaps(private_path, project)
            or _overlaps(private_path, scratch_path)
            or _overlaps(private_path, history_root)
        ):
            return _refuse("evidence-invalid")
        if (
            _overlaps(node_path, store_parent)
            or _overlaps(node_path, project)
            or _overlaps(node_path, scratch_path)
            or _overlaps(node_path, private_path)
        ):
            return _refuse("evidence-invalid")

        # A restart is always a reopen; never allow first enrollment with a reopen proof.
        if first_enrollment and context.reopen_proof() is not None:
            return _refuse("evidence-invalid")

        # F3 early check before touching the filesystem for scratch or private profile.
        if scratch_path == "/mnt" or scratch_path.startswith("/mnt/"):
            return _refuse("prerequisite-unavailable")
        if private_path == "/mnt" or private_path.startswith("/mnt/"):
            return _refuse("prerequisite-unavailable")

        try:
            leftovers = _earlier_launches((scratch_parent, private_parent))
        except FileNotFoundError:
            return _refuse("prerequisite-unavailable")
        except ValueError:
            return _refuse("evidence-invalid")
        except OSError:
            return _refuse("step-failed")

        # Pin and record project identity for downstream phases.
        proj_fd = None
        try:
            proj_stat_before = os.lstat(project)
            if not stat.S_ISDIR(proj_stat_before.st_mode) or stat.S_ISLNK(proj_stat_before.st_mode):
                return _refuse("evidence-invalid")
            proj_fd = os.open(project, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            proj_stat = os.fstat(proj_fd)
            if (
                not stat.S_ISDIR(proj_stat.st_mode)
                or not os.path.samestat(proj_stat_before, proj_stat)
                or os.path.realpath(project) != project
            ):
                return _refuse("evidence-invalid")
            project_identity = {"dev": proj_stat.st_dev, "ino": proj_stat.st_ino}
        except FileNotFoundError:
            return _refuse("prerequisite-unavailable")
        except OSError:
            return _refuse("step-failed")
        finally:
            if proj_fd is not None:
                try:
                    os.close(proj_fd)
                except OSError:
                    pass

        if context.remaining() <= 0:
            return _refuse("deadline-exceeded")

        # Read-only durable history check before creating scratch or private profile.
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
                context,
                node_path,
                node_sha256,
                allow_self_owned,
                store_parent,
                project,
                scratch_path,
                private_path,
                history_root,
                first_enrollment,
            )
            if hist_err is not None:
                return _refuse(hist_err)

        # Acquire fresh private per-launch scratch and host-only private profile directories.
        def retain_directory(handle):
            os.close(handle[1])  # Leave the evidence in place.

        try:
            scratch_handle = context.own(*_make_private_dir_hooks(context, scratch_path, "scratch"),
                                         on_retain=retain_directory)
        except context.NotAcquired as err:
            return _refuse("prerequisite-unavailable" if str(err) == "prerequisite-unavailable" else "evidence-invalid")

        try:
            private_handle = context.own(*_make_private_dir_hooks(context, private_path, "private"),
                                         on_retain=retain_directory)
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
            workspace_stage = context.own(acquire_stage, release_stage, on_retain=release_stage)
        except context.NotAcquired:
            return _refuse("prerequisite-unavailable")

        # Confirm WorkspaceStage pinned the exact scratch descriptor we own, and privatePath was not swapped.
        owned_fd = scratch_handle[1]
        private_fd = private_handle[1]
        try:
            owned_stat = os.fstat(owned_fd)
            if not os.path.samestat(owned_stat, os.lstat(scratch_path)):
                return _refuse("evidence-invalid")
            if not os.path.samestat(os.fstat(private_fd), os.lstat(private_path)):
                return _refuse("evidence-invalid")
            identities = getattr(workspace_stage, "_identities", None)
            stage_root = getattr(workspace_stage, "scratch", None)
            if type(identities) is dict and stage_root in identities:
                if not os.path.samestat(owned_stat, os.fstat(identities[stage_root])):
                    return _refuse("evidence-invalid")
        except OSError:
            return _refuse("evidence-invalid")

        context.publish({
            "schema": SCHEMA,
            "storePlan": {
                "storeParent": store_parent,
                "project": project,
                "scratch": scratch_path,
                "agentHome": "fresh-tmpfs",
                "writableBinds": (scratch_path,),
            },
            "privatePath": private_path,
            "leftovers": leftovers,
            "projectIdentity": project_identity,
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
