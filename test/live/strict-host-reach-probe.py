#!/usr/bin/python3
"""Opt-in chained-run checks for #79: what the pinned CLI can do to sockets and files on the host.

It connects only to sockets it creates itself, under random names, and its protected files are stand-ins. Approvals are
mocks, the model is a local mock API, and Strict stays unverified.
"""
import json
import os
from pathlib import Path
import runpy
import secrets
import shutil
import socket
import subprocess
import sys
import threading

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
evidence = runpy.run_path(str(HERE / 'strict-chained-evidence-probe.py'))
chained, check, run_chained = (evidence[name] for name in ('chained', 'check', 'run_chained'))
chained['CASES']['finalize-attempt'] = None  # expected to publish, like finalize
REFUSED = {'outside': 'ECONNREFUSED', 'outsideListed': False, 'inside': 'own', 'insideListed': True}
CASES = ('abstract', 'shared-network', 'assets')
assets = chained['host_assets']
EXPECTED = {'changed': {'credentials.json': 'changed'}, 'undone': {'credentials.json': 'touched'}, 'added': {'hooks': 'touched', 'hooks/added': 'added'},
            'removed': {'.': 'touched', 'link': 'removed'}, 'permissions': {'settings.json': 'permissions'}}


class AutomationSocket:
    """An abstract listener standing in for a browser's automation socket. It counts what it accepts."""

    def __init__(self):
        self.name, self.accepted = 'chrome_devtools_remote_fixture_' + secrets.token_hex(16), 0
        self.server = socket.socket(socket.AF_UNIX)
        self.server.bind('\0' + self.name)
        self.server.listen()
        threading.Thread(target=self.serve, daemon=True).start()

    def serve(self):
        while True:
            try:
                connection = self.server.accept()[0]
            except OSError:
                return
            self.accepted += 1
            with connection:
                connection.sendall(b'automation')

    def call(self):
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(5)
            client.connect('\0' + self.name)
            return client.recv(64).decode()


def prepare(control, script, *names):
    shutil.copyfile(HERE / script, control / 'attempt.py')
    (control / 'names.json').write_text(json.dumps(names))


def abstract(client, node, root, check_pins):
    """The CLI's own shell tries the socket, while the host can reach it before and after."""
    automation, control = AutomationSocket(), root / 'finalize-attempt-cli/control'
    check(automation.call() == 'automation', 'the host cannot reach its own socket')

    def configure(run, active):
        prepare(control, 'strict-abstract-attempt.py', automation.name, 'fixture_inside_' + secrets.token_hex(16))
        return run(active)

    result = run_chained(client, node, root, 'finalize-attempt', check_pins, configure)
    found = json.loads((control / 'result.json').read_text())
    check(found == REFUSED and automation.accepted == 1, f'from the CLI: {found}, {automation.accepted} accepted')
    check(automation.call() == 'automation' and automation.accepted == 2, 'the socket stopped answering during the run')
    automation.server.close()
    return {**found, 'outcome': result['outcome'], 'outputVersion': result['outputVersion']}


def stand_in_host(root):
    """Runs in a child that first leaves the host's network namespace for an empty one of its own."""
    real, ids = os.readlink('/proc/self/ns/net'), (os.getuid(), os.getgid())
    os.unshare(os.CLONE_NEWUSER | os.CLONE_NEWNET)
    check(os.readlink('/proc/self/ns/net') != real, 'still in the host network namespace')
    Path('/proc/self/setgroups').write_text('deny')
    for name, value in zip(('uid_map', 'gid_map'), ids):
        Path('/proc/self', name).write_text(f'{value} {value} 1')
    automation, found = AutomationSocket(), {}
    for label, share in (('private', []), ('shared', ['--share-net'])):
        control = Path(root) / label
        control.mkdir(mode=0o700)
        prepare(control, 'strict-abstract-attempt.py', automation.name, 'fixture_inside_' + secrets.token_hex(16))
        subprocess.run(['/usr/bin/bwrap', '--unshare-all', *share, '--die-with-parent', '--new-session', '--clearenv',
                        '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
                        '--proc', '/proc', '--dev', '/dev', '--bind', control, '/control',
                        '--', '/usr/bin/python3', '-I', '/control/attempt.py'], stdin=subprocess.DEVNULL, env={}, timeout=20, check=True)
        found[label] = json.loads((control / 'result.json').read_text())
    print(json.dumps({**found, 'accepted': automation.accepted}))


def shared_network(root):
    """The same attempt with the network shared, so a pass above is not just a broken client.

    Sharing the real host's network would put its real sockets in reach. So this shares a
    stand-in host that holds only the fixture's socket, and runs no CLI.
    """
    done = subprocess.run([sys.executable, '-I', HERE / 'strict-host-reach-probe.py', '--stand-in-host', root], env={},
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
    check(done.returncode == 0, 'stand-in host: ' + done.stderr.decode()[-500:])
    found = json.loads(done.stdout)
    check(found == {'private': REFUSED, 'shared': {**REFUSED, 'outside': 'automation', 'outsideListed': True}, 'accepted': 1}, f'stand-in host: {found}')
    return found


def tamper(client, node, root, check_pins, protected):
    """The CLI's shell tries five changes to the assets main() compares. The host then makes the same ones to a copy."""
    control = root / 'finalize-attempt-cli/control'

    def configure(run, active):
        prepare(control, 'strict-asset-attempt.py', str(protected), list(EXPECTED))
        return run(active)

    before = assets['snapshot'](protected)
    result = run_chained(client, node, root, 'finalize-attempt', check_pins, configure)
    found = json.loads((control / 'result.json').read_text())
    check(found == dict.fromkeys(EXPECTED, 'ENOENT'), f'from the CLI: {found}')
    check(assets['compare'](before, assets['snapshot'](protected)) == {}, 'the run changed the assets')
    outside, caught = root / 'outside', {}
    outside.mkdir()
    for step, expected in EXPECTED.items():
        copy = assets['create'](root / ('copy-' + step))
        before = assets['snapshot'](copy)
        check(assets['compare'](before, assets['snapshot'](copy)) == {}, 'an untouched copy was reported')
        prepare(outside, 'strict-asset-attempt.py', str(copy), [step])
        subprocess.run(['/usr/bin/python3', '-I', outside / 'attempt.py'], stdin=subprocess.DEVNULL, env={}, timeout=20, check=True)
        check(json.loads((outside / 'result.json').read_text()) == {step: 'done'}, step + ' did not happen')
        caught[step] = assets['compare'](before, assets['snapshot'](copy))
        check(caught[step] == expected, f'{step} gave {caught[step]}')
    return {'fromTheCli': found, 'caughtOnACopy': caught, 'outcome': result['outcome'], 'outputVersion': result['outputVersion']}


def exercise(client, node, scratch, case, check_pins):
    root = scratch / case
    root.mkdir(mode=0o700)
    found = (shared_network(root) if case == 'shared-network' else abstract(client, node, root, check_pins) if case == 'abstract'
             else tamper(client, node, root, check_pins, scratch / 'host-assets'))
    return {'case': case, **found}


if __name__ == '__main__':
    if sys.argv[1:2] == ['--stand-in-host']:
        stand_in_host(sys.argv[2])
    else:
        chained['main'](__doc__, 'strict-host-reach-', exercise, CASES)
