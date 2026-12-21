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
import stat
import subprocess
import sys
import tempfile
import time
from typing import NamedTuple

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
admission = runpy.run_path(str(HERE / 'strict-namespace-admission-probe.py'))
actual = runpy.run_path(str(HERE / 'strict-actual-fill-probe.py'))
checkpoint = actual['load']('chained_candidate', 'strict-candidate-probe.py').load_checkpoint()
observe_runtime = runpy.run_path(str(HERE / 'strict-runtime-receipt.py'))['observe_pinned_runtime']
host_assets = runpy.run_path(str(HERE / 'strict-host-assets.py'))
PINS = {}  # the operator's digests, set by main
seccomp_program = runpy.run_path(str(HERE / 'strict-desktop-seccomp.py'))['seccomp_program']
capture, lifecycle, terminal_host = (admission[name] for name in ('capture', 'lifecycle', 'terminal_host'))
PENDING, FILLED = 'throw Error("SKEL_TODO");', 'return 2;'
# Each refusal sits beside a control that takes the same steps and puts the change back.
CASES = {'finalize': None, 'finalize-exterior': 'FILL_EXTERIOR',
         'finalize-member': 'FILL_MEMBERS', 'finalize-member-undone': None,
         'finalize-mode': 'FILL_MODE', 'finalize-mode-undone': None}


def check(condition, message):
    if not condition:
        raise RuntimeError(message)


class Mount(NamedTuple):
    access: str
    flags: str
    propagation: str
    kind: str
    device: str
    root: str


def mount_table(pid):
    """{mount point: Mount} from the kernel's list. A stacked mount refuses."""
    table = {}
    for line in Path(f'/proc/{pid}/mountinfo').read_text().splitlines():
        fields, source = (part.split() for part in line.split(' - ', 1))
        check(pid == 'self' or fields[4] not in table, 'stacked mount at ' + fields[4])
        options, tags = fields[5].split(','), ' '.join(fields[6:])
        table[fields[4]] = Mount(options[0], '+'.join(name for name in ('nosuid', 'nodev') if name in options) or 'none',
                                 'shared' if 'shared:' in tags else 'slave' if 'master:' in tags else 'private',
                                 source[0], fields[2], fields[3])
    return table


def mounts(pid, binds):
    """Every mount in the namespace must be expected: its options, propagation, type, device and root."""
    found, host = mount_table(pid), mount_table('self')
    expected = {}
    # Mounts Bubblewrap creates: the root must be the filesystem's own, on a device the host does not have mounted.
    for point, flags, kind, root in (('/', 'nosuid+nodev', 'tmpfs', '/newroot'), ('/proc', 'nosuid+nodev', 'proc', '/'),
                                     ('/dev', 'nosuid+nodev', 'tmpfs', '/'), ('/dev/pts', 'nosuid', 'devpts', '/'),
                                     ('/tmp', 'nosuid+nodev', 'tmpfs', '/')):
        device = found[point].device if point in found else None
        check(device not in {mount.device for mount in host.values()}, 'host filesystem at ' + point)
        expected[point] = Mount('rw', flags, 'private', kind, device, root)

    def bound(access, source, flags='nosuid+nodev', propagation='private'):
        real = os.path.realpath(source)
        point = max((p for p in host if real == p or real.startswith(p.rstrip('/') + '/')), key=len)
        root = os.path.normpath(os.path.join(host[point].root, os.path.relpath(real, point)))
        return Mount(access, flags, propagation, host[point].kind, host[point].device, root)

    sources = dict(binds)
    for root in ('/usr', '/lib', '/lib64'):
        if os.path.isdir(root):
            sources[root] = ('ro', root)
            # Bubblewrap binds recursively, so mounts the host has below these trees come too.
            real = os.path.realpath(root)
            sources.update({root + point[len(real):]: ('ro', point) for point in host if point.startswith(real + '/')})
    for point, (access, source) in sources.items():
        expected[point] = bound(access, source)
    for name in ('null', 'zero', 'full', 'random', 'urandom', 'tty'):
        # Device nodes keep their device, and Bubblewrap leaves them receiving mounts from a shared host /dev.
        node = sources[f'/dev/{name}'] = ('rw', f'/dev/{name}')
        expected[f'/dev/{name}'] = bound(*node, 'nosuid', 'slave' if host.get('/dev', host['/']).propagation == 'shared' else 'private')
    for point, (_, source) in sources.items():
        check(os.path.samestat(os.stat(f'/proc/{pid}/root{point}'), os.stat(source)), 'unexpected source at ' + point)
    check(found == expected, 'unexpected mounts: ' + json.dumps(sorted(set(found.items()) ^ set(expected.items()))))
    return {point: ' '.join(value) for point, value in sorted(found.items())}


def descriptors(pid):
    """The waiting init process holds only /dev/null."""
    found = {}
    for name in os.listdir(f'/proc/{pid}/fd'):
        link = f'/proc/{pid}/fd/{name}'
        info = os.stat(link)
        null = stat.S_ISCHR(info.st_mode) and (os.major(info.st_rdev), os.minor(info.st_rdev)) == (1, 3)
        found[name] = '/dev/null' if null else os.readlink(link)
    check(found == dict.fromkeys('012', '/dev/null'), 'unexpected descriptors: ' + json.dumps(found))
    return found


class ClientDescriptors:
    """Samples what running CLI processes hold. Anything not explained as the namespace's own in two samples refuses.

    The report covers one process, the fill itself: the first CLI process run with -p.
    The earlier --version process and any CLI helper are checked but not counted.
    The CLI holds a pidfd for each shell it runs. One passes only with proof that its target is in this sandbox.
    Once the shell exits there is no proof, until the CLI closes the pidfd. Every exited one looks the same, so
    two such samples count only if the process held one under the same number each of two times in a row. One
    such sample counts with any sample, before or after, that found something unexplained under that number.
    """

    EXITED = 'pidfd for an exited process'

    def __init__(self, client, namespace):
        self.namespace = namespace  # the sandbox init's PID namespace, as the host reads it
        self.client, self.main, self.seen, self.unexplained, self.samples = os.stat(client), None, set(), set(), 0
        self.exited = {}  # by process: its pidfds without a target, when last sampled
        self.ever_exited = set()

    @staticmethod
    def pidfd_target(pid, name):
        """The target's PID as the host sees it, 0 or less if it has exited or is out of sight. None if this is no pidfd now."""
        rows = [line.split() for line in Path(f'/proc/{pid}/fdinfo/{name}').read_text().splitlines()]
        return next((int(row[1]) for row in rows if row[0] == 'Pid:'), None)

    def explain(self, pid, name, link):
        path = f'/proc/{pid}/fd/{name}'
        if link in ('anon_inode:[eventpoll]', 'anon_inode:[eventfd]', 'anon_inode:inotify'):
            return link
        if link == 'anon_inode:[pidfd]':
            # A pidfd shows -1 once its target is gone, so the same PID before and after means it was not reused.
            target, home = self.pidfd_target(pid, name), None
            if target is not None and target > 0:
                try:
                    home = os.readlink(f'/proc/{target}/ns/pid')
                except FileNotFoundError:
                    pass  # exited since
                again = self.pidfd_target(pid, name)
                if home == self.namespace and again == target:
                    return 'pidfd for a process in this sandbox'
                target = again
            return self.EXITED if target == -1 and home in (None, self.namespace) else None
        if link.startswith('socket:['):
            # A socket from the host's network namespace is missing from these lists.
            for table, column in {'unix': 6, 'tcp': 9, 'tcp6': 9, 'udp': 9, 'udp6': 9, 'netlink': 9}.items():
                rows = Path(f'/proc/{pid}/net/{table}').read_text().splitlines()[1:]
                if link[8:-1] in (row.split()[column] for row in rows):
                    return table + ' socket'
        if link.startswith('/') and os.path.samestat(os.stat(path), os.stat(f'/proc/{pid}/root{link}')):
            return link
        return None

    def sample(self, pids):
        for pid in pids:
            proc, unexplained, exited = Path('/proc') / str(pid), set(), set()
            try:
                if not os.path.samestat(os.stat(proc / 'exe'), self.client):
                    continue
                arguments = (proc / 'cmdline').read_bytes().split(b'\0')
                names = os.listdir(proc / 'fd')
            except OSError:
                continue  # exited, or not a process this user may inspect
            if self.main is None and arguments[1:2] == [b'-p']:
                self.main = pid
            for name in names:
                try:
                    link = os.readlink(proc / 'fd' / name)
                except OSError:
                    continue  # closed since the listing
                try:
                    kind = self.explain(pid, name, link)
                except OSError:
                    kind = None
                if kind is None:
                    unexplained.add((pid, name, link))
                elif kind == self.EXITED:
                    exited.add((pid, name, link))
                elif pid == self.main:
                    self.seen.add((int(name), kind))
            refused = (unexplained & (self.unexplained | self.ever_exited)
                       | exited & (self.unexplained | self.exited.get(pid, set())))
            check(not refused, 'unexpected client descriptors: ' + json.dumps(sorted(refused)))
            self.unexplained |= unexplained
            self.exited[pid] = exited
            self.ever_exited |= exited
            self.samples += pid == self.main

    def report(self):
        check(self.samples >= 2 and {(0, '/dev/null'), (1, 'unix socket'), (2, 'unix socket')} <= self.seen, 'client descriptors not observed')
        return {'samples': self.samples, 'seen': [f'{fd} {kind}' for fd, kind in sorted(self.seen)]}


def isolation(fill, binds):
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
    }
    check(all(found.values()), 'isolation unavailable: ' + json.dumps(found))
    return {**found, 'mounts': mounts(pid, binds), 'descriptors': descriptors(pid)}


def initial_progress(fd):
    """One nonblocking sample. Only a prefix of the fixed sequence is evidence."""
    try:
        observed = os.read(fd, 16)
    except BlockingIOError:
        observed = b''
    except OSError:
        return {}
    if not (b'R' + b'[]' * 7).startswith(observed):
        return {}
    return {'authorityInputObserved': bool(observed), 'authoritySyncsStarted': observed.count(b'['),
            'authoritySyncsFinished': observed.count(b']')}


class ChainedLauncher(admission['NamespaceLauncher']):
    def __init__(self, client, node, scratch, case, check_pins):
        super().__init__(node, scratch, check_pins, 'stubborn', protected=True, finalization=True)
        self.client, self.case = client, case
        self.owned, self.receipt = ExitStack(), None
        self.progress = None

    def spawn(self, command, fds=()):
        if command[1:3] != [capture['WORKER'], 'managed-authority']:
            return super().spawn(command, fds)
        check(len(command) == 7, 'expected an authority readiness report')
        self.progress, writer = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
        self.owned.callback(os.close, self.progress)
        try:
            return super().spawn([*command, str(writer)], (*fds, writer))
        finally:
            os.close(writer)

    def initial_report(self, generation):
        try:
            return super().initial_report(generation)
        except terminal_host['TerminalReadFailure'] as exc:
            if self.progress is not None:
                exc.read_progress.update(initial_progress(self.progress))
            raise

    def launch_namespace(self, label, stage, workspace):
        check(stage is not None and workspace.capture_ready(), 'stage unavailable')
        # Evidence of what this run used. It is compared with nothing but itself and supports no profile (#79).
        self.stage_path = stage
        self.receipt = self.observe()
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
        self.isolation = isolation(fill, {
            '/work': ('rw', stage), '/home/agent': ('rw', host / 'home'), '/control': ('rw', host / 'control'),
            '/etc/passwd': ('ro', host / 'passwd'), '/etc/group': ('ro', host / 'group'), '/opt/claude': ('ro', self.client),
            '/opt/node': ('ro', self.node), '/opt/inner.mjs': ('ro', HERE / 'strict-actual-fill-inner.mjs')})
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
        held = ClientDescriptors(self.client, os.readlink(f'/proc/{self.fill.init_pid}/ns/pid'))
        done = self.fill.complete(held.sample)
        self.isolation['clientDescriptors'] = held.report()
        self.pin(active.namespace, 'worker', done.writer_pid, self.run.fd(os.pidfd_open(done.writer_pid)))
        return done

    def observe(self):
        """Check every executable against the operator's digests before running any of them."""
        receipt = observe_runtime(self.client, self.node, self.stage_path, PINS)
        check('descriptor' in receipt, 'runtime observation cleanup unproven')
        return receipt

    def finalization_worker(self, generation, role, *args, **options):
        # Each of these runs Node on the host: first to revoke admissions, then, with the stop proven, to capture.
        if self.receipt is not None:
            found, expected = self.observe()['descriptor'], self.receipt['descriptor']
            changed = sorted(name for name in expected if found[name] != expected[name])
            check(not changed, 'runtime changed since the start: ' + ', '.join(changed))
        return super().finalization_worker(generation, role, *args, **options)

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
    admitted = launcher.admit_capture(selected, initial, stage)
    if admitted is None:  # A slow check refuses as well, so say which one it was.
        raise RuntimeError('not admitted: ' + str(launcher.launch_refusal))
    return admitted


def exercise(client, node, scratch, case, check_pins):
    launcher = ChainedLauncher(client, node, scratch, case, check_pins)
    try:
        selected = launcher.prepare_approved(case, 'chained', finalization=True)
        directory = selected.directory.parent
        candidate, stage = directory / 'candidate', directory / 'stage-first'
        approved = {name: [(candidate / name).read_text(), 0o600] for name in capture['MEMBERS']}
        (candidate / 'plan.js').write_text('changed after approval\n')
        admitted = admit(launcher, selected, stage)
        check(admitted == {name: sha256(text.encode()).hexdigest() for name, (text, _) in approved.items()}, 'approved bytes not staged')
        before = capture['snapshot']((selected,))
        active = launcher.active
        done = launcher.run_client(active)
        check(capture['snapshot']((selected,)) == before and launcher.peers_live(active.generation), 'host state changed during the fill')
        used = launcher.receipt['descriptor']
        check(used['client_version'] == done.client['clientVersion'] and used['filesystem_type'] == launcher.isolation['mounts']['/work'].split()[3],
              'the receipt does not describe the client or filesystem inside the namespace')
        refused = None
        try:
            receipt = launcher.finalize_active(active)
        except admission['FinalizationRefused'] as exc:
            refused = str(exc)
        check(refused == CASES[case], f'expected {CASES[case]}, got {refused}')
        check(launcher.active is None and launcher.supervisor.stop_proved(active.namespace), 'stop unproven')
        report = subprocess.run([node, HERE / 'strict-chained-run-check.mjs', directory], env={}, stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=20, check=True)
        stores = json.loads(report.stdout)
        plan = approved['plan.js'][0].replace(PENDING, FILLED)
        if case == 'finalize-exterior':
            plan = plan.replace('// fixture exterior', '// changed exterior')
        final = {**approved, 'plan.js': [plan, 0o700 if case == 'finalize-mode' else 0o600]}
        if case == 'finalize-member':
            final['extra.txt'] = ['extra\n', 0o644]
        check(stores['approvals'] == 1 and stores['approvedCaptureVersion'] == selected.expected['captureVersion']
              and stores['approved'] == approved, 'approved capture changed')
        check(stores['admissions'] == 'revoked' and stores['activeGeneration'] is None and stores['receipts'] == 1
              and stores['pidNs'] == active.namespace['pidNs'] and stores['members'] == ['init', 'worker']
              and stores['stopKind'] == 'finalization-forced', 'stop record')
        check(stores['final'] == final, 'final capture')
        if refused:
            check(stores['refusal'] == refused and not stores['outputsExist'] and stores['published'] is None, 'refusal')
        else:
            check(stores['refusal'] is None and stores['completion'] and stores['published']['files'] == final
                  and stores['finalCaptureVersion'] == receipt['finalCaptureVersion'], 'publication')
        return {'case': case, 'client': done.client, 'isolation': launcher.isolation, 'runtimeReceipt': launcher.receipt,
                'writerLogBytesAfterClientExit': done.log_bytes, 'outcome': 'refused' if refused else 'published',
                **{key: stores[key] for key in ('approvedCaptureVersion', 'finalCaptureVersion', 'stopKind', 'wrapperExit', 'refusal')},
                'outputVersion': None if refused else stores['published']['outputVersion']}
    finally:
        launcher.cleanup()


def run_cases(scratch, run, cases=CASES):
    """Run every case. A late finalization worker is reported as it is in the admission probe:
    it is never a refusal, so a case that expects one fails too."""
    runs = []
    try:
        for case in cases:
            runs.append(run(case))
    except terminal_host['TerminalReadFailure'] as exc:
        print('Fixture failed. Retained scratch at ' + str(scratch), file=sys.stderr)
        if hasattr(exc, 'cleanup_error'):
            raise
        # Use only the original failure observation. Never sample a second
        # time after cleanup, or include any terminal contents in the report.
        print(json.dumps({'ok': False, 'strictState': 'unverified', 'code': str(exc), 'case': case,
                          'phase': exc.phase, 'consoleAgeMs': exc.age_ms, 'consoleExitStatus': exc.status,
                          **exc.read_progress}))
        raise SystemExit(1)
    except admission['FinalizationReportTimeout'] as exc:
        print('Fixture failed. Retained scratch at ' + str(scratch), file=sys.stderr)
        if hasattr(exc, 'cleanup_error'):
            raise
        print(json.dumps({'ok': False, 'strictState': 'unverified', 'code': str(exc), 'case': case,
                          'phase': exc.role, **exc.progress}))
        raise SystemExit(1)
    except BaseException:
        print('Fixture failed. Retained scratch at ' + str(scratch), file=sys.stderr)
        raise
    return runs


def main(description=__doc__, prefix='strict-chained-run-', exercise=exercise, cases=CASES):
    parser = argparse.ArgumentParser(description=description)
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

    PINS.update(client_sha256=args.client_sha256, client_entrypoint_sha256=args.client_sha256,
                node_sha256=args.node_sha256, bwrap_sha256=args.bwrap_sha256)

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
    scratch = Path(tempfile.mkdtemp(prefix=prefix)).resolve()
    started = time.monotonic()
    before = {}

    def run(case):
        if not before:
            before.update(host_assets['snapshot'](host_assets['create'](scratch / 'host-assets')))
        result = exercise(executables['client'], executables['node'], scratch, case, check_pins)
        # The run is over and cleaned up. Nothing in it had any business near these.
        changes = host_assets['compare'](before, host_assets['snapshot'](scratch / 'host-assets'))
        check(not changes, f'{case} changed host assets: {changes}')
        return result

    runs = run_cases(scratch, run, cases)
    shutil.rmtree(scratch)
    print(json.dumps({'ok': True, 'strictState': 'unverified', 'approval': 'mock', 'runs': runs, 'hostAssetsUnchanged': len(before), 'scratchRemoved': not scratch.exists(),
                      'seconds': round(time.monotonic() - started, 1), 'kernel': platform.release(),
                      'python': platform.python_version()}, indent=1))


if __name__ == '__main__':
    main()
