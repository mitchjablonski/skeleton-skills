"""Deterministic checks for the launcher admission boundary."""
from contextlib import ExitStack, redirect_stderr, redirect_stdout
import json
from io import StringIO
from pathlib import Path
import os
import runpy
import socket
import subprocess
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

LIB = Path(__file__).resolve().parents[2] / 'lib'
LaunchAdmission = runpy.run_path(str(LIB / 'strict-launch-admission.py'))['LaunchAdmission']
binding = runpy.run_path(str(Path(__file__).with_name('strict-launcher-binding-probe.py')))
read_json = binding['read_json']
ReportTimeout = binding['ReportTimeout']
# Loading this probe imports the full live admission-probe chain, so top-level module execution in those probes must stay side-effect free for the default suite.
admission = runpy.run_path(str(Path(__file__).with_name('strict-namespace-admission-probe.py')))
NamespaceLauncher = admission['NamespaceLauncher']
AdmissionReportTimeout = admission['ReportTimeout']
TerminalReadFailure = admission['terminal_host']['TerminalReadFailure']
UNAVAILABLE = admission['capture']['UNAVAILABLE']
state = {'phase': 'fill', 'revision': 1, 'reviewVersion': 'a' * 64,
         'captureVersion': 'b' * 64, 'admissions': 'live'}
enrollment = object()
generation = SimpleNamespace(enrollment=enrollment, reconcile_history=lambda candidate: candidate is enrollment)
report = SimpleNamespace(origin=generation, sequence=0, state=state.copy())
events = []


def materialize(review, capture):
    assert (review, capture) == ('a' * 64, 'b' * 64)
    events.append('materialize')
    return True


def start(owner):
    assert owner is generation
    events.append('start')
    return 'started'


def check_short_status():
    read_status = admission['terminal_host']['read_console_status']
    owner = SimpleNamespace(started_at=time.monotonic(),
                            process=SimpleNamespace(pid=42, poll=lambda: None))
    line = b"The service's state is unknown right now (no answer, or a malformed one).\r\n"
    for chunks, code in (
        ([line], 'terminal-state-unavailable'),
        ([line[:4], line[4:]], 'terminal-state-unavailable'),
        ([b'x' * len(line)], 'terminal-response-timeout'),
        ([line[:-1]], 'terminal-response-timeout'),
    ):
        waits = Mock(side_effect=[([10], [], [])] * len(chunks) + [([], [], [])])
        io = SimpleNamespace(pidfd_open=Mock(return_value=11), close=Mock(),
                             write=Mock(), read=Mock(side_effect=chunks))
        with patch.dict(read_status.__globals__, select=SimpleNamespace(select=waits), os=io):
            try:
                read_status(10, state, terminal=owner, phase='initial-status')
            except TerminalReadFailure as error:
                assert str(error) == code and error.phase == 'initial-status'
                assert error.read_progress['terminalBytesRead'] == sum(map(len, chunks))
                assert io.read.call_count == len(chunks)
                assert waits.call_count == len(chunks) + int(code == 'terminal-response-timeout')
                io.write.assert_called_once_with(10, b'status\r')
                io.close.assert_called_once_with(11)
            else:
                raise AssertionError('unexpected status success')

    # The same bytes in an ordinary read must remain ordinary terminal text.
    expect = admission['terminal_host']['expect_terminal']
    for received in (line, b'X' + line[1:]):
        io = SimpleNamespace(pidfd_open=Mock(return_value=11), close=Mock(), read=Mock(return_value=received))
        with patch.dict(expect.__globals__, select=SimpleNamespace(select=lambda *_: ([10], [], [])), os=io):
            try:
                expect(10, line, terminal=owner, phase='banner')
            except TerminalReadFailure as error:
                assert received != line and str(error) == 'terminal-response-invalid' and error.phase == 'banner'
            else:
                assert received == line, 'accepted different bytes of the same length'
            io.read.assert_called_once_with(10, len(line))
            io.close.assert_called_once_with(11)


def check_finalization_exit():
    """Exercise the real argument and error handling without running a namespace."""
    main, timeout = admission['main'], admission['FinalizationReportTimeout']
    args = ['probe', '--node', '/node', '--node-sha256', 'a' * 64, '--bwrap-sha256', 'b' * 64,
            '--protected-launcher', '--protected-finalization', '--runtime-receipt', 'fixture',
            '--terminal-worker-sha256', 'c' * 64]
    progress = dict(workerAgeMs=6500, workerExitStatus=None, reportReadMs=6250,
                    reportBudgetMs=6000, reportBytesRead=13, reportEof=False)
    for cleanup_failed in (False, True):
        error = timeout('verify-finalization-receipt', progress)
        if cleanup_failed:
            error.cleanup_error = RuntimeError('cleanup unproven')
        exercise = Mock(side_effect=error)
        out, err = StringIO(), StringIO()
        with tempfile.TemporaryDirectory() as directory:
            scratch = Path(directory).resolve() / 'retained'
            scratch.mkdir()
            (scratch / 'evidence').write_text('private')
            pins = SimpleNamespace(run_path=lambda _: {'validate_pin': lambda path, *_: (path, None, None)})
            with patch.object(sys, 'argv', args), redirect_stdout(out), redirect_stderr(err), \
                    patch.dict(main.__globals__, runpy=pins, exercise=exercise,
                               read_runtime_selection=Mock(), runtime_check=Mock(),
                               tempfile=SimpleNamespace(mkdtemp=lambda **_: str(scratch))):
                try:
                    main()
                except SystemExit as exit_status:
                    assert not cleanup_failed and exit_status.code == 1
                    assert json.loads(out.getvalue()) == dict(
                        ok=False, strictState='unverified', case='graceful-finalization',
                        code='finalization-report-timeout', phase=error.role, **progress)
                except timeout as raised:
                    assert cleanup_failed and raised is error and not out.getvalue()
                else:
                    raise AssertionError('timeout returned successfully')
            assert exercise.call_count == 1
            assert err.getvalue() == f'Fixture refused. Retained scratch at {scratch}\n'
            assert (scratch / 'evidence').read_text() == 'private'


def check_finalization_timeout():
    worker = NamespaceLauncher.finalization_worker
    selected = SimpleNamespace(enrollment=SimpleNamespace(directory='dir', identity='id'))
    def frame(stage, elapsed):
        return bytes([stage]) + elapsed.to_bytes(4, 'big')
    first = frame(1, 20)
    stages = ('completion', 'output', 'record', 'begin', 'recover', 'resolve', 'readback', 'report')
    complete = b''.join(frame(i, i * 20) for i in range(1, 9))
    for status, eof, data, entered in (
        (None, False, b'', {}),
        (0, True, first + frame(2, 500), {'completion': 20, 'output': 500}),
        (None, False, complete, {name: i * 20 for i, name in enumerate(stages, 1)}),
        (None, False, complete + frame(9, 200), {}),
        (None, False, first + first, {}),
        (None, False, first + frame(2, 19), {}),
        (None, False, first + frame(3, 50), {}),
        (None, False, first[:-1], {}),
        (None, False, b'private' * 10, {}),
    ):
        child = Mock()
        child.poll.return_value = status
        def spawn(argv, fds):
            assert len(fds) == 2 and argv[-2:] == list(map(str, fds))
            assert not os.get_blocking(fds[-1])
            os.write(fds[-1], data)
            return child
        host = SimpleNamespace(node='node', spawn=Mock(side_effect=spawn))
        reader = Mock(side_effect=AdmissionReportTimeout('private', bytes_read=13, eof=eof))
        clock = Mock(side_effect=[1.0, 1.25, 7.5])
        with patch.dict(worker.__globals__, time=SimpleNamespace(monotonic=clock)), \
                patch.dict(admission['capture'], read_json=reader):
            try:
                worker(host, selected, 'verify-finalization-receipt', 'private')
            except admission['FinalizationReportTimeout'] as error:
                assert str(error) == 'finalization-report-timeout'
                assert error.role == 'verify-finalization-receipt'
                expected = dict(workerAgeMs=6500, workerExitStatus=status, reportReadMs=6250,
                                reportBudgetMs=6000, reportBytesRead=13, reportEof=eof)
                if entered:
                    expected['publicationStageEnteredMs'] = entered
                assert error.progress == expected, error.progress
                assert reader.call_count == 1 and host.spawn.call_count == 1
                assert child.kill.call_count == child.wait.call_count == int(status is None)
            else:
                raise AssertionError('unexpected worker success')
        for fd in host.spawn.call_args.args[1]:
            assert not os.path.exists(f'/proc/self/fd/{fd}')


def check_report_deadline():
    reader = SimpleNamespace(fileno=lambda: 10)
    ready = SimpleNamespace(select=lambda *_: ([reader], [], []))
    for ticks, chunks, expected, reads in (
        ((0, .1, .2, .3, .4, .5), (b'{"phase":"fill"}', b''), {'phase': 'fill'}, 2),
        ((0, .1, 1), (b'{"phase":"fill"}', b''), None, 0),
        ((0, .1, .2, 1), (b'{"phase":"fill"}', b''), None, 1),
        ((0, .1, .2, .3, .4, 1), (b'{"phase":"fill"}', b''), None, 2),
    ):
        timer = SimpleNamespace(monotonic=Mock(side_effect=ticks))
        read = Mock(side_effect=chunks)
        with patch.dict(read_json.__globals__, time=timer, select=ready, os=SimpleNamespace(read=read)):
            try:
                result = read_json(reader, timeout=1)
            except ReportTimeout as error:
                assert type(error) is ReportTimeout
                assert str(error) == 'missing report EOF'
                assert error.bytes_read == (len(chunks[0]) if reads else 0)
                assert error.eof is (reads == 2)
                result = None
        assert result == expected
        assert read.call_count == reads


def check_listener_deadline():
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as cleanup:
        launcher = NamespaceLauncher('node', Path(tmp), lambda *_: True, protected=True)
        selected = SimpleNamespace(expected=state.copy(), directory=Path(tmp), identity='test')
        launcher.current = SimpleNamespace(enrollment=selected)
        for phase, status in (('initial', None), ('replacement', 23)):
            child = Mock()
            child.poll.return_value = status
            launcher.spawn = Mock(return_value=child)
            timer = SimpleNamespace(monotonic=Mock(side_effect=[1, 1.25, 7.75]))
            reader = Mock(side_effect=AdmissionReportTimeout('private', bytes_read=9))
            with patch.dict(launcher.stage_listener.__globals__, time=timer), \
                    patch.dict(admission['capture'], read_json=reader):
                launcher.stage_listener(selected)
            cleanup.callback(launcher.listener_scopes[-1].lifeline.close)
            assert reader.call_args.kwargs == {'timeout': 6}
            child.poll.assert_called_once_with()
            child.poll.return_value = 0  # Status at refusal must survive later cleanup.
            try:
                launcher.require_listener(launcher.current, phase=phase)
            except admission['ListenerReadinessTimeout'] as error:
                assert str(error) == 'listener-readiness-report-timeout'
                assert error.phase == phase
                assert error.progress == {
                    'listenerScopeAgeMs': 6750, 'listenerScopeExitStatus': status,
                    'listenerReadMs': 6500, 'listenerBudgetMs': 6000,
                    'listenerBytesRead': 9, 'listenerEof': False,
                }
            else:
                raise AssertionError('missing listener refusal')
        with patch.dict(admission['capture'], read_json=Mock(side_effect=RuntimeError('missing report EOF'))):
            launcher.stage_listener(selected)
        cleanup.callback(launcher.listener_scopes[-1].lifeline.close)
        assert launcher.listener_timeout is None
        assert launcher.listener_refusal == 'listener-readiness-report-invalid'


def check_authority_precedes_console():
    selected = binding['Enrollment'](Path('/unused'), 'selected', state)
    grace, reap_timeout = binding['AUTHORITY_EXIT_GRACE'], binding['TIMEOUT']
    ready, invalid = b'{"kind":"authority-ready"}', 'authority-readiness-invalid'
    for payload, exit_status, waits, kills, error, status in (
        (ready, None, (), 0, None, None),
        (ready, 0, (), 0, invalid, 0),
        (b'', None, ((grace, 23),), 0, invalid, 23),
        (b'{"kind":"wrong"}', None, ((grace, None), (reap_timeout, -9)), 1, invalid, -9),
        (b'{', None, ((grace, None), (reap_timeout, -9)), 1, invalid, -9),
        (None, None, ((reap_timeout, -9),), 1, 'authority-readiness-timeout', -9),
        (None, None, ((reap_timeout, None),), 1, 'authority-readiness-cleanup-unproven', None),
    ):
        order = []
        pending_waits = list(waits)

        def wait(*, timeout):
            expected, result = pending_waits.pop(0)
            assert timeout == expected
            if result is None:
                raise subprocess.TimeoutExpired('authority', timeout)
            return result

        child = SimpleNamespace(poll=lambda: exit_status, wait=wait, kill=Mock())
        launcher = binding['Launcher']('node', selected.directory)
        readiness_pipe = None

        def spawn(command, fds):
            nonlocal readiness_pipe
            if command[2] == 'managed-authority':
                assert len(fds) == 2 and int(command[-1]) == fds[-1]
                readiness_pipe = os.readlink(f'/proc/self/fd/{fds[-1]}')
                if payload is not None:
                    os.write(fds[-1], payload)
                order.append('authority')
            else:
                assert command[2] == 'restart-console'
                assert all(os.readlink(f'/proc/self/fd/{fd}') != readiness_pipe for fd in fds)
                order.append('console')
            return child

        def observe(reader):
            assert order == ['authority']
            assert os.readlink(f'/proc/self/fd/{reader.fileno()}') == readiness_pipe
            order.append('observed')
            if payload is None:
                raise ReportTimeout('missing report EOF')
            return read_json(reader)

        launcher.spawn = spawn
        with patch.dict(binding['Launcher'].stage.__globals__, read_json=observe):
            start = lambda: launcher.stage(selected, approved=True, require_authority_ready=True)
            if error is None:
                start().close_reports()
                assert order == ['authority', 'observed', 'console']
            else:
                failure = expect_runtime_error(start, error)
                assert type(failure) is binding['AuthorityReadinessFailure'] and failure.status == status
                assert order == ['authority', 'observed'] and launcher.current is None
            assert child.kill.call_count == kills and not pending_waits


def expect_runtime_error(action, message):
    try:
        action()
    except RuntimeError as error:
        assert str(error) == message
        return error
    raise AssertionError(f'expected RuntimeError({message!r})')


def check_callback_failures():
    report1 = SimpleNamespace(origin=generation, sequence=1, state=state.copy())

    for bad_result in (False, None, 1):
        events.clear()
        gate = LaunchAdmission(generation, state, lambda _: True)

        def bad_materialize(review, capture, value=bad_result):
            assert (review, capture) == ('a' * 64, 'b' * 64)
            events.append(('materialize', value))
            return value

        assert gate.admit(enrollment, report, 0, bad_materialize, start) is None
        assert events == [('materialize', bad_result)]
        assert gate.admit(enrollment, report, 0, materialize, start) is None
        assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
        assert events == [('materialize', bad_result), 'materialize', 'start']

    events.clear()
    gate = LaunchAdmission(generation, state, lambda _: True)

    def failing_materialize(review, capture):
        assert (review, capture) == ('a' * 64, 'b' * 64)
        events.append('materialize-raise')
        raise RuntimeError('materialize-failed')

    expect_runtime_error(lambda: gate.admit(enrollment, report, 0, failing_materialize, start),
                         'materialize-failed')
    assert events == ['materialize-raise']
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
    assert events == ['materialize-raise', 'materialize', 'start']

    events.clear()
    gate = LaunchAdmission(generation, state, lambda _: True)

    def failing_start(owner):
        assert owner is generation
        events.append('start-raise')
        raise RuntimeError('start-failed')

    expect_runtime_error(lambda: gate.admit(enrollment, report, 0, materialize, failing_start),
                         'start-failed')
    assert events == ['materialize', 'start-raise']
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
    assert events == ['materialize', 'start-raise', 'materialize', 'start']

    for peer_outcome in (False, 1):
        events.clear()
        outcomes = iter((peer_outcome, True, True))
        gate = LaunchAdmission(generation, state, lambda _: next(outcomes))
        assert gate.admit(enrollment, report, 0, materialize, start) is None
        assert events == []
        assert gate.admit(enrollment, report, 0, materialize, start) is None
        assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
        assert events == ['materialize', 'start']

    events.clear()
    raise_first = {'fail': True}

    def flaky_peers(_):
        if raise_first['fail']:
            raise_first['fail'] = False
            raise RuntimeError('peers-failed')
        return True

    gate = LaunchAdmission(generation, state, flaky_peers)
    expect_runtime_error(lambda: gate.admit(enrollment, report, 0, materialize, start),
                         'peers-failed')
    assert events == []
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
    assert events == ['materialize', 'start']


def check_presequence_and_invalid_expected():
    events.clear()
    allow_peers = {'ok': False}

    def guarded_peers(_):
        if not allow_peers['ok']:
            raise AssertionError('peers_live should not run')
        return True

    gate = LaunchAdmission(generation, state, guarded_peers)
    false_report = SimpleNamespace(origin=generation, sequence=False, state=state.copy())
    bool_report = SimpleNamespace(origin=generation, sequence=True, state=state.copy())
    report1 = SimpleNamespace(origin=generation, sequence=1, state=state.copy())

    assert gate.admit(enrollment, false_report, False, materialize, start) is None
    assert gate.admit(enrollment, report, False, materialize, start) is None
    assert gate.admit(enrollment, false_report, 0, materialize, start) is None
    assert gate.admit(enrollment, report1, 0, materialize, start) is None
    assert gate.admit(enrollment, report1, 1, materialize, start) is None
    assert events == []
    allow_peers['ok'] = True
    assert gate.admit(enrollment, report, 0, materialize, start) == 'started'
    assert events == ['materialize', 'start']
    events.clear()

    allow_peers['ok'] = False
    assert gate.admit(enrollment, bool_report, True, materialize, start) is None
    assert gate.admit(enrollment, report1, True, materialize, start) is None
    assert gate.admit(enrollment, bool_report, 1, materialize, start) is None
    assert events == []
    allow_peers['ok'] = True
    assert gate.admit(enrollment, report1, 1, materialize, start) == 'started'
    assert events == ['materialize', 'start']

    events.clear()
    allow_peers['ok'] = False
    gate = LaunchAdmission(generation, {**state, 'admissions': 'revoked'}, guarded_peers)
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert events == []


def check_workspace_stage():
    # Exercise the actual admission callback path without a client or namespace.
    capture = admission['capture']
    stage_type = capture['WorkspaceStage']
    policy = stage_type.prepare.__globals__
    mount = policy['_scratch_mount']
    row = b'81 70 8:1 / / rw - ext4 /dev/root rw\n'
    for fs in (b'ext4', b'tmpfs', b'xfs', b'btrfs'):
        assert mount(b'81', row.replace(b'ext4', fs))
    for bad in (b'', row + row, row.replace(b'81 ', b'811 '), row.replace(b'ext4', b'9p')):
        assert not mount(b'81', bad)

    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory).resolve()
        for first in (Path('/mnt'), Path('/mnt/c/project')):
            guard = stage_type(first, first / 'stage-first')
            with patch.object(guard, '_pin', side_effect=AssertionError('opened mounted workspace')):
                assert not guard.prepare()
        owned = root / 'mnt-notes'
        owned.mkdir(mode=0o700)
        alias = root / 'alias'
        alias.symlink_to(owned, target_is_directory=True)
        argv = admission['lifecycle']['bwrap_argv']
        assert str(owned) in argv(owned)
        for bad in (Path('/mnt'), Path('/mnt/c/project'), Path('relative'), alias):
            try:
                argv(bad)
            except RuntimeError as exc:
                assert str(exc) == 'workspace stage refused'
            else:
                raise AssertionError('invalid workspace bound')
        leaf = capture['CaptureLauncher']('/unused/node', root)
        with patch.object(os, 'pipe', side_effect=AssertionError('allocated fill pipes')):
            assert leaf.start_fill(None, stage_type(root, owned)) is None
        for bad in (root.parent / 'stage-first', alias / 'stage-first', root / '..' / 'stage-first'):
            guard = stage_type(root, bad)
            try:
                with patch.dict(policy, _scratch_mount=lambda *_: True):
                    assert not guard.prepare()
            finally:
                guard.close()

        # Pin the parent and new stage mount checks independently, without mounts.
        with patch.dict(policy, _scratch_mount=lambda *_: True):
            stage = owned / 'changed-mount'
            guard = stage_type(root, stage)
            with patch.object(guard, '_mount', side_effect=[b'1', b'2']):
                assert not guard.prepare(), 'different parent mount accepted'
            with patch.object(guard, '_mount', side_effect=[b'1', b'1', b'2']):
                assert guard.prepare()
                stage.mkdir(mode=0o700)
                assert not guard.materialized(), 'different stage mount accepted'
                assert not guard.ready()

        # A private immediate parent must not hide an unsafe intermediate.
        nested = owned / 'nested'
        nested.mkdir(mode=0o700)
        stage = nested / 'stage'
        guard = stage_type(root, stage)
        with patch.dict(policy, _scratch_mount=lambda *_: True):
            owned.chmod(0o755)
            before = set(os.listdir('/proc/self/fd'))
            assert not guard.prepare()
            assert set(os.listdir('/proc/self/fd')) == before
            assert not guard.materialized()
            owned.chmod(0o700)
            assert guard.prepare()
            assert not guard.materialized()  # stage has not been created
            assert set(os.listdir('/proc/self/fd')) == before
            assert guard.prepare()
            stage.mkdir(mode=0o700)
            assert guard.materialized()
            owned.chmod(0o755)
            assert not guard.ready()
            guard.close()
            assert set(os.listdir('/proc/self/fd')) == before
            owned.chmod(0o700)

        # Node captureStrictManifest v1 for the exact two files below.
        staged = dict(state, captureVersion='1e5d3f46661cbe5b0212de75c28803760219622897f1b231b5e81a5bfeeaa7b2')
        for fault in ('unavailable', 'outside', 'changed', 'bad-copy', 'late-write', 'argv-write', 'ok'):
            stage = owned / ('stage-' + fault)
            selected = SimpleNamespace(directory=owned / 'history', expected=staged, identity='selected')
            generation = SimpleNamespace(enrollment=selected, reconcile_history=lambda candidate: candidate is selected)
            report = SimpleNamespace(origin=generation, state=staged, sequence=0)
            launcher = NamespaceLauncher('/unused/node', root, None)
            launcher.current = generation
            launcher.peers_live = lambda _: True
            launcher.listener_ready = lambda _: True
            launcher.admission = LaunchAdmission(generation, staged, launcher.peers_live)

            def seed(command):
                assert command[2] == 'materialize-approved' and command[5] == stage
                stage.mkdir(mode=0o700)
                for name, data in [('context.txt', b'abc'), ('plan.js', b'// SKEL[1] fixture\ninitial\n// /SKEL[1]\n')]:
                    (stage / name).write_bytes(data)
                    (stage / name).chmod(0o600)
                if fault == 'bad-copy':
                    (stage / 'context.txt').write_bytes(b'xyz')
                return SimpleNamespace(wait=lambda timeout: 0)

            def verify_runtime():
                assert fault != 'bad-copy', 'unverified stage reached runtime checks'
                if fault == 'late-write':
                    (stage / 'context.txt').write_bytes(b'xyz')
                if fault == 'changed':
                    stage.rename(stage.with_suffix('.old'))
                    stage.mkdir(mode=0o700)

            launcher.spawn = Mock(side_effect=seed)
            launcher.check_runtime = verify_runtime
            def last_check(*args, stage_check, **kwargs):
                if fault == 'argv-write':
                    (stage / 'context.txt').write_bytes(b'xyz')
                if not stage_check():
                    raise RuntimeError('workspace stage changed')
                return {'process': object(), 'digests': 'started'}

            launch = Mock(side_effect=last_check)
            launcher.supervisor = Mock()
            destination = root.parent / stage.name if fault == 'outside' else stage
            with patch.dict(policy, _scratch_mount=lambda *_: fault != 'unavailable'), \
                    patch.dict(admission['lifecycle'], start_namespace=launch, alive_at_fault=Mock()):
                if fault == 'argv-write':
                    expect_runtime_error(lambda: launcher.admit_capture(selected, report, destination),
                                         'workspace stage changed')
                    launcher.supervisor.own.assert_not_called()
                    result = None
                else:
                    result = launcher.admit_capture(selected, report, destination)
            assert launcher.spawn.call_count == int(fault not in ('outside', 'unavailable')), fault
            assert launch.call_count == int(fault in ('ok', 'argv-write')), fault
            assert result == ('started' if fault == 'ok' else None), fault
            if fault == 'ok':
                assert not launch.call_args.kwargs['stage_check'](), 'stage pins survived admission'
            # Even a rejected destination consumes this generation's report.
            forbidden = Mock(side_effect=AssertionError('report reused'))
            assert launcher.admission.admit(selected, report, 0, forbidden, forbidden) is None

        # The last check must run after the argument list is assembled.
        start_ns = admission['lifecycle']['start_namespace']
        runner = SimpleNamespace(fd=os.close, launch=Mock(side_effect=AssertionError('launched')))
        arguments = Mock(return_value=['unused'])
        with patch.dict(start_ns.__globals__, boot_ticks=lambda: 123, host_boot_id=lambda: 'boot',
                        bwrap_argv=arguments):
            try:
                start_ns(runner, 'fixture', stage=stage, stage_check=lambda: not arguments.called)
            except RuntimeError as exc:
                assert str(exc) == 'workspace stage changed'
            else:
                raise AssertionError('missing final workspace check')
        arguments.assert_called_once()
        runner.launch.assert_not_called()


def check_history_reconciliation():
    stage = binding['stage_generation']
    forbidden = Mock(side_effect=AssertionError('unsettled history reached a peer or workspace'))
    for outcome in (False, None, 1, 'history-checked', 'history-refused', TimeoutError(), KeyboardInterrupt()):
        def reconcile(candidate):
            assert candidate is enrollment
            if isinstance(outcome, BaseException):
                raise outcome
            return outcome

        # No descriptors or peers before independent reconciliation, even
        # for a brand new host with an empty local ledger.
        with patch.object(stage.__globals__['socket'], 'socketpair', forbidden):
            try:
                stage(enrollment, forbidden, forbidden, reconcile_history=reconcile)
            except (TimeoutError, KeyboardInterrupt) as exc:
                assert exc is outcome
            except RuntimeError as exc:
                assert str(exc) == 'store-outcome-unknown' and not isinstance(outcome, BaseException)
            else:
                raise AssertionError('unsettled history staged')

        for sequence in (0, 1):
            seen = []

            def observe(candidate):
                seen.append(candidate)
                return True if len(seen) <= sequence else reconcile(candidate)

            owner = SimpleNamespace(enrollment=enrollment, reconcile_history=observe)
            gate = LaunchAdmission(owner, state, lambda _: True)
            current = SimpleNamespace(origin=owner, sequence=0, state=state.copy())
            if sequence:
                assert gate.admit(enrollment, current, 0, lambda *_: True, lambda _: 'first') == 'first'
                current.sequence = 1
            try:
                assert gate.admit(enrollment, current, sequence, forbidden, forbidden) is None
                assert not isinstance(outcome, BaseException)
            except (TimeoutError, KeyboardInterrupt) as exc:
                assert exc is outcome
            assert not gate.bound_to(owner)
            current.sequence += 1
            assert gate.admit(enrollment, current, current.sequence, forbidden, forbidden) is None
            assert seen == [enrollment] * (sequence + 1)

    for fault in ('changed-before', 'changed-during', 'invalidated'):
        def change(candidate):
            assert candidate is enrollment and fault != 'changed-before'
            if fault == 'invalidated':
                gate.invalidate()
            else:
                owner.enrollment = object()
            return True

        owner = SimpleNamespace(enrollment=enrollment, reconcile_history=change)
        gate = LaunchAdmission(owner, state, lambda _: True)
        if fault == 'changed-before':
            owner.enrollment = object()
        current = SimpleNamespace(origin=owner, sequence=0, state=state.copy())
        assert gate.admit(enrollment, current, 0, forbidden, forbidden) is None
        owner.enrollment = enrollment
        assert not gate.bound_to(owner)
    forbidden.assert_not_called()

    with tempfile.TemporaryDirectory() as tmp:
        selected = binding['Enrollment'](Path(tmp) / 'history', 'selected', state)
        launcher = NamespaceLauncher('node', Path(tmp), None)
        assert not launcher.supervisor.stop_outcome_unknown()
        launcher.unsettled_history.add(selected.identity)
        expect_runtime_error(lambda: launcher.stage(selected, approved=True), 'store-outcome-unknown')
        assert launcher.current is None and not launcher.children and launcher.admission is None
        launcher.unsettled_history.clear()
        with patch.object(launcher, 'spawn', return_value=SimpleNamespace(poll=lambda: None)):
            owner = launcher.stage(selected, approved=True)
        try:
            launcher.unsettled_history.add(selected.identity)
            current = SimpleNamespace(origin=owner, sequence=0, state=state.copy())
            assert launcher.admission.admit(selected, current, 0, forbidden, forbidden) is None
            assert not launcher.admission.bound_to(owner)
        finally:
            owner.close_reports()


def check_challenge_pipes():
    stage = binding['stage_generation']
    first, second = bytes(range(32)), bytes(reversed(range(32)))
    for fault in ('stale', 'extra', 'missing', 'bare', 'bad-state', 'ok'):
        with ExitStack() as stack:
            requests = []

            def console(fds):
                _, initial, restart, resumed, launch, ready = fds
                os.write(initial, json.dumps(state).encode())
                for fd in (launch, restart):
                    os.set_blocking(fd, False)
                    requests.append(stack.enter_context(os.fdopen(os.dup(fd), 'rb')))
                reply = {'challenge': first.hex(), 'state': state}
                invalid = {'stale': dict(reply, challenge=second.hex()), 'extra': dict(reply, ok=True),
                           'missing': {'state': state}, 'bare': state, 'bad-state': dict(reply, state=1)}
                os.write(ready, json.dumps(invalid.get(fault, reply)).encode())
                os.write(resumed, json.dumps(dict(reply, challenge=second.hex())).encode())

            owner = stage(enrollment, lambda _: None, console, refresh=True, launch_check=True,
                          reconcile_history=lambda candidate: candidate is enrollment)
            stack.callback(owner.close_reports)
            assert owner.report().state == state
            # Predictable nonces only in this fixture let us preload replies
            # and exercise both real pipe pairs without a concurrent reader.
            with patch.object(stage.__globals__['secrets'], 'token_bytes', side_effect=[first, second]) as random:
                try:
                    observed = owner.launch_report()
                except ValueError:
                    assert fault != 'ok'
                else:
                    assert fault == 'ok' and observed.origin is owner
                    assert observed.state == state and observed.sequence == 0
                assert requests[0].read() == first
                assert owner.launch.reader.closed and owner.launch.request.closed
                assert not owner.restart.reader.closed and not owner.restart.request.closed
                try:
                    owner.launch_report()
                except ValueError:
                    pass
                else:
                    raise AssertionError('launch challenge reused')
                next_report = owner.fresh_report()
                assert next_report.origin is owner and next_report.sequence == 1
                assert next_report.state == state and next_report.requested_at is not None
                assert requests[1].read() == second
                assert owner.restart.reader.closed and owner.restart.request.closed
                assert random.call_args_list == [call(32), call(32)]


def check_protected_launch_observation():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        early = ('wrong-initial', 'peer-before', 'unexpected-stop')
        for fault in (*early, 'wrong-state', 'stale', 'peer-loss', 'timeout', 'prepare-refused', 'prepare-error'):
            launcher = NamespaceLauncher('node', root, None, protected=True)
            selected = SimpleNamespace(expected=state, identity='selected', directory=root / 'history')
            owner = launcher.current = SimpleNamespace(enrollment=selected, reconcile_history=launcher.reconcile_history)
            initial = SimpleNamespace(origin=owner, sequence=0, state=state.copy())
            owner.report = lambda: initial
            trace = []

            def observe():
                trace.append('challenge')
                if fault == 'timeout':
                    raise AdmissionReportTimeout('missing report EOF')
                update = dict(state, revision=2) if fault == 'wrong-state' else state.copy()
                return SimpleNamespace(origin=object() if fault == 'stale' else owner, sequence=0, state=update)

            owner.launch_report = observe
            launcher.listener_ready = lambda _: trace.append('listener') is None
            launcher.peers_live = lambda _: fault != 'peer-before' and (fault != 'peer-loss' or 'challenge' not in trace)
            launcher.admission = LaunchAdmission(owner, state, launcher.peers_live)
            launcher.spawn = Mock(side_effect=AssertionError('unexpected worker'))
            supplied = launcher.initial_report(owner)
            if fault == 'wrong-initial':
                supplied = SimpleNamespace(**vars(initial))
            stage = admission['capture']['WorkspaceStage']
            def prepare(_):
                trace.append('prepare')
                if fault == 'prepare-error':
                    raise RuntimeError('prepare failed')
                return False

            stop = object() if fault == 'unexpected-stop' else None
            with patch.object(stage, 'prepare', prepare):
                try:
                    assert launcher.admit_capture(selected, supplied, root / 'stage', stop) is None
                    named = {
                        'wrong-initial': 'initial report: not the current one',
                        'unexpected-stop': 'stop receipt with nothing running',
                        'peer-before': 'a peer exited', 'peer-loss': 'a peer exited',
                        'wrong-state': 'launch state after ', 'stale': 'launch report: from another generation',
                        'timeout': 'launch report: ReportTimeout', 'prepare-refused': 'stage location'}[fault]
                    assert launcher.launch_refusal.startswith(named), (fault, launcher.launch_refusal)
                    assert fault in ('wrong-state', 'timeout') or launcher.launch_refusal == named
                    if fault == 'wrong-state':
                        shown = launcher.launch_refusal.removeprefix(named).partition(' ms: ')
                        assert shown[0].isdigit() and json.loads(shown[2]) == dict(state, revision=2)
                except RuntimeError as exc:
                    assert fault == 'prepare-error' and str(exc) == 'prepare failed'
                else:
                    assert fault != 'prepare-error'
                expected = ['listener']
                if fault not in early:
                    expected.append('challenge')
                if fault.startswith('prepare-'):
                    expected.append('prepare')
                assert trace == expected, (fault, trace)
                # A retry through the wrapper is already blocked by the
                # consumed initial report. Exercise the underlying gate before
                # that retry can invalidate it, with both peers live again.
                forbidden = Mock(side_effect=AssertionError('failed launch retained admission'))
                with patch.object(launcher.admission, '_peers_live', return_value=True):
                    for sequence in (0, 1):
                        fresh = SimpleNamespace(origin=owner, sequence=sequence, state=state.copy())
                        assert launcher.admission.admit(selected, fresh, sequence, forbidden, forbidden) is None
                assert launcher.admit_capture(selected, initial, root / 'retry') is None
                assert trace.count('challenge') <= 1 and trace.count('prepare') == int(fault.startswith('prepare-'))

        # Positive control: the first protected admission must reach the
        # materialized, bound workspace with the exact current owner.
        launcher = NamespaceLauncher('node', root, None, protected=True)
        selected = SimpleNamespace(expected=state, identity='selected', directory=root / 'history')
        owner = launcher.current = SimpleNamespace(enrollment=selected, reconcile_history=launcher.reconcile_history)
        initial = SimpleNamespace(origin=owner, sequence=0, state=state.copy())
        owner.report = lambda: initial
        trace = []

        def challenge():
            trace.append('challenge')
            return SimpleNamespace(origin=owner, sequence=0, state=state.copy())

        def prepare(workspace):
            assert workspace.path == root / 'stage'
            trace.append('prepare')
            return True

        def materialize_worker(command):
            assert command[2:] == ['materialize-approved', selected.directory, selected.identity,
                                   root / 'stage', state['reviewVersion'], state['captureVersion']]
            trace.append('materialize')
            return SimpleNamespace(wait=lambda timeout: 0)

        def materialized(workspace):
            trace.append('materialized')
            return True

        def bind(workspace, manifest, version):
            assert version == state['captureVersion']
            trace.append('bind')
            return True

        result = object()

        def start_fill(generation, workspace):
            assert generation is owner and workspace.path == root / 'stage'
            trace.append('start')
            return result

        owner.launch_report = challenge
        launcher.listener_ready = lambda _: True
        launcher.peers_live = lambda _: True
        launcher.admission = LaunchAdmission(owner, state, launcher.peers_live)
        launcher.spawn = Mock(side_effect=materialize_worker)
        stage = admission['capture']['WorkspaceStage']
        with patch.object(stage, 'prepare', prepare), patch.object(stage, 'materialized', materialized), \
                patch.object(stage, 'bind_capture', bind), patch.object(launcher, 'start_fill', start_fill):
            supplied = launcher.initial_report(owner)
            assert launcher.admit_capture(selected, supplied, root / 'stage') is result
        assert trace == ['challenge', 'prepare', 'materialize', 'materialized', 'bind', 'start']
        launcher.spawn.assert_called_once()
        assert not launcher.admission.close_for_finalization(object())
        assert launcher.admission.close_for_finalization(owner)
        assert not launcher.admission.close_for_finalization(owner)
        forbidden = Mock(side_effect=AssertionError('closed admission reused'))
        next_report = SimpleNamespace(origin=owner, sequence=1, state=state.copy())
        assert launcher.admission.admit(selected, next_report, 1, forbidden, forbidden) is None
        forbidden.assert_not_called()


def check_refusal_names():
    """Every later refusal is still a refusal, and says which check it was."""
    workspace = admission['capture']['WorkspaceStage']
    cases = {
        None: None, 'peer-fault': 'an earlier peer fault', 'finalization': 'finalization has closed', 'no-report': 'no report',
        'enrollment': 'another enrollment is staged',
        'gate-enrollment': 'another enrollment is staged', 'listener': 'listener-exited',
        'history': 'history: not settled', 'unknown-stop': 'history: the outcome of a stop is unknown',
        'active': 'the previous fill is not proven stopped',
        'no-gate': 'no admission gate', 'stop': 'stop receipt with nothing running', 'closed': 'admission gate: already closed',
        'sequence': 'launch report: out of sequence', 'closed-during': 'admission gate: closed during the admission',
        # Two checks fail: the message names the one that refused, which is the earlier one.
        'stale-initial+peer': 'initial report: not the current one', 'stop+peer': 'stop receipt with nothing running',
        'closed+state': 'admission gate: already closed', 'sequence+state': 'launch report: out of sequence',
        'origin+state': 'launch report: from another generation',
        'worker': 'materialize worker', 'materialized': 'stage folder after materializing',
        'bound': 'staged bytes do not match the capture', 'ready': 'stage folder changed before the launch',
        'capture_ready': 'staged bytes changed before the launch', 'peer': 'a peer exited',
        'late-listener': 'listener-exited'}
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for fault, name in cases.items():
            launcher = NamespaceLauncher('node', root, None, protected=fault not in ('no-gate', 'stop', 'gate-enrollment'))
            selected = SimpleNamespace(expected=state, identity='selected', directory=root / 'history')
            owner = launcher.current = SimpleNamespace(
                enrollment=object() if fault in ('enrollment', 'gate-enrollment') else selected, reconcile_history=launcher.reconcile_history)
            launcher.initial = initial = SimpleNamespace(origin=owner, sequence=0, state=state.copy())
            faults = (fault or '').split('+')
            owner.launch_report = lambda: SimpleNamespace(
                origin=object() if 'origin' in faults else owner, sequence=int('sequence' in faults),
                state=dict(state, revision=2) if 'state' in faults else state.copy())
            if 'stale-initial' in faults:
                initial = SimpleNamespace(**vars(initial))
            worked = []

            def listener_ready(_):
                launcher.listener_refusal = 'listener-exited' if (
                    fault == 'listener' or fault == 'late-listener' and worked) else None
                return launcher.listener_refusal is None

            def worker(_):
                worked.append(True)
                if fault == 'closed-during':
                    launcher.admission.invalidate()
                return SimpleNamespace(wait=lambda _: 23 if fault == 'worker' else 0)

            launcher.listener_ready, launcher.spawn = listener_ready, worker
            launcher.peers_live = lambda _: 'peer' not in faults or fault == 'peer' and not worked
            launcher.admission = LaunchAdmission(owner, state, launcher.peers_live)
            launcher.finalization_closed, launcher.peer_fault = fault == 'finalization', fault == 'peer-fault'
            launcher.launch_refusal = 'left from an earlier admission'
            if fault == 'history':
                launcher.unsettled_history.add(selected.identity)
            if 'closed' in faults:
                launcher.admission.invalidate()
            if fault == 'no-gate':
                launcher.admission = None
            if fault == 'active':
                launcher.active = SimpleNamespace(generation=object())
            if fault == 'unknown-stop':
                launcher.supervisor.stop_outcome_unknown = lambda: True
            launched = Mock(return_value={'process': SimpleNamespace(), 'digests': 'started'})
            with patch.multiple(workspace, prepare=lambda _: True, materialized=lambda _: fault != 'materialized',
                                bind_capture=lambda *_: fault != 'bound', ready=lambda _: fault != 'ready',
                                capture_ready=lambda _: fault != 'capture_ready'), \
                    patch.object(launcher, 'launch_namespace', launched), patch.object(launcher.supervisor, 'own'), \
                    patch.dict(admission['lifecycle'], alive_at_fault=lambda _: None):
                admitted = launcher.admit_capture(selected, None if fault == 'no-report' else initial, root / 'stage',
                                                  object() if 'stop' in faults else None)
            assert (admitted, launcher.launch_refusal) == (None if fault else 'started', name), (fault, launcher.launch_refusal)
            assert launched.call_count == (fault is None), fault


def check_console_reason(node):
    """The real console worker on a terminal, with a stand-in authority that fails only the launch-time read."""
    stage = admission['capture']['binding']['stage_generation']
    for fault, shown in ((None, None), ('silent', 'client-timeout'), ('closed', 'channel-closed'),
                         ('refuses', 'authority-unavailable'), ('gone', 'not-sent|channel-closed')):
        with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
            root = Path(tmp)
            launcher = NamespaceLauncher(node, root, None, protected=True)
            stack.callback(launcher.cleanup)
            selected = binding['Enrollment'](root / 'history', 'selected', state)
            terminal = launcher.terminal = admission['terminal_host']['FixtureTerminal']()
            stack.callback(terminal.close)
            ends = []

            def answer(result=None):  # None hangs up instead
                size = int.from_bytes(ends[0].recv(4, socket.MSG_WAITALL), 'big')
                asked = json.loads(ends[0].recv(size, socket.MSG_WAITALL))
                assert asked['operation'] == 'state'
                if result is None:
                    return ends[0].close()
                body = json.dumps({'version': 1, 'sequence': asked['sequence'], 'result': result}, separators=(',', ':'))
                ends[0].sendall(len(body).to_bytes(4, 'big') + body.encode())

            def authority(fd):
                ends.append(stack.enter_context(socket.socket(fileno=os.dup(fd))))
                ends[0].settimeout(6)
                return SimpleNamespace(poll=lambda: None)

            def console(fds):
                return launcher.spawn([node, admission['capture']['WORKER'], 'restart-console', selected.directory,
                                       selected.identity, *map(str, fds)], fds)

            generation = launcher.current = stage(selected, authority, console, refresh=True, launch_check=True,
                                                  reconcile_history=launcher.reconcile_history)
            stack.callback(generation.close_reports)
            launcher.admission = LaunchAdmission(generation, state, launcher.peers_live)
            launcher.listener_ready = lambda _: True
            answer(state)
            initial = launcher.initial_report(generation)
            if fault is not None:  # An earlier failed read is not the reason for this one.
                (root / 'console.err').write_text('state read failed: an-earlier-read\n')
            later = {None: lambda: answer(state), 'silent': lambda: None, 'closed': answer, 'gone': lambda: None,
                     'refuses': lambda: answer({'kind': 'rejected', 'code': 'unavailable'})}[fault]
            if fault == 'gone':  # The console can notice before it asks, or only as it asks.
                ends[0].close()
            worker = threading.Thread(target=later)
            worker.start()
            with patch.object(admission['capture']['WorkspaceStage'], 'prepare', lambda _: False):
                assert launcher.admit_capture(selected, initial, root / 'stage') is None
            worker.join()
            if fault is None:
                assert launcher.launch_refusal == 'stage location', launcher.launch_refusal
                assert (root / 'console.err').read_bytes() == b''
                continue
            said, _, answered = launcher.launch_refusal.partition(': ')
            assert said.startswith('launch state after ') and said.partition(' ms, ')[2] in shown.split('|'), (fault, launcher.launch_refusal)
            assert json.loads(answered) == {'kind': 'rejected', 'code': 'unavailable'}, 'the reply format changed'


def check():
    check_refusal_names()
    check_console_reason(sys.argv[1])
    check_history_reconciliation()
    check_challenge_pipes()
    check_protected_launch_observation()
    check_workspace_stage()
    check_report_deadline()
    check_short_status()
    check_finalization_timeout()
    check_finalization_exit()
    check_listener_deadline()
    expected = state.copy()
    gate = LaunchAdmission(generation, expected, lambda _: True)
    expected['captureVersion'] = 'c' * 64
    wrong_origin = SimpleNamespace(origin=object(), sequence=0, state=state)
    assert gate.admit(enrollment, wrong_origin, 0, materialize, start) is None
    assert gate.admit(object(), report, 0, materialize, start) is None
    assert gate.admit(enrollment, None, 0, materialize, start) is None
    assert gate.admit(enrollment, report, 0, materialize, start) == 'started'
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert events == ['materialize', 'start']
    events.clear()

    for bad_state in ({**state, 'revision': True}, {**state, 'revision': 2**53},
                      {**state, 'admissions': 'revoked'}, {**state, 'extra': False}):
        gate = LaunchAdmission(generation, state, lambda _: True)
        bad = SimpleNamespace(origin=generation, sequence=0, state=bad_state)
        assert gate.admit(enrollment, bad, 0, materialize, start) is None
        assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert not events

    live = iter((True, False))
    gate = LaunchAdmission(generation, state, lambda _: next(live))
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert events == ['materialize']
    events.clear()

    gate = LaunchAdmission(generation, state, lambda _: True)

    def canceled(review, capture):
        next_report = SimpleNamespace(origin=generation, sequence=1, state=state)
        assert gate.admit(enrollment, next_report, 1, materialize, start) is None
        assert not gate.close_for_finalization(generation)
        gate.invalidate()
        return materialize(review, capture)

    assert gate.admit(enrollment, report, 0, canceled, start) is None
    assert events == ['materialize']
    events.clear()

    def peer_check(_):
        if events:
            gate.invalidate()
        return True

    gate = LaunchAdmission(generation, state, peer_check)
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert events == ['materialize']
    check_authority_precedes_console()
    check_callback_failures()
    check_presequence_and_invalid_expected()
    gate = LaunchAdmission(generation, state, lambda _: True)
    assert not gate.close_for_finalization(object())
    assert gate.close_for_finalization(generation)
    assert not gate.close_for_finalization(generation)
    assert gate.admit(enrollment, report, 0, materialize, start) is None
    assert events == []
    check_protected_stage_readiness_flag()
    check_initial_console_report_refusals()
    check_desktop_isolation_preflight()
    print('strict launch admission checks passed')


def check_protected_stage_readiness_flag():
    with tempfile.TemporaryDirectory() as tmp:
        for protected, approved in ((True, True), (True, False), (False, True), (False, False)):
            recorded = []
            launcher = NamespaceLauncher('node', Path(tmp), lambda *_: True, protected=protected)
            sentinel = object()

            def fake_stage(self, selected, directory=None, *, approved=False, require_authority_ready=False):
                recorded.append((approved, require_authority_ready))
                return sentinel

            with patch.object(admission['CaptureLauncher'], 'stage', fake_stage), patch.dict(
                admission['terminal_host'],
                FixtureTerminal=lambda: SimpleNamespace(close=lambda: None, process=None),
            ):
                result = launcher.stage(enrollment, approved=approved)
            assert result is sentinel
            assert recorded == [(approved, protected and approved)]
            assert recorded[0][1] is (protected and approved)
            assert (launcher.terminal is not None) == protected


def check_initial_console_report_refusals():
    def fake_generation(report_fn):
        return SimpleNamespace(enrollment=SimpleNamespace(expected=state.copy()), report=report_fn)

    def expect_terminal_failure(action, code, status):
        try:
            action()
        except TerminalReadFailure as exc:
            assert type(exc) is TerminalReadFailure
            assert str(exc) == code
            assert exc.phase == 'initial-console-report'
            if status is None:
                assert exc.status is None
            else:
                assert exc.status == status and type(exc.status) is int
            return
        raise AssertionError(f'expected TerminalReadFailure({code!r}, status={status!r})')

    def expect_plain_assertion(action, expected_message=None):
        try:
            action()
        except AssertionError as exc:
            assert type(exc) is AssertionError
            assert not isinstance(exc, TerminalReadFailure)
            if expected_message is not None:
                assert str(exc) == expected_message
            return
        raise AssertionError('expected plain AssertionError')

    def raise_error(exc):
        def report_fn():
            raise exc
        return report_fn

    with tempfile.TemporaryDirectory() as tmp:
        launcher = NamespaceLauncher('node', Path(tmp), lambda *_: True, protected=True)
        poll_status = None
        launcher.terminal = SimpleNamespace(
            process=SimpleNamespace(poll=lambda: poll_status),
            started_at=time.monotonic() - 0.1,
        )

        valid_report = SimpleNamespace(state=state.copy())
        assert launcher.initial_report(fake_generation(lambda: valid_report)) is valid_report

        for report_fn, expected_code in (
            (raise_error(AdmissionReportTimeout('missing report EOF')), 'console-report-timeout'),
            (raise_error(OSError('io')), 'console-report-invalid'),
            (raise_error(RuntimeError('bad')), 'console-report-invalid'),
            (raise_error(ValueError('json')), 'console-report-invalid'),
            (raise_error(RecursionError('deep')), 'console-report-invalid'),
            (lambda: SimpleNamespace(state=UNAVAILABLE), 'console-state-unavailable'),
            (lambda: SimpleNamespace(state={**UNAVAILABLE, 'reason': 'client-timeout'}), 'console-state-client-timeout'),
            (lambda: SimpleNamespace(state={**UNAVAILABLE, 'reason': 'channel-closed'}), 'console-state-channel-closed'),
            (lambda: SimpleNamespace(state={**UNAVAILABLE, 'reason': 'authority-unavailable'}),
             'console-state-authority-unavailable'),
            (lambda: SimpleNamespace(state={**UNAVAILABLE, 'reason': 'private'}), 'console-state-mismatch'),
            (lambda: SimpleNamespace(state={**state, 'reason': 'client-timeout'}), 'console-state-mismatch'),
            (lambda: SimpleNamespace(state={**state, 'revision': True}), 'console-state-mismatch'),
            (lambda: SimpleNamespace(state={**state, 'admissions': 'closed'}), 'console-state-mismatch'),
        ):
            expect_terminal_failure(
                lambda fn=report_fn: launcher.initial_report(fake_generation(fn)),
                expected_code,
                None,
            )

        timeout_gen = fake_generation(raise_error(AdmissionReportTimeout('missing report EOF')))
        for exit_status, expected_code in (
            (3, 'terminal-watchdog-expired'),
            (1, 'terminal-console-exited'),
        ):
            poll_status = exit_status
            expect_terminal_failure(
                lambda: launcher.initial_report(timeout_gen),
                expected_code,
                exit_status,
            )

        launcher.terminal = None
        expect_plain_assertion(lambda: launcher.initial_report(timeout_gen), 'console-report-timeout')

        unprotected = NamespaceLauncher('node', Path(tmp), lambda *_: True, protected=False)
        assert unprotected.terminal is None
        assert unprotected.initial_report(fake_generation(lambda: valid_report)) is valid_report
        mismatched = fake_generation(lambda: SimpleNamespace(state={**state, 'admissions': 'closed'}))
        expect_plain_assertion(lambda: unprotected.initial_report(mismatched), '')
        try:
            unprotected.initial_report(timeout_gen)
        except AdmissionReportTimeout as exc:
            assert type(exc) is AdmissionReportTimeout
            assert str(exc) == 'missing report EOF'
        else:
            raise AssertionError('expected AdmissionReportTimeout to propagate')
        unprotected.terminal = SimpleNamespace(
            process=SimpleNamespace(poll=lambda: None),
            started_at=time.monotonic() - 0.1,
        )
        expect_plain_assertion(lambda: unprotected.initial_report(mismatched), '')


def check_desktop_isolation_preflight():
    preflight = admission['desktop_isolation_preflight']
    refused = {'ok': False, 'strictState': 'unverified'}
    unavailable = {**refused, 'code': 'desktop-policy-evidence-unavailable', 'cleanupProven': True}
    cleanup_unproven = {**refused, 'code': 'desktop-policy-cleanup-unproven'}
    success = {'ok': True, 'strictState': 'unverified', 'code': 'desktop-policy-preflight-passed',
               'vsockCreationDenied': True, 'seccompFilterObserved': True, 'cleanupProven': True}
    phases = ('start_namespace', 'stop_namespace', 'prove_stopped')
    unproven = admission['lifecycle']['Unproven']
    for failure, error, cleaned, unregistered_process, expected, status in (
        ('start_namespace', RuntimeError, True, False, {**unavailable, 'phase': 'namespace-start'}, 1),
        ('stop_namespace', ValueError, True, False, {**unavailable, 'phase': 'namespace-stop'}, 1),
        ('prove_stopped', unproven, True, False, {**unavailable, 'phase': 'namespace-stop-proof'}, 1),
        ('prove_stopped', AssertionError, False, False, cleanup_unproven, 1),
        ('start_namespace', OSError, True, True, cleanup_unproven, 1),
        (None, None, False, False, cleanup_unproven, 1),
        (None, None, True, False, success, 0),
    ):
        with tempfile.TemporaryDirectory() as directory:
            scratch = Path(directory) / 'scratch'
            scratch.mkdir()
            run = SimpleNamespace(processes=[object()] if unregistered_process else [], namespaces=[])
            namespace = {'outerFd': 11}
            calls = Mock()
            calls.start_namespace.return_value = namespace
            calls.cleanup_run.return_value = cleaned
            lifecycle = {
                **admission['lifecycle'],
                'Run': Mock(return_value=run),
                **{name: getattr(calls, name) for name in (*phases, 'cleanup_run')},
            }
            if failure is not None:
                lifecycle[failure].side_effect = error('fixture failure')
            expected_calls = [
                call.start_namespace(run, 'desktop-policy', desktop_policy=True),
                call.stop_namespace(namespace),
                call.prove_stopped(namespace, 100 + lifecycle['STOP_BOUND'], extra=[('wrapper', 11)]),
            ]
            if failure is not None:
                expected_calls = expected_calls[:phases.index(failure) + 1]
            stderr = StringIO()
            with patch.dict(preflight.__globals__, lifecycle=lifecycle,
                            platform=SimpleNamespace(machine=lambda: 'x86_64'),
                            tempfile=SimpleNamespace(mkdtemp=lambda **_: scratch),
                            time=SimpleNamespace(monotonic=lambda: 100)), redirect_stderr(stderr):
                assert preflight() == (expected, status)
            lifecycle['Run'].assert_called_once_with(scratch)
            assert calls.mock_calls == [*expected_calls, call.cleanup_run(run)]
            kept = expected == cleanup_unproven
            assert scratch.exists() == kept
            assert ('Retained scratch' in stderr.getvalue()) == kept

    make_scratch = Mock(side_effect=AssertionError('unsupported architecture created scratch'))
    with patch.dict(preflight.__globals__, platform=SimpleNamespace(machine=lambda: 'aarch64'),
                    tempfile=SimpleNamespace(mkdtemp=make_scratch)):
        assert preflight() == ({**refused, 'code': 'desktop-policy-arch-unavailable'}, 2)
    make_scratch.assert_not_called()


if __name__ == '__main__':
    if sys.flags.optimize:
        raise SystemExit(2)
    check()
