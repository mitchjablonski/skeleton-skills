#!/usr/bin/python3
"""Opt-in finalization kills (#99): SIGKILL the host worker between and inside its writes, then continue as a fresh host.

One real chained run is stopped once its receipt is stored. Each case then works on
its own copy of that session, so only the first step uses the CLI and a namespace.
Approvals are mocks and Strict stays unverified.
"""
import json
import os
from pathlib import Path
import runpy
import select
import shutil
import signal
import subprocess
import sys

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
kills = runpy.run_path(str(HERE / 'strict-launcher-kill-probe.py'))
chained, check, lifecycle = (kills[name] for name in ('chained', 'check', 'lifecycle'))
SELECTED = ['selected 1']
PUBLISHES = {'record': ['recorded'], 'begin': ['pending'], 'recover': SELECTED}
# Case: kill point, authority final, pointer present, lock left, and what a fresh host gets, in order.
CASES = {
    'uninterrupted': ('none', True, True, None, [('begin', ['completed'])]),
    'output-installed': ('output-installed', False, False, None, [('begin', ['unavailable']), ('resolve', [None]), *PUBLISHES.items()]),
    'authority-recorded': ('authority-recorded', True, False, None, [('resolve', [None]), *PUBLISHES.items()]),
    'intent-pending': ('intent-pending', True, False, None, [('resolve', ['unavailable']), ('recover', SELECTED)]),
    'output-missing': ('intent-pending', True, False, None, [('recover', SELECTED)]),
    'pointer-replaced': ('pointer-replaced', True, True, 'managed-publication/.publication-lock', [('recover', SELECTED)]),
    'completion-stored': ('completion-stored', True, True, None, [('begin', ['completed'])]),
    'authority-before-rename': ('authority-before-rename', False, False, 'history/authority/.authority-lock', list(PUBLISHES.items())),
    'authority-after-rename': ('authority-after-rename', True, False, 'history/authority/.authority-lock', list(PUBLISHES.items())),
}
finished = {}


def finished_stop(client, node, root):
    """A session whose launcher was killed right after the stop receipt was stored."""
    root.mkdir(mode=0o700)
    read_fd, write_fd = os.pipe()
    with os.fdopen(read_fd, 'rb', buffering=0) as report:
        try:
            launcher = subprocess.Popen([sys.executable, '-I', HERE / 'strict-launcher-kill-probe.py', '--launcher', client, node, root,
                                         'receipt-stored', str(write_fd)], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                        pass_fds=(write_fd,), env={})
        finally:
            os.close(write_fd)
        try:
            check(select.select([report], [], [], 50)[0], 'launcher did not report')
            reached = json.loads(report.readline() or '{}')
            check(reached.get('point') == 'receipt-stored', 'launcher stopped early')
            kills['kill_launcher'](launcher, {pid: role for role, pid in reached['roles'].items()}, kills['PEERS'])
        finally:
            if launcher.poll() is None:
                launcher.kill()
            launcher.wait()
    return root / 'finalize'


def files(directory):
    """Every file and directory below, with its identity and times, so any write shows."""
    return {str(item.relative_to(directory)): (info.st_ino, info.st_size, info.st_mtime_ns) for item in sorted(directory.rglob('*'))
            for info in [item.lstat()] if item.is_file()}


def exercise(client, node, scratch, case, check_pins):
    check_pins()
    if not finished:
        finished['session'] = finished_stop(client, node, scratch / 'stop')
    point, final, pointer, lock, continuation = CASES[case]
    directory = scratch / case
    shutil.copytree(finished['session'], directory, symlinks=True)
    worker = [node, HERE / 'strict-finalization-kill-worker.mjs', directory]
    authority = directory / 'history/authority/human-authority.json'
    current = directory / 'managed-publication/current.json'
    before = authority.read_bytes()

    def fresh(*operations):
        done = subprocess.run([*worker, 'continue', *operations], env={}, stdin=subprocess.DEVNULL, capture_output=True, timeout=20, check=True)
        return json.loads(done.stdout)

    process = subprocess.Popen([*worker, 'run', point], env={}, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, bufsize=0)
    worker_fd = os.pidfd_open(process.pid)
    try:
        check(select.select([process.stdout], [], [], 20)[0], 'worker did not report')
        line = process.stdout.readline().decode().strip()
        check(line == ('finished' if point == 'none' else point), f'worker reported {line!r}, not {point}')
        started = lifecycle['started_at'](process.pid) if point != 'none' else None
        if point != 'none':
            signal.pidfd_send_signal(worker_fd, signal.SIGKILL)
        check(lifecycle['exited'](worker_fd, 2), 'worker still running')
        check(process.wait(2) == (0 if point == 'none' else -signal.SIGKILL), 'worker exit')

        # What the kill left.
        record = json.loads(authority.read_bytes())
        check((record.get('finalOutput') is not None) == final and (final or authority.read_bytes() == before), 'authority record')
        check(current.exists() == pointer, 'publication pointer')
        locks = [str(item.relative_to(directory)) for item in directory.rglob('*lock')]
        check(locks == ([lock] if lock else []), f'locks: {locks}')
        output = json.loads((directory / 'intent.json').read_bytes())['next']['outputVersion']
        result = {'case': case, 'killedAt': None if point == 'none' else point, 'lockLeft': lock}

        if lock:
            left, name = files(directory), Path(lock).name
            attempts = ('resolve', 'recover', 'begin') if pointer else ('record', 'begin')
            answers = fresh(*attempts)
            # Each refusal hit the lock left behind. Clearing only that lock must be enough to continue.
            check(all(answer[0] in ('threw', 'refused', 'unavailable') and answer[1:] == [name] for answer in answers), f'locked: {answers}')
            check(files(directory) == left, 'a refusal wrote something')
            holder = json.loads((directory / lock / 'holder.json').read_bytes())
            check(holder == {'pid': process.pid, 'bootId': lifecycle['host_boot_id'](), 'startTime': str(started)}
                  and lifecycle['exited'](worker_fd), 'the lock holder is not the killed worker')
            (directory / lock / 'holder.json').unlink()
            (directory / lock).rmdir()
            result['whileLocked'] = dict(zip(attempts, answers))
        if case == 'output-missing':
            installed = directory / 'managed-outputs' / output
            installed.rename(scratch / 'moved-output')
            answers = fresh('recover', 'resolve')
            check(answers == [['unavailable'], ['unavailable']] and not current.exists(), f'without the output: {answers}')
            (scratch / 'moved-output').rename(installed)
            result['withoutOutput'] = answers
        pointer_identity = current.stat().st_ino if pointer else None
        answers = fresh(*(name for name, _ in continuation))
        check(answers == [answer for _, answer in continuation], f'continued: {answers}')
        check(not pointer or current.stat().st_ino == pointer_identity, 'the pointer was replaced twice')
        # Asking again changes nothing.
        check(fresh('begin', 'recover', 'resolve') == [['completed'], SELECTED, SELECTED], 'exact retry')
    finally:
        try:
            signal.pidfd_send_signal(worker_fd, signal.SIGKILL)  # Only a failed check leaves it running.
        except ProcessLookupError:
            pass
        process.wait()
        process.stdout.close()
        os.close(worker_fd)
    stores = json.loads(subprocess.run([node, HERE / 'strict-chained-run-check.mjs', directory], env={}, stdin=subprocess.DEVNULL,
                                       capture_output=True, timeout=20, check=True).stdout)
    published = stores['published']
    check(stores['refusal'] is None and stores['receipts'] == 1 and stores['admissions'] == 'revoked' and published['sequence'] == 1
          and published['files'] == stores['final'] and published['outputVersion'] == output, 'publication')
    check([item.name for item in (directory / 'managed-outputs').iterdir()] == [output], 'more than one output')
    check(output == finished.setdefault('output', output), "differs from the uninterrupted run's output")
    return {**result, 'continued': [f'{name}: {answer[0]}' for name, answer in continuation], 'outputVersion': output}


if __name__ == '__main__':
    chained['main'](__doc__, 'strict-finalization-kill-', exercise, CASES)
