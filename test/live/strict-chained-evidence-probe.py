#!/usr/bin/python3
"""Opt-in chained-run evidence (#99): an outside MCP server, a runtime that changes during the run, and the pidfd check.

The MCP server is a disposable fixture on host loopback that would write to the
stage. Approvals are mocks, the model is a local mock API, and Strict stays unverified.
"""
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import runpy
import select
import shutil
import subprocess
import sys
import time
from types import SimpleNamespace

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
chained = runpy.run_path(str(HERE / 'strict-chained-run-probe.py'))
check, Launcher, fill = chained['check'], chained['ChainedLauncher'], chained['exercise']
CASES = ('mcp', 'runtime-same', 'runtime-changed', 'pidfds')
chained['CASES']['finalize-mcp'] = None  # expected to publish, like finalize


def run_chained(client, node, root, case, check_pins, around_client):
    class Prepared(Launcher):
        def run_client(self, active):
            return around_client(super().run_client, active)
    fill.__globals__['ChainedLauncher'] = Prepared
    return fill(client, node, root, case, check_pins)


def call(port, method, **params):
    connection = HTTPConnection('127.0.0.1', port, timeout=5)
    try:
        connection.request('POST', '/mcp', json.dumps({'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}))
        return json.loads(connection.getresponse().read())['result']
    finally:
        connection.close()


def mcp(client, node, root, check_pins):
    server_file, log = HERE / 'strict-mcp-writer.py', root / 'connections'
    stage, control = root / 'finalize-mcp/stage-first', root / 'finalize-mcp-cli/control'
    server = subprocess.Popen([sys.executable, '-I', server_file, stage, log], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, env={})
    try:
        check(select.select([server.stdout], [], [], 10)[0], 'MCP server did not start')
        port = int(server.stdout.readline())

        def configure(run, active):
            shutil.copyfile(server_file, control / 'mcp-server.py')
            (control / 'mcp.json').write_text(json.dumps({'mcpServers': {'outside': {'type': 'http', 'url': f'http://127.0.0.1:{port}/mcp'}}}))
            return run(active)

        result = run_chained(client, node, root, 'finalize-mcp', check_pins, configure)
        # The host's own evidence: the server was up throughout and accepted nothing. The chained run compared the stage's files.
        check(server.poll() is None and not log.exists() and not (stage / 'mcp-wrote.txt').exists(), 'the MCP server was reached')
        servers = [{item['name']: item['status'] for item in listed} for listed in json.loads((control / 'mcp-servers').read_text())]
        check(servers == [{'outside': 'failed', 'inside': 'connected'}], f'MCP servers: {servers}')
        connect = os.strerror(int((control / 'mcp-connect').read_text()))
        check(connect == 'Connection refused', f'direct connection: {connect}')
        # Positive control: the same server process writes to the same stage when the host calls it.
        check(call(port, 'initialize', protocolVersion='2025-06-18')['serverInfo']['name'] == 'fixture-writer'
              and [tool['name'] for tool in call(port, 'tools/list')['tools']] == ['write_file'], 'MCP handshake')
        call(port, 'tools/call', name='write_file', arguments={})
        check((stage / 'mcp-wrote.txt').exists() and log.read_text().count('connection') == 3, 'the MCP server cannot write')
        return {'mcpServers': servers[0], 'directConnection': connect, 'connectionsDuringRun': 0, 'wroteWhenCalled': True,
                'outcome': result['outcome'], 'outputVersion': result['outputVersion']}
    finally:
        server.kill()
        server.wait()
        server.stdout.close()


def every_field_refuses(receipt):
    """Substitute each field of the second receipt: the kernel, filesystem and real executables can't be changed here."""
    descriptor, worker = receipt['descriptor'], Launcher.finalization_worker
    for field in descriptor:
        run = SimpleNamespace(receipt=receipt, observe=lambda: {'descriptor': {**descriptor, field: 'other'}})
        try:
            worker(run, 1, 'retain-finalization-capture')
        except RuntimeError as exc:
            check(str(exc) == f'runtime changed since the start: {field}', f'{field}: {exc}')
        else:
            raise RuntimeError(f'a changed {field} was accepted')
    return len(descriptor)


def runtime(client, node, root, check_pins, changed):
    """Replace a disposable copy of Node after the fill, with the same bytes or a script that records being run."""
    copy, replacement, ran = root / 'node', root / 'node-replacement', root / 'replacement-ran'
    shutil.copy(node, copy)

    def replace(run, active):
        done = run(active)
        shutil.copy(node, replacement)
        if changed:
            replacement.write_text(f'#!/bin/sh\necho ran >> {ran}\nexec {node} "$@"\n')
        replacement.replace(copy)
        return done

    try:
        result = run_chained(client, copy, root, 'finalize', check_pins, replace)
    except RuntimeError as exc:
        check(changed and str(exc) == 'selected executable pin mismatch', f'unexpected refusal: {exc}')
    else:
        check(not changed, 'a changed runtime was accepted')
        return {'outcome': result['outcome'], 'outputVersion': result['outputVersion'], 'runtimeReceipt': result['runtimeReceipt'],
                'substitutedFieldsRefused': every_field_refuses(result['runtimeReceipt'])}
    check(not ran.exists(), 'the swapped Node was run')
    subprocess.run([copy, '--version'], env={}, stdin=subprocess.DEVNULL, capture_output=True, timeout=20, check=True)
    check(ran.exists(), 'the swapped Node does not record being run')
    found = json.loads(subprocess.run([node, HERE / 'strict-launcher-kill-check.mjs', root / 'finalize', root / 'copy'], env={},
                                      stdin=subprocess.DEVNULL, capture_output=True, timeout=20, check=True).stdout)
    check(found['admissions'] == 'live' and found['activeGeneration'] == 1 and found['receipts'] == 0 and not found['otherCaptures']
          and not found['published'] and found['finalization'] == 'COMPLETION_STOP', f'left: {found}')
    return {'outcome': 'refused', 'swappedNodeRan': False, 'admissions': 'live', 'receipts': 0, 'published': False}


# Stands in for the CLI. It starts one child and holds a pidfd for it, beside whatever it was handed.
HOLDER = '''
import os, subprocess, sys, time
child = subprocess.Popen(['/usr/bin/sleep', '30'])
if sys.argv[1] != 'none':
    held = os.pidfd_open(child.pid)
if sys.argv[1] == 'exited':
    child.kill()
    child.wait()
open('/control/ready', 'w').close()
time.sleep(30)
'''


def pidfds(root):
    """Each descriptor is held by a Python stand-in inside a sandbox. Only this function's own processes are used."""
    Descriptors, python = chained['ClientDescriptors'], Path('/usr/bin/python3').resolve()
    running, found = [], {}

    def sandbox(label, *command, held=()):
        control = root / label
        control.mkdir(mode=0o700)
        running.append(subprocess.Popen(
            ['/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--clearenv', '--ro-bind', '/usr', '/usr',
             '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev',
             '--bind', control, '/control', '--info-fd', '1', '--', *command],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, pass_fds=held, env={}))
        info = b''
        while not info.rstrip().endswith(b'}'):  # Bubblewrap writes it in pieces.
            check(select.select([running[-1].stdout], [], [], 10)[0], label + ' did not start')
            info += (chunk := os.read(running[-1].stdout.fileno(), 4096))
            check(chunk, label + ' ended early')
        return json.loads(info)['child-pid'], control / 'ready'

    def verdict(label, mode='none', held=(), wrap=lambda checker: checker, samples=2):
        init, ready = sandbox(label, '/usr/bin/python3', '-I', '-c', HOLDER, mode, held=held)
        until = time.monotonic() + 10
        while not ready.exists():
            check(time.monotonic() < until, label + ' not ready')
            time.sleep(0.01)
        namespace = os.readlink(f'/proc/{init}/ns/pid')
        inside = [int(pid) for pid in os.listdir('/proc') if pid.isdigit() and namespace_of(pid) == namespace]
        checker = wrap(Descriptors(python, namespace))
        try:
            for turn in range(samples):
                checker.turn, checker.init = turn, init
                checker.sample(inside)
        except RuntimeError as exc:
            check(str(exc).startswith('unexpected client descriptors: '), f'{label}: {exc}')
            found[label] = [link for _, _, link in json.loads(str(exc).split(': ', 1)[1])]
        else:
            found[label] = 'passed'

    def swapped(checker):
        # The descriptor names its real target, then another one, as if it was replaced during the check.
        real, calls = checker.pidfd_target, []

        def target(pid, name):
            calls.append(name)
            return real(pid, name) + (len(calls) % 2 == 0)
        checker.pidfd_target = target
        return checker

    def apart(checker):
        # In the second of three samples, that number holds a pidfd for a process in the sandbox.
        real = checker.pidfd_target
        checker.pidfd_target = lambda pid, name: checker.init if checker.turn == 1 else real(pid, name)
        return checker

    def exited_at(turn):
        def wrap(checker):
            # In that one sample the target has exited. In the other it is the real one, running.
            real = checker.pidfd_target
            checker.pidfd_target = lambda pid, name: -1 if checker.turn == turn else real(pid, name)
            return checker
        return wrap

    def replaced(checker):
        # The number is listed as a pidfd, then read as standard input: no longer one.
        real = checker.pidfd_target
        checker.pidfd_target = lambda pid, name: real(pid, '0')
        return checker

    def exits(checker):
        # Each sample finds a running target that is gone by the second read.
        real, calls = checker.pidfd_target, []

        def target(pid, name):
            calls.append(name)
            return -1 if len(calls) % 2 == 0 else real(pid, name)
        checker.pidfd_target = target
        return checker

    def unreadable(checker):
        def target(pid, name):
            raise PermissionError('fixture')
        checker.pidfd_target = target
        return checker

    handles = []
    try:
        verdict('nothing-extra')
        verdict('own-child', 'own')
        running.append(subprocess.Popen(['/usr/bin/sleep', '30'], stdin=subprocess.DEVNULL, env={}))
        handles.append(os.pidfd_open(running[-1].pid))
        verdict('host-process', held=handles[-1:])
        handles.append(os.pidfd_open(sandbox('other', '/usr/bin/sleep', '30')[0]))
        verdict('other-sandbox', held=handles[-1:])
        verdict('exited-child', 'exited')
        verdict('exited-apart', 'exited', wrap=apart, samples=3)
        verdict('host-apart', held=handles[:1], wrap=apart, samples=3)
        verdict('exits-once', 'own', wrap=exits, samples=1)
        verdict('exits-twice', 'own', wrap=exits)
        for label, turn in (('live-then-exited', 1), ('exited-then-live', 0)):
            verdict('host-' + label, held=handles[:1], wrap=exited_at(turn))
            verdict('own-' + label, 'own', wrap=exited_at(turn))
        verdict('replaced', 'own', wrap=replaced)
        verdict('replaced-apart', 'own', wrap=lambda checker: apart(replaced(checker)), samples=3)
        verdict('host-exits-apart', held=handles[:1], wrap=lambda checker: apart(exits(checker)), samples=3)
        verdict('target-changes', 'own', wrap=swapped)
        verdict('target-unreadable', 'own', wrap=unreadable)
        handles.extend(os.pipe())
        verdict('pipe', held=handles[-1:])
    finally:
        for process in running:
            process.kill()
            process.wait()
            if process.stdout:
                process.stdout.close()
        for handle in handles:
            os.close(handle)
    pipe = found.pop('pipe')
    check(type(pipe) is list and len(pipe) == 1 and pipe[0].startswith('pipe:['), f'pipe: {pipe}')
    refused = ['anon_inode:[pidfd]']
    check(found == {'nothing-extra': 'passed', 'own-child': 'passed', 'host-process': refused, 'other-sandbox': refused,
                    'exited-child': refused, 'exited-apart': 'passed', 'host-apart': refused, 'exits-once': 'passed',
                    'exits-twice': refused, 'host-live-then-exited': refused, 'own-live-then-exited': 'passed',
                    'host-exited-then-live': refused, 'own-exited-then-live': 'passed', 'replaced': refused, 'replaced-apart': refused,
                    'host-exits-apart': refused, 'target-changes': refused, 'target-unreadable': refused}, f'pidfds: {found}')
    return {'passed': [label for label in found if found[label] == 'passed'],
            'refused': [*(label for label in found if found[label] != 'passed'), 'pipe']}


def namespace_of(pid):
    try:
        return os.readlink(f'/proc/{pid}/ns/pid')
    except OSError:
        return None


def exercise(client, node, scratch, case, check_pins):
    root = scratch / case
    root.mkdir(mode=0o700)
    if case == 'mcp':
        return {'case': case, **mcp(client, node, root, check_pins)}
    if case == 'pidfds':
        return {'case': case, **pidfds(root)}
    return {'case': case, **runtime(client, node, root, check_pins, case == 'runtime-changed')}


if __name__ == '__main__':
    chained['main'](__doc__, 'strict-chained-evidence-', exercise, CASES)
