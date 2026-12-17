import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createScratch, DirectoryRefusal, FILESYSTEM_TYPES } from "../lib/strict-directories.mjs";
import { captureStrictManifest } from "../lib/strict-capture.mjs";

const linux = { skip: process.platform !== "linux" };
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function refusal(code) {
  return (err) => err instanceof DirectoryRefusal && err.code === code;
}

function runPythonF3(label, script, ...args) {
  const env = process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {};
  const run = spawnSync("/usr/bin/python3", ["-I", "-c", script, repoRoot, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env,
    maxBuffer: 64 * 1024,
  });
  const detail = run.error?.message ?? (run.signal ? `signal ${run.signal}` : `${run.stdout}\n${run.stderr}`);
  assert.equal(run.status, 0, `${label}: ${detail}`);
}

test("staged capture matches Node v1 bytes and metadata at both admission checks", linux, (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "stage-v1-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, "source");
  fs.mkdirSync(source, { mode: 0o700 });
  // JS sorts supplementary characters before U+E000, unlike code-point order.
  const entries = [
    ["\uE000", "whole", "", 0o600],
    ["\u{10000}", "whole", "unicode \u03bb\n", 0o640],
    ["dir/a.js", "fenced", "// SKEL[1] fixture\r\nbody\r\n// /SKEL[1]\r\n", 0o700],
    ["dir.b", "whole", "raw\r\n", 0o600],
  ];
  fs.mkdirSync(path.join(source, "dir"), { mode: 0o700 });
  for (const [name, , data, mode] of entries) {
    fs.writeFileSync(path.join(source, name), data);
    fs.chmodSync(path.join(source, name), mode);
  }
  const fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  let version;
  try {
    version = captureStrictManifest(fd, entries.map(([path, mode]) => ({ path, mode }))).captureVersion;
  } finally { fs.closeSync(fd); }
  runPythonF3("independent v1 capture check", String.raw`
import json, os, runpy, shutil, sys
from pathlib import Path
from unittest.mock import patch
Stage = runpy.run_path(str(Path(sys.argv[1]) / 'lib/strict-launch-admission.py'))['WorkspaceStage']
root, version = Path(sys.argv[2]), sys.argv[3]
manifest = tuple(map(tuple, json.loads(sys.argv[4])))
before = set(os.listdir('/proc/self/fd'))
for fault in ('bytes', 'chmod', 'missing', 'extra-dir', 'extra-file', 'replace', 'link', 'alias', 'fifo', 'oversize', 'mount', 'dir-mode', 'bad-name'):
    dest = root / fault
    stage = Stage(root, dest)
    try:
        with patch.dict(Stage.prepare.__globals__, _scratch_mount=lambda *_: True):
            assert stage.prepare()
        shutil.copytree(root / 'source', dest)
        assert stage.materialized() and not stage.capture_ready()
        for bad in ((), manifest + manifest, manifest[:-1], (('../x', 'whole'),),
                    (('dir', 'whole'), *manifest), (*manifest, ('dir', 'whole')),
                    (*manifest[:2], ('dir/a.js', 'whole'), manifest[3])):
            assert not stage.bind_capture(bad, version)
        assert not stage.bind_capture(manifest, '0' * 64)
        assert stage.bind_capture(manifest, version) and stage.capture_ready()
        assert not stage.bind_capture(manifest, version)
        file = dest / 'dir/a.js'
        if fault == 'bytes':
            file.write_bytes(file.read_bytes().replace(b'body', b'edit'))
        elif fault == 'chmod':
            file.chmod(0o600)
        elif fault == 'missing':
            file.unlink()
        elif fault == 'dir-mode':
            file.parent.chmod(0o755)
        elif fault == 'bad-name':
            os.close(os.open(os.fsencode(dest) + b'/\xff', os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        elif fault == 'extra-dir':
            (dest / 'empty').mkdir(mode=0o700)
        elif fault == 'extra-file':
            (file.parent / 'extra').touch()
        elif fault == 'replace':
            shutil.copy2(file, dest / 'new')
            (dest / 'new').replace(file)
        elif fault == 'link':
            file.unlink()
            file.symlink_to(root / 'source/dir/a.js')
        elif fault == 'alias':
            os.link(file, root / 'alias-copy')
        elif fault == 'fifo':
            file.unlink()
            os.mkfifo(file)
        elif fault == 'oversize':
            with file.open('wb') as stream:
                stream.truncate(1024 * 1024 + 1)
        elif fault == 'mount':
            with patch.object(stage, '_mount', return_value=b'different'):
                assert not stage.capture_ready()
            assert stage.capture_ready()
            continue
        assert stage.ready() and not stage.capture_ready(), fault
    finally:
        stage.close()
    assert not stage.capture_ready()
dest = root / 'total'
guard = Stage(root, dest)
with patch.dict(Stage.prepare.__globals__, _scratch_mount=lambda *_: True):
    assert guard.prepare()
dest.mkdir(mode=0o700)
for i in range(9):
    with (dest / str(i)).open('wb') as stream:
        stream.truncate(1024 * 1024)
try:
    assert guard.materialized()
    try:
        guard._measure({str(i): 'whole' for i in range(9)})
    except ValueError:
        pass
    else:
        raise AssertionError('total capture limit ignored')
finally:
    guard.close()
assert set(os.listdir('/proc/self/fd')) == before
`, root, version, JSON.stringify(entries.map(([name, mode]) => [name, mode])));
});

test("staged capture refuses unsafe materialization at the first bind", linux, () => {
  runPythonF3("pre-bind controls", String.raw`
from contextlib import ExitStack
import hashlib, io, os, runpy, sys, tempfile
from pathlib import Path
from unittest.mock import patch
Stage = runpy.run_path(str(Path(sys.argv[1]) / 'lib/strict-launch-admission.py'))['WorkspaceStage']

# Match even an over-limit file's exact digest. A digest mismatch or a later
# comparison with recorded identities must never mask a missing bind guard.
def version(data):
    digest = hashlib.sha256()
    for atom in (b'skel-strict-capture-v1', b'1', b'dir/file', b'whole', b'384', data):
        digest.update(len(atom).to_bytes(8, 'big') + atom)
    return digest.hexdigest()

def exercise(root, fault):
    dest = root / fault
    stage = Stage(root, dest)
    with ExitStack() as resources:
        resources.callback(stage.close)
        with patch.dict(Stage.prepare.__globals__, _scratch_mount=lambda *_: True):
            assert stage.prepare()
        directory = dest / 'dir'
        dest.mkdir(mode=0o700)
        directory.mkdir(mode=0o700)
        file = directory / 'file'
        data = bytes(1024 * 1024 + int(fault == 'oversize')) if fault in ('limit', 'oversize') else b''
        if fault == 'fifo':
            os.mkfifo(file, 0o600)
        elif fault == 'alias':
            os.link(root / 'external', file)
        else:
            file.write_bytes(data)
        file.chmod(0o600)
        if fault == 'public-dir':
            directory.chmod(0o755)
        assert stage.materialized()
        measure = stage._measure

        # Change only the observation under test, inside the walk. Keep the
        # parent pin checks, file bytes and all other observations unchanged.
        def observe(tree):
            root_fd = stage._identities[dest]
            other = root.stat()
            fstat, stat, encode = os.fstat, os.stat, os.fsencode
            seen = 0
            def fd_info(fd):
                nonlocal seen
                result = fstat(fd)
                if (fd == root_fd if fault == 'root-after' else result.st_ino == inode):
                    seen += 1
                    if seen == (1 if fault == 'file-before' else 2):
                        return other
                return result
            def named_info(name, *args, **kwargs):
                if name == 'file' and kwargs.get('dir_fd') is not None:
                    return other
                return stat(name, *args, **kwargs)
            inode = file.stat().st_ino
            with ExitStack() as patches:
                if fault == 'owner':
                    patches.enter_context(patch.object(os, 'geteuid', return_value=os.geteuid() + 1))
                elif fault == 'encoding':
                    patches.enter_context(patch.object(os, 'fsencode', lambda n: b'other' if n == 'file' else encode(n)))
                elif fault in ('growth', 'growth-matching-digest'):
                    patches.enter_context(patch.object(os, 'fdopen', return_value=io.BytesIO(b'x')))
                elif fault == 'named-after':
                    patches.enter_context(patch.object(os, 'stat', named_info))
                elif fault in ('root-after', 'file-before', 'file-after'):
                    patches.enter_context(patch.object(os, 'fstat', fd_info))
                return measure(tree)

        with patch.object(stage, '_measure', observe):
            ok = fault in ('clean', 'limit')
            # On an empty file the first growth case needs the extra byte
            # read. The second approves that byte so only the length check
            # can detect the disagreement with the earlier stat.
            approved = b'x' if fault == 'growth-matching-digest' else data
            assert stage.bind_capture((('dir/file', 'whole'),), version(approved)) is ok, fault
        assert stage.capture_ready() is ok, fault

with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp).resolve()
    (root / 'external').write_bytes(b'')
    before = set(os.listdir('/proc/self/fd'))
    for fault in ('clean', 'limit', 'alias', 'fifo', 'public-dir', 'owner', 'oversize', 'encoding',
                  'growth', 'growth-matching-digest', 'file-before', 'file-after', 'named-after', 'root-after'):
        exercise(root, fault)
        assert set(os.listdir('/proc/self/fd')) == before, fault
`);
});

test("F3: createScratch refuses /mnt paths before stat, symlinked ancestors, and allows non-/mnt dirs named mnt", linux, (t) => {
  const lookup = t.mock.method(fs, "lstatSync", () => assert.fail("unexpected lstatSync on refused /mnt path"));
  for (const target of ["/mnt", "/mnt/", "/mnt/c", "/mnt/c/stage", "/mnt/wslg/distro/stage"]) {
    assert.throws(
      () => createScratch(target, { statfs: () => ({ type: FILESYSTEM_TYPES.ext }) }),
      refusal("workspace-mount-refused"),
      target,
    );
  }
  assert.throws(
    () => createScratch("/tmp/../mnt/c/stage", { statfs: () => ({ type: FILESYSTEM_TYPES.ext }) }),
    refusal("non-canonical-path"),
  );
  assert.equal(lookup.mock.callCount(), 0);
  lookup.mock.restore();

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "f3-scratch-")));
  fs.chmodSync(tmp, 0o700);
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const sym = path.join(tmp, "sym-mnt");
  fs.symlinkSync("/mnt", sym);
  assert.throws(
    () => createScratch(path.join(sym, "stage"), { statfs: () => ({ type: FILESYSTEM_TYPES.ext }) }),
    refusal("unsafe-ancestor"),
  );

  // Positive control: a directory named "mnt" under private temp root is allowed.
  const nestedParent = path.join(tmp, "mnt");
  fs.mkdirSync(nestedParent, { mode: 0o700 });
  const handle = createScratch(path.join(nestedParent, "stage"), {
    statfs: () => ({ type: FILESYSTEM_TYPES.ext }),
  });
  try {
    assert.equal(handle.path, path.join(nestedParent, "stage"));
  } finally {
    const removal = handle.remove({ writersStopped: true });
    assert.equal(removal.removed, true);
  }
});

test("F3: bwrap_argv refuses relative, /mnt, non-canonical, and symlinked stages", linux, () => {
  runPythonF3("bwrap_argv F3 guard", String.raw`
import os, pathlib, runpy, sys, tempfile
repo = pathlib.Path(sys.argv[1])
bwrap_argv = runpy.run_path(str(repo / 'test/live/strict-lifecycle-fault-probe.py'))['bwrap_argv']

with tempfile.TemporaryDirectory() as d:
    root = pathlib.Path(d).resolve()
    os.chmod(root, 0o700)
    valid = root / 'stage-ok'
    valid.mkdir(mode=0o700)
    sub = root / 'a'
    sub.mkdir(mode=0o700)
    sym = root / 'stage-sym'
    sym.symlink_to(valid, target_is_directory=True)
    non_canonical = pathlib.Path(str(root) + '/a/../stage-ok')

    for bad in (pathlib.Path('stage-rel'), pathlib.Path('/mnt'), pathlib.Path('/mnt/c/stage'), sym, non_canonical):
        try:
            bwrap_argv(bad)
        except RuntimeError as exc:
            assert str(exc) == 'workspace stage refused', (bad, exc)
        else:
            raise AssertionError(f'bwrap_argv unexpectedly accepted {bad}')

    argv = bwrap_argv(valid)
    idx = argv.index('--ro-bind')
    found = [argv[i + 1:i + 3] for i, tok in enumerate(argv) if tok == '--ro-bind']
    assert [str(valid), '/fixture-stage'] in found, found
`);
});

test("interactive launch and restart create a private tmpfs without touching a host home", linux, () => {
  runPythonF3("interactive home plan", String.raw`
import pathlib, runpy, sys, tempfile
live = pathlib.Path(sys.argv[1]) / "test/live"
build = runpy.run_path(str(live / "strict-lifecycle-fault-probe.py"))["bwrap_argv"]
with tempfile.TemporaryDirectory() as d:
    root = pathlib.Path(d).resolve()
    stage = root / "work"
    stage.mkdir()
    for attempt in range(2):
        if attempt:
            old = root / "work-home"
            old.mkdir()
            (old / "sentinel").write_bytes(b"host")
        args = build(stage, stop_mode="cooperative", desktop_filter=9,
                     interactive={"client": "/fixture/client", "node": "/fixture/node"})
        assert args.count("/home/agent") == 1
        index = args.index("/home/agent")
        assert args[index-7:index] == ["--dir", "/home", "--perms", "0700", "--size", "67108864", "--tmpfs"]
        assert "--bind" not in args and str(root / "work-home") not in args
        assert not any(a.startswith("/home/agent/") for a in args)
        assert args[-1] == "agent-capture-cooperative-desktop-policy-interactive"
        if attempt:
            assert (old / "sentinel").read_bytes() == b"host"
        else:
            assert list(root.iterdir()) == [stage]
`);
});

test("interactive home requires a unique writable tmpfs matching the open directory", linux, () => {
  runPythonF3("interactive home evidence", String.raw`
import pathlib, runpy, sys
helper = pathlib.Path(sys.argv[1]) / "test/live/strict-lifecycle-fault-helper.py"
matches = runpy.run_path(str(helper))["private_home_mount"]
info = b"pos:\t0\nmnt_id:\t42\n"
root = b"30 1 0:2 /newroot / rw - tmpfs tmpfs rw\n"
home = b"42 30 0:3 / /home/agent rw,nosuid,nodev,relatime - tmpfs tmpfs rw,size=65536k,mode=700\n"
other = b"44 30 0:4 / /tmp rw - tmpfs tmpfs rw\n"
rows = root + home + other
assert matches(info, rows, b"0:3")
assert matches(info, rows.replace(b"relatime", b"relatime unbindable"), b"0:3")
for invalid in (b"", b"mnt_id:\t420\n", info + info, b"mnt_id: 42 extra"):
    assert not matches(invalid, rows, b"0:3")
for bad in (b"", root, home, rows + b"invalid", rows + home, rows + other,
            root.replace(b"30 1", b"25 1") + rows,
            rows.replace(b",nosuid", b""), rows.replace(b",nodev", b""),
            rows.replace(b"relatime", b"relatime,ro"),
            rows.replace(b"relatime", b"relatime,suid"),
            rows.replace(b"relatime", b"relatime,dev"),
            rows.replace(b"relatime", b"relatime shared:3 master:12"),
            rows.replace(b"relatime", b"relatime shared:3"),
            rows.replace(b"relatime", b"relatime master:12"),
            rows.replace(b"relatime", b"relatime propagate_from:4"),
            rows.replace(b"relatime", b"relatime unbindable shared:3"),
            rows.replace(b"rw,size=", b"ro,rw,size="),
            rows.replace(b"rw,size=", b"size="),
            rows.replace(b"size=65536k,", b""),
            rows.replace(b"size=65536k", b"size=65536k,size=65536k"),
            rows.replace(b"size=65536k", b"size=655360k"),
            rows.replace(b"size=65536k", b"size=65536"),
            root + other.replace(b"/tmp ", b"/home ") + home,
            root + other.replace(b"/tmp ", b"/home/agent ") + home,
            root + home + other.replace(b"/tmp ", b"/home/agent/.cache "),
            rows.replace(b"0:4", b"0:3"), rows.replace(b"42 30", b"42 44"),
            rows.replace(b"0:3 / ", b"0:3 /host "),
            rows.replace(b"agent rw,", b"agent ro,"),
            rows.replace(b"- tmpfs", b"- ext4"), rows.replace(b" - ", b" + ")):
    assert not matches(info, bad, b"0:3"), bad
assert not matches(info, rows, b"0:4")
`);
});

test("interactive helper checks the home before forking and closes the descriptor on refusal", linux, () => {
  runPythonF3("early home check", String.raw`
import os, pathlib, runpy, sys, tempfile
from unittest.mock import patch
helper = pathlib.Path(sys.argv[1]) / "test/live/strict-lifecycle-fault-helper.py"
agent = runpy.run_path(str(helper))["agent"]
with tempfile.TemporaryDirectory() as d:
    root = pathlib.Path(d)
    def exercise(refuse, *, mounted=True):
        fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        with patch("os.open", return_value=fd) as opened, patch("os.fork", side_effect=RuntimeError("fork")) as fork, \
             patch.object(pathlib.Path, "read_bytes", autospec=True) as read:
            st = os.fstat(fd)
            device = f"{os.major(st.st_dev)}:{os.minor(st.st_dev)}"
            evidence = {
                pathlib.Path(f"/proc/self/fdinfo/{fd}"): b"mnt_id: 42\n",
                pathlib.Path("/proc/self/mountinfo"): (
                    b"30 1 0:0 / / rw - tmpfs tmpfs rw\n" +
                    f"42 30 {device} / /home/agent rw,nosuid,nodev - tmpfs tmpfs rw,size=65536k\n".encode()
                ) if mounted else b"",
            }
            read.side_effect = evidence.__getitem__
            try:
                agent(interactive=True)
            except SystemExit as exc:
                assert refuse and exc.code == 7
            except RuntimeError as exc:
                assert not refuse and str(exc) == "fork"
            else:
                raise AssertionError("unexpected continuation")
            opened.assert_called_once_with("/home/agent", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            assert fork.call_count == int(not refuse)
            try: os.fstat(fd)
            except OSError: pass
            else: raise AssertionError("home descriptor leaked")
    root.chmod(0o700)
    exercise(False)
    exercise(True, mounted=False)
    root.chmod(0o755)
    exercise(True)
    root.chmod(0o700)
    with patch("os.geteuid", return_value=os.geteuid() + 1):
        exercise(True)
    (root / ".prior-generation").write_bytes(b"prior")
    exercise(True)
`);
});

test("F3: CaptureLauncher.start_fill refuses an unready WorkspaceStage before spawning LEAF", linux, () => {
  runPythonF3("CaptureLauncher.start_fill F3 guard", String.raw`
import os, pathlib, runpy, sys, tempfile
from types import SimpleNamespace
from unittest.mock import Mock, patch

repo = pathlib.Path(sys.argv[1])
probe_mod = runpy.run_path(str(repo / 'test/live/strict-capture-admission-probe.py'))
WorkspaceStage = probe_mod['WorkspaceStage']
CaptureLauncher = probe_mod['CaptureLauncher']
policy = WorkspaceStage.prepare.__globals__

with tempfile.TemporaryDirectory() as d:
    root = pathlib.Path(d).resolve()
    os.chmod(root, 0o700)
    launcher = CaptureLauncher('/unused/node', root)

    # Case 1: un-prepared WorkspaceStage
    unprepared = WorkspaceStage(root, root / 'stage-unprepared')
    launcher.spawn = Mock(side_effect=AssertionError('spawned unready fill'))
    assert launcher.start_fill(SimpleNamespace(), unprepared) is None
    launcher.spawn.assert_not_called()

    # Case 2: prepared and materialized stage becomes non-private before start_fill
    stage = root / 'stage-chmod'
    guard = WorkspaceStage(root, stage)
    try:
        with patch.dict(policy, _scratch_mount=lambda *_: True):
            assert guard.prepare()
            stage.mkdir(mode=0o700)
            assert guard.materialized()
            stage.chmod(0o750)
            assert launcher.start_fill(SimpleNamespace(), guard) is None
            launcher.spawn.assert_not_called()
    finally:
        guard.close()

    # Positive control: ready WorkspaceStage invokes spawn once
    stage_ok = root / 'stage-ok'
    ready_guard = WorkspaceStage(root, stage_ok)
    try:
        with patch.dict(policy, _scratch_mount=lambda *_: True):
            assert ready_guard.prepare()
            stage_ok.mkdir(mode=0o700)
            assert ready_guard.materialized()
            assert launcher.start_fill(SimpleNamespace(), ready_guard) is None
            for name, data in [('context.txt', b'abc'), ('plan.js', b'// SKEL[1] fixture\ninitial\n// /SKEL[1]\n')]:
                (stage_ok / name).write_bytes(data)
                (stage_ok / name).chmod(0o600)
            assert ready_guard.bind_capture(probe_mod['MANIFEST'], '1e5d3f46661cbe5b0212de75c28803760219622897f1b231b5e81a5bfeeaa7b2')
            def fake_spawn(argv, pass_fds):
                os.write(pass_fds[0], b'{"context.txt":"ok"}')
                return SimpleNamespace(poll=lambda: None)
            launcher.spawn = Mock(side_effect=fake_spawn)
            res = launcher.start_fill(SimpleNamespace(), ready_guard)
            assert res == {'context.txt': 'ok'}
            assert launcher.spawn.call_count == 1
            (stage_ok / 'context.txt').write_bytes(b'xyz')
            assert launcher.start_fill(SimpleNamespace(), ready_guard) is None
            assert launcher.spawn.call_count == 1
    finally:
        for fill in launcher.fills:
            fill.lifetime.close()
        ready_guard.close()
`);
});

test("F3: WorkspaceStage enforces private modes, uid ownership, and samestat identity independently of readlink", linux, () => {
  runPythonF3("WorkspaceStage _current mode/uid/samestat", String.raw`
import os, pathlib, runpy, sys, tempfile
from unittest.mock import patch

repo = pathlib.Path(sys.argv[1])
mod = runpy.run_path(str(repo / 'lib/strict-launch-admission.py'))
WorkspaceStage = mod['WorkspaceStage']
policy = WorkspaceStage.prepare.__globals__

with tempfile.TemporaryDirectory() as d:
    root = pathlib.Path(d).resolve()
    os.chmod(root, 0o700)
    inter = root / 'inter'
    inter.mkdir(mode=0o700)
    parent = inter / 'parent'
    parent.mkdir(mode=0o700)
    stage = parent / 'stage'

    guard = WorkspaceStage(root, stage)
    try:
        with patch.dict(policy, _scratch_mount=lambda *_: True):
            assert guard.prepare()
            stage.mkdir(mode=0o700)
            assert guard.materialized()
            assert guard.ready()

            # Check non-private mode detection at every pinned level
            for target in (root, inter, parent, stage):
                target.chmod(0o750)
                assert not guard.ready(), target
                target.chmod(0o777)
                assert not guard.ready(), target
                target.chmod(0o700)
                assert guard.ready(), target

            # Check foreign st_uid refusal
            real_fstat = os.fstat
            with patch.object(policy['os'], 'fstat', side_effect=lambda fd: os.stat_result((real_fstat(fd)[0], real_fstat(fd)[1], real_fstat(fd)[2], real_fstat(fd)[3], os.geteuid() + 1, real_fstat(fd)[5], real_fstat(fd)[6], real_fstat(fd)[7], real_fstat(fd)[8], real_fstat(fd)[9]))):
                assert not guard.ready()
            assert guard.ready()

            # Isolate os.path.samestat by mocking os.readlink to still return str(directory)
            stage.rename(parent / 'stage-old')
            stage.mkdir(mode=0o700)
            orig_readlink = os.readlink
            fake_map = {f'/proc/self/fd/{fd}': str(p) for p, fd in guard._identities.items()}
            with patch.object(policy['os'], 'readlink', side_effect=lambda p: fake_map.get(p, orig_readlink(p))):
                assert not guard.ready(), 'samestat failed to catch replaced inode'
    finally:
        guard.close()
`);
});

test("F3: WorkspaceStage refuses pre-existing targets, mount-ID mismatches, and keeps import source distinct from scratch", linux, () => {
  runPythonF3("WorkspaceStage prepare/materialized/admit_capture negatives", String.raw`
import os, pathlib, runpy, sys, tempfile
from types import SimpleNamespace
from unittest.mock import Mock, patch

repo = pathlib.Path(sys.argv[1])
probe_mod = runpy.run_path(str(repo / 'test/live/strict-capture-admission-probe.py'))
LaunchAdmission = probe_mod['LaunchAdmission']
WorkspaceStage = probe_mod['WorkspaceStage']
CaptureLauncher = probe_mod['CaptureLauncher']
policy = WorkspaceStage.prepare.__globals__
state = {'phase': 'fill', 'revision': 0, 'reviewVersion': 'a' * 64, 'captureVersion': 'b' * 64, 'admissions': 'live'}

with tempfile.TemporaryDirectory() as d:
    base = pathlib.Path(d).resolve()
    os.chmod(base, 0o700)
    root = base / 'scratch'
    root.mkdir(mode=0o700)
    outside = base / 'approved-import'
    outside.mkdir(mode=0o700)
    inter = root / 'inter'
    inter.mkdir(mode=0o700)
    parent = inter / 'parent'
    parent.mkdir(mode=0o700)

    before_fds = set(os.listdir('/proc/self/fd'))

    # 0. /mnt workspace stage refused before touching the filesystem
    for mnt_root, mnt_stage in ((pathlib.Path('/mnt'), pathlib.Path('/mnt/stage')), (pathlib.Path('/mnt/c/ws'), pathlib.Path('/mnt/c/ws/stage'))):
        g_mnt = WorkspaceStage(mnt_root, mnt_stage)
        with patch.object(g_mnt, '_pin', side_effect=AssertionError('opened /mnt path')):
            assert not g_mnt.prepare()
    assert set(os.listdir('/proc/self/fd')) == before_fds

    # 1. Pre-existing directory, regular file, and dangling symlink at stage refuse prepare()
    existing_dir = parent / 'existing-dir'
    existing_dir.mkdir(mode=0o700)
    existing_file = parent / 'existing-file'
    existing_file.write_bytes(b'x')
    dangling = parent / 'dangling'
    dangling.symlink_to(parent / 'missing')

    with patch.dict(policy, _scratch_mount=lambda *_: True):
        for pre in (existing_dir, existing_file, dangling):
            g = WorkspaceStage(root, pre)
            assert not g.prepare(), pre
            assert set(os.listdir('/proc/self/fd')) == before_fds

    # 2. Intermediate / parent mount-ID mismatch refuses prepare() without leaking FDs
    stage_m1 = parent / 'stage-m1'
    g_m1 = WorkspaceStage(root, stage_m1)
    call_idx = {'n': 0}
    def mount_diff_parent(_fd):
        call_idx['n'] += 1
        return b'81' if call_idx['n'] == 1 else b'82'
    with patch.dict(policy, _scratch_mount=lambda *_: True), \
            patch.object(WorkspaceStage, '_mount', staticmethod(mount_diff_parent)):
        assert not g_m1.prepare()
    assert set(os.listdir('/proc/self/fd')) == before_fds

    # 3. Materialized mount-ID mismatch refuses materialized() without leaking FDs
    stage_m2 = parent / 'stage-m2'
    g_m2 = WorkspaceStage(root, stage_m2)
    def mount_diff_stage(fd):
        return b'82' if g_m2.path in g_m2._identities and g_m2._identities[g_m2.path] == fd else b'81'
    with patch.dict(policy, _scratch_mount=lambda *_: True), \
            patch.object(WorkspaceStage, '_mount', staticmethod(mount_diff_stage)):
        assert g_m2.prepare()
        stage_m2.mkdir(mode=0o700)
        assert not g_m2.materialized()
    assert set(os.listdir('/proc/self/fd')) == before_fds

    # 4. Symlink created at stage during materialization refuses materialized()
    stage_sym = parent / 'stage-sym'
    g_sym = WorkspaceStage(root, stage_sym)
    with patch.dict(policy, _scratch_mount=lambda *_: True):
        assert g_sym.prepare()
        stage_sym.symlink_to(existing_dir)
        assert not g_sym.materialized()
    assert set(os.listdir('/proc/self/fd')) == before_fds

    # 5. Distinct approved-import source outside scratch: /mnt stage refused without spawning worker, scratch stage succeeds
    selected = SimpleNamespace(directory=outside / 'history', expected=state, identity='selected')
    generation = SimpleNamespace(enrollment=selected, reconcile_history=lambda candidate: candidate is selected)
    with patch.dict(policy, _scratch_mount=lambda *_: True):
        for bad_stage in (pathlib.Path('/mnt/c/stage'), existing_dir):
            launcher = CaptureLauncher('/unused/node', root)
            launcher.current = generation
            launcher.admission = LaunchAdmission(generation, state, lambda _: True)
            launcher.spawn = Mock(side_effect=AssertionError('spawned on refused stage'))
            report = SimpleNamespace(origin=generation, state=state, sequence=0)
            assert launcher.admit_capture(selected, report, bad_stage) is None
            launcher.spawn.assert_not_called()

    good_stage = parent / 'stage-good'
    state['captureVersion'] = '1e5d3f46661cbe5b0212de75c28803760219622897f1b231b5e81a5bfeeaa7b2'
    launcher = CaptureLauncher('/unused/node', root)
    launcher.current = generation
    launcher.admission = LaunchAdmission(generation, state, lambda _: True)
    report = SimpleNamespace(origin=generation, state=state, sequence=0)
    def ok_spawn(argv, pass_fds=()):
        if len(argv) >= 3 and argv[2] == 'materialize-approved':
            assert argv[3] == outside / 'history'
            argv[5].mkdir(mode=0o700)
            for name, data in [('context.txt', b'abc'), ('plan.js', b'// SKEL[1] fixture\ninitial\n// /SKEL[1]\n')]:
                (argv[5] / name).write_bytes(data)
                (argv[5] / name).chmod(0o600)
            return SimpleNamespace(wait=lambda timeout: 0)
        os.write(pass_fds[0], b'{"context.txt":"ok"}')
        return SimpleNamespace(poll=lambda: None)
    launcher.spawn = Mock(side_effect=ok_spawn)
    try:
        with patch.dict(policy, _scratch_mount=lambda *_: True):
            assert launcher.admit_capture(selected, report, good_stage) == {'context.txt': 'ok'}
        assert launcher.spawn.call_count == 2
    finally:
        for fill in launcher.fills:
            fill.lifetime.close()
    assert set(os.listdir('/proc/self/fd')) == before_fds
`);
});
