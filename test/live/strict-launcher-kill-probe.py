#!/usr/bin/python3
"""Opt-in launcher kills (#99): SIGKILL the chained run's launcher at six points, then look as a fresh host.

The launcher runs as a child process and reports when it reaches a point. Only the
launcher is killed. Everything it started must then exit by itself. Approvals are
mocks, the CLI talks only to a local mock API, and Strict stays unverified.
"""
import json
import os
from pathlib import Path
import runpy
import select
import signal
import subprocess
import sys
import time

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
chained = runpy.run_path(str(HERE / 'strict-chained-run-probe.py'))
check, lifecycle, admission = (chained[name] for name in ('check', 'lifecycle', 'admission'))
EXIT_BOUND = 2.0  # seconds on the monotonic clock, from the kill to each exit
PEERS = {'authority', 'console', 'listener-scope', 'listener'}
NAMESPACE = {'wrapper', 'init', 'worker'}
# What each kill leaves: admissions, active generation, receipts, captures besides the approved one, stop request retained.
CASES = {'uninterrupted': None,
         'client-done': ('live', 1, 0, 0, False), 'admissions-revoked': ('revoked', 1, 0, 0, False),
         'stop-proven': ('revoked', 1, 0, 0, False), 'capture-stored': ('revoked', 1, 0, 1, False),
         'request-retained': ('revoked', 1, 0, 1, True), 'receipt-stored': ('revoked', None, 1, 1, True)}


def launcher_main(client, node, scratch, case, report_fd):
    """Runs the chained run in this process and stops for good at the named point."""
    report = int(report_fd)

    class PausingLauncher(chained['ChainedLauncher']):
        def reached(self, point):
            if point != case:
                return
            generation, namespace = self.current, self.run.namespaces[0]
            roles = {'authority': generation.authority.pid, 'console': generation.console.pid, 'listener-scope': self.listener.process.pid,
                     'wrapper': namespace['outer'], **{role: member['pid'] for role, member in namespace['members'].items()}}
            os.write(report, json.dumps({'point': point, 'roles': roles}).encode() + b'\n')
            time.sleep(60)
            raise RuntimeError('the launcher was not killed')

        def run_client(self, active):
            done = super().run_client(active)
            self.reached('client-done')
            return done

        def finalization_worker(self, generation, role, *args, **options):
            if role == 'retain-finalization-capture':
                self.reached('stop-proven')
            if role == 'verify-finalization-receipt':
                self.reached('receipt-stored')
            result = super().finalization_worker(generation, role, *args, **options)
            if role in ('revoke-finalization', 'retain-finalization-capture'):
                self.reached('admissions-revoked' if role == 'revoke-finalization' else 'capture-stored')
            return result

    def launcher(*args):
        paused = PausingLauncher(*args)
        retain = admission['graceful']['retain_fixture_request']

        def retained(*request):
            result = retain(*request)
            paused.reached('request-retained')
            return result
        admission['graceful']['retain_fixture_request'] = retained
        return paused

    chained['exercise'].__globals__['ChainedLauncher'] = launcher
    result = chained['exercise'](Path(client), Path(node), Path(scratch), 'finalize', lambda: None)
    os.write(report, json.dumps({'point': 'uninterrupted', 'outputVersion': result['outputVersion']}).encode() + b'\n')


def descendants(root):
    children = {}
    for name in filter(str.isdigit, os.listdir('/proc')):
        try:
            children.setdefault(lifecycle['parent_of'](int(name)), []).append(int(name))
        except (OSError, TypeError):
            continue  # exited during the listing
    found, pending = [], [root]
    while pending:
        pending += (pids := children.get(pending.pop(), []))
        found += pids
    return found


def kill_launcher(launcher, roles, expected):
    """Kill only the launcher, through its pidfd, and time when each process it started exits."""
    handles = {}
    launcher_fd = os.pidfd_open(launcher.pid)
    try:
        for pid in descendants(launcher.pid):
            started, parent = lifecycle['started_at'](pid), lifecycle['parent_of'](pid)
            fd = os.pidfd_open(pid)
            role = roles.get(pid) or ('listener' if roles.get(parent) == 'listener-scope' else f'unknown {pid}')
            handles[role] = fd
            check(lifecycle['started_at'](pid) == started and not lifecycle['exited'](fd), role + ' changed while pinning')
        check(set(handles) == expected, f'expected {sorted(expected)}, found {sorted(handles)}')
        signal.pidfd_send_signal(launcher_fd, signal.SIGKILL)
        killed, exits = time.monotonic(), {}
        while len(exits) < len(handles) and (left := killed + EXIT_BOUND - time.monotonic()) > 0:
            ready = select.select([fd for role, fd in handles.items() if role not in exits], [], [], left)[0]
            exits.update({role: round((time.monotonic() - killed) * 1000, 1) for role, fd in handles.items() if fd in ready})
        check(set(exits) == expected, f'still running after {EXIT_BOUND} s: {sorted(expected - set(exits))}')
        return exits
    finally:
        # Only on a failed check is anything still running here.
        for fd in (launcher_fd, *handles.values()):
            try:
                signal.pidfd_send_signal(fd, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.close(fd)


def exercise(client, node, scratch, case, check_pins):
    check_pins()
    root = scratch / case
    root.mkdir(mode=0o700)
    read_fd, write_fd = os.pipe()
    with os.fdopen(read_fd, 'rb', buffering=0) as report:
        try:
            launcher = subprocess.Popen([sys.executable, '-I', __file__, '--launcher', client, node, root, case, str(write_fd)],
                                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, pass_fds=(write_fd,), env={})
        finally:
            os.close(write_fd)
        try:
            check(select.select([report], [], [], 50)[0], 'launcher did not report')
            reached = json.loads(report.readline() or '{}')
            check(reached.get('point') == case, f'launcher stopped before {case}')
            exits = None
            if case != 'uninterrupted':
                in_namespace = case in ('client-done', 'admissions-revoked')
                exits = kill_launcher(launcher, {pid: role for role, pid in reached['roles'].items()}, PEERS | (NAMESPACE if in_namespace else set()))
            check(launcher.wait(20) == (0 if exits is None else -signal.SIGKILL), 'launcher exit')
        finally:
            if launcher.poll() is None:
                launcher.kill()
                launcher.wait()
    deadline = time.monotonic() + EXIT_BOUND
    while True:  # Orphans are reparented here, so an empty list means nothing is left.
        try:
            if os.waitpid(-1, os.WNOHANG)[0] == 0:
                check(time.monotonic() < deadline, 'a process outlived the launcher')
                time.sleep(0.01)
        except ChildProcessError:
            break

    def run(script, *args):
        return subprocess.run([node, HERE / script, *args], env={}, stdin=subprocess.DEVNULL, capture_output=True, timeout=20, check=True).stdout

    directory = root / 'finalize'
    if case == 'uninterrupted':
        return {'case': case, 'outputVersion': reached['outputVersion']}
    found = json.loads(run('strict-launcher-kill-check.mjs', directory, root / 'copy'))
    expected = json.loads((directory / 'expected.json').read_bytes())
    left = (found['admissions'], found['activeGeneration'], found['receipts'], len(found['otherCaptures']), found['requestRetained'])
    check(left == CASES[case], f'left {left}')
    check(found['approvals'] == 1 and found['phase'] == 'fill' and found['approvedCaptureVersion'] == expected['captureVersion']
          and not found['retired'] and not found['locks'] and not found['published'], f'stores: {found}')
    check(found['otherCaptures'] in ([], [found['stageCaptureVersion']]), 'stored capture is not the stopped stage')
    result = {'case': case, 'exitMilliseconds': exits, 'finalization': found['finalization'], 'nextGeneration': found['nextGeneration']}
    if case != 'receipt-stored':
        check(found['finalization'] == 'COMPLETION_STOP' and found['nextGeneration'] == 'STOP_RECEIPT_GENERATION', f'a fresh host could continue: {found}')
        return {**result, 'outputVersion': None}
    check(found['finalization'] is None and found['nextGeneration'] is None, f'the receipt was not usable: {found}')
    read_fd, write_fd = os.pipe()
    with os.fdopen(read_fd, 'rb') as reply:
        try:
            subprocess.run([node, HERE / 'strict-launcher-binding-worker.mjs', 'verify-finalization-receipt', directory / 'history', 'chained',
                            json.dumps(found['receipt']), str(write_fd)], env={}, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           pass_fds=(write_fd,), timeout=20, check=True)
        finally:
            os.close(write_fd)
        check('refused' not in json.loads(reply.read()), 'finalization refused')
    stores = json.loads(run('strict-chained-run-check.mjs', directory))
    check(stores['refusal'] is None and stores['published']['sequence'] == 1 and stores['published']['files'] == stores['final'], 'publication')
    return {**result, 'outputVersion': stores['published']['outputVersion']}


def main():
    runpy.run_path(str(HERE / 'strict-browser-endpoint-probe.py'))['enable_child_supervision']()
    chained['main'](__doc__, 'strict-launcher-kill-', exercise, CASES)


if __name__ == '__main__':
    if sys.argv[1:2] == ['--launcher']:
        launcher_main(*sys.argv[2:])
    else:
        main()
