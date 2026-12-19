#!/usr/bin/python3
"""Opt-in chained run (#99): mock approval, pinned CLI fill, proven stop, finalize, publish.

One host session and one enrolled generation carry the whole run. The approval
is an injected fixture code and the CLI talks only to a local mock API inside
its own network namespace. Strict stays unverified.
"""
import argparse
from contextlib import ExitStack
from hashlib import sha256
import json
import os
from pathlib import Path
import platform
import runpy
import shutil
import subprocess
import sys
import tempfile
import time

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
admission = runpy.run_path(str(HERE / 'strict-namespace-admission-probe.py'))
actual = runpy.run_path(str(HERE / 'strict-actual-fill-probe.py'))
checkpoint = actual['load']('chained_candidate', 'strict-candidate-probe.py').load_checkpoint()
seccomp_program = runpy.run_path(str(HERE / 'strict-desktop-seccomp.py'))['seccomp_program']
capture, lifecycle, terminal_host = (admission[name] for name in ('capture', 'lifecycle', 'terminal_host'))
PENDING, FILLED = 'throw Error("SKEL_TODO");', 'return 2;'
CASES = ('finalize', 'finalize-exterior')


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


def isolation(fill):
    """Host-side view of the namespace before the client may start."""
    pid = fill.init_pid
    proc = Path('/proc') / str(pid)
    interfaces = [line.split(':')[0].strip() for line in (proc / 'net/dev').read_text().splitlines()[2:]]
    environ = {entry.split(b'=')[0].decode() for entry in (proc / 'environ').read_bytes().split(b'\0') if entry}
    found = {
        'separateNetwork': os.readlink(proc / 'ns/net') != os.readlink('/proc/self/ns/net') and interfaces == ['lo'],
        'noDesktopReachable': not lifecycle['desktop_reachable'](pid),
        'vsockFilterInstalled': lifecycle['seccomp_filter_count'](pid) > lifecycle['seccomp_filter_count']('self'),
        'noInheritedEnvironment': environ <= {'PWD'},
        'onlyDisposableHome': (os.listdir(proc / 'root/home') == ['agent'] and os.listdir(proc / 'root/home/agent') == ['.claude']
                               and os.listdir(proc / 'root/home/agent/.claude') == []),
        'noHostMounts': not any(os.path.lexists(proc / 'root' / name) for name in ('mnt', 'root', 'var')),
    }
    check(all(found.values()), 'isolation unavailable: ' + json.dumps(found))
    return found


class ChainedLauncher(admission['NamespaceLauncher']):
    def __init__(self, client, node, scratch, case, check_pins):
        super().__init__(node, scratch, check_pins, 'stubborn', protected=True, finalization=True)
        self.client, self.case = client, case
        self.owned = ExitStack()

    def launch_namespace(self, label, stage, workspace):
        check(stage is not None and workspace.capture_ready(), 'stage unavailable')
        host = self.scratch / (self.case + '-cli')
        host.mkdir(mode=0o700)
        pins = {}
        self.owned.callback(lambda: [os.close(fd) for fd in pins.values()])
        boot_id, since = lifecycle['host_boot_id'](), max(0, lifecycle['boot_ticks']() - 1)
        with tempfile.TemporaryFile(dir=self.scratch) as policy:
            policy.write(seccomp_program())
            policy.seek(0)
            fill = self.fill = self.owned.enter_context(actual['contained_fill'](
                self.client, self.node, host, stage, self.case, checkpoint, pins, policy.fileno()))
        outer, init = fill.process.pid, fill.init_pid
        outer_fd, init_fd = self.run.fd(os.pidfd_open(outer)), self.run.fd(os.dup(fill.init_fd))
        self.run.inits.append(init_fd)
        started = lifecycle['started_at']
        check(lifecycle['parent_of'](outer) == os.getpid() and lifecycle['parent_of'](init) == outer
              and since <= started(outer) <= started(init), 'namespace ancestry')
        self.isolation = isolation(fill)
        self.identity = (boot_id, fill.namespace, since, outer, started(outer), outer_fd)
        namespace = {'pidNs': fill.namespace, 'since': since, 'process': fill.process, 'outer': outer, 'outerFd': outer_fd,
                     'members': {}, 'digests': {name: sha256((Path(f'/proc/{init}/root/work') / name).read_bytes()).hexdigest()
                                                for name in capture['MEMBERS']}}
        self.run.namespaces.append(namespace)
        self.pin(namespace, 'init', init, init_fd)
        return namespace

    def pin(self, namespace, role, pid, fd):
        namespace['members'][role] = {'pid': pid, 'fd': fd, 'startTicks': lifecycle['started_at'](pid)}
        check(lifecycle['ns_of'](pid) == namespace['pidNs'] and not lifecycle['exited'](fd), role + ' changed while pinning')
        namespace['pinned'] = lifecycle['PinnedNamespace'](*self.identity, tuple(
            (lifecycle['PinnedMember'](name, member['pid'], member['startTicks']), member['fd'])
            for name, member in namespace['members'].items()))

    def run_client(self, active):
        """The CLI exits; its detached writer stays alive and becomes the pinned worker."""
        done = self.fill.complete()
        self.pin(active.namespace, 'worker', done.writer_pid, self.run.fd(os.pidfd_open(done.writer_pid)))
        return done

    def cleanup(self):
        try:
            self.owned.close()
        finally:
            super().cleanup()


def admit(launcher, selected, stage):
    """Protected console, authority and listener checks, then the approved stage in a waiting namespace."""
    generation = launcher.stage(selected, approved=True)
    initial = launcher.initial_report(generation)
    terminal = launcher.terminal
    terminal_host['check_terminal'](terminal.master, terminal.slave, generation)
    terminal_host['expect_terminal'](terminal.master, b'SKELETON STRICT CONTROL\r\n', terminal=terminal, phase='initial-banner')
    terminal_host['read_console_status'](terminal.master, selected.expected, terminal=terminal, phase='initial-status')
    launcher.stage_listener(selected)
    launcher.require_listener(generation)
    return launcher.admit_capture(selected, initial, stage)


def exercise(client, node, scratch, case, check_pins):
    launcher = ChainedLauncher(client, node, scratch, case, check_pins)
    try:
        selected = launcher.prepare_approved(case, 'chained', finalization=True)
        directory = selected.directory.parent
        candidate, stage = directory / 'candidate', directory / 'stage-first'
        approved = {name: (candidate / name).read_text() for name in capture['MEMBERS']}
        (candidate / 'plan.js').write_text('changed after approval\n')
        admitted = admit(launcher, selected, stage)
        check(admitted == {name: sha256(text.encode()).hexdigest() for name, text in approved.items()}, 'approved bytes not staged')
        before = capture['snapshot']((selected,))
        active = launcher.active
        done = launcher.run_client(active)
        check(capture['snapshot']((selected,)) == before and launcher.peers_live(active.generation), 'host state changed during the fill')
        refused = False
        try:
            receipt = launcher.finalize_active(active)
        except RuntimeError as exc:
            check(case == 'finalize-exterior' and str(exc) == 'verify-finalization-receipt did not return a report', str(exc))
            refused = True
        check(refused == (case == 'finalize-exterior'), 'exterior drift was finalized')
        check(launcher.active is None and launcher.supervisor.stop_proved(active.namespace), 'stop unproven')
        report = subprocess.run([node, HERE / 'strict-chained-run-check.mjs', directory], env={}, stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=20, check=True)
        stores = json.loads(report.stdout)
        expected_plan = approved['plan.js'].replace(PENDING, FILLED)
        if refused:
            expected_plan = expected_plan.replace('// fixture exterior', '// changed exterior')
        final = {**approved, 'plan.js': expected_plan}
        check(stores['approvals'] == 1 and stores['approvedCaptureVersion'] == selected.expected['captureVersion']
              and stores['approved'] == approved, 'approved capture changed')
        check(stores['admissions'] == 'revoked' and stores['activeGeneration'] is None and stores['receipts'] == 1
              and stores['pidNs'] == active.namespace['pidNs'] and stores['members'] == ['init', 'worker']
              and stores['stopKind'] == 'finalization-forced', 'stop record')
        check(stores['final'] == final, 'final capture')
        if refused:
            check(stores['refusal'] == 'FILL_EXTERIOR' and not stores['outputsExist'] and stores['published'] is None, 'refusal')
        else:
            check(stores['refusal'] is None and stores['completion'] and stores['published']['files'] == final
                  and stores['finalCaptureVersion'] == receipt['finalCaptureVersion'], 'publication')
        return {'case': case, 'client': done.client, 'isolation': launcher.isolation,
                'writerLogBytesAfterClientExit': done.log_bytes, 'outcome': 'refused' if refused else 'published',
                **{key: stores[key] for key in ('approvedCaptureVersion', 'finalCaptureVersion', 'stopKind', 'wrapperExit', 'refusal')},
                'outputVersion': None if refused else stores['published']['outputVersion']}
    finally:
        launcher.cleanup()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('client', 'node'):
        parser.add_argument('--' + name, required=True)
        parser.add_argument(f'--{name}-sha256', required=True)
    parser.add_argument('--bwrap-sha256', required=True)
    args = parser.parse_args()
    if (sys.platform != 'linux' or platform.machine() != 'x86_64' or sys.flags.optimize
            or Path(sys.executable).resolve() != Path('/usr/bin/python3').resolve() or not hasattr(os, 'pidfd_open')):
        parser.error('requires x86_64 Linux, system Python, pidfd support and assertions enabled')
    if any(name in os.environ for name in ('DISPLAY', 'WAYLAND_DISPLAY')):
        parser.error('unset DISPLAY and WAYLAND_DISPLAY')
    validate = runpy.run_path(str(HERE / 'strict-client-probe.py'))['validate_pin']
    pins = (('client', args.client, args.client_sha256), ('node', args.node, args.node_sha256),
            ('bwrap', '/usr/bin/bwrap', args.bwrap_sha256))

    def check_pins():
        found = {}
        for label, path, digest in pins:
            found[label], _, error = validate(path, digest, label)
            check(error is None, label + ' pin refused')
        return found

    try:
        executables = check_pins()
    except RuntimeError as exc:
        parser.error(str(exc))
    scratch = Path(tempfile.mkdtemp(prefix='strict-chained-run-')).resolve()
    started = time.monotonic()
    try:
        runs = [exercise(executables['client'], executables['node'], scratch, case, check_pins) for case in CASES]
    except BaseException:
        print('Fixture failed. Retained scratch at ' + str(scratch), file=sys.stderr)
        raise
    shutil.rmtree(scratch)
    print(json.dumps({'ok': True, 'strictState': 'unverified', 'approval': 'mock', 'runs': runs, 'scratchRemoved': not scratch.exists(),
                      'seconds': round(time.monotonic() - started, 1), 'kernel': platform.release(),
                      'python': platform.python_version()}, indent=1))


if __name__ == '__main__':
    main()
