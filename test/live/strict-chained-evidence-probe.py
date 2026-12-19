#!/usr/bin/python3
"""Opt-in chained-run evidence (#99): an MCP server outside the sandbox, and a runtime that changes during the run.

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
from types import SimpleNamespace

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
chained = runpy.run_path(str(HERE / 'strict-chained-run-probe.py'))
check, Launcher, fill = chained['check'], chained['ChainedLauncher'], chained['exercise']
CASES = ('mcp', 'runtime-same', 'runtime-changed')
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
            (control / 'mcp.json').write_text(json.dumps({'mcpServers': {
                'outside': {'type': 'http', 'url': f'http://127.0.0.1:{port}/mcp'},
                'command': {'command': '/usr/bin/python3', 'args': ['-I', str(server_file), str(stage), str(log)]}}}))
            return run(active)

        result = run_chained(client, node, root, 'finalize-mcp', check_pins, configure)
        # The host's own evidence: the server was up throughout and accepted nothing. The chained run compared the stage's files.
        check(server.poll() is None and not log.exists() and not (stage / 'mcp-wrote.txt').exists(), 'the MCP server was reached')
        servers = [{item['name']: item['status'] for item in listed} for listed in json.loads((control / 'mcp-servers').read_text())]
        check(servers == [{'outside': 'failed', 'command': 'failed', 'inside': 'connected'}], f'MCP servers: {servers}')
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
    """The kernel and filesystem can't be changed here, so substitute each field of the second receipt."""
    descriptor, worker = receipt['descriptor'], Launcher.finalization_worker
    run, real = SimpleNamespace(client=None, node=None, stage_path=None, receipt=receipt), worker.__globals__['runtime_receipt']
    for field in descriptor:
        worker.__globals__['runtime_receipt'] = lambda *_, field=field: {'descriptor': {**descriptor, field: 'other'}}
        try:
            worker(run, 1, 'retain-finalization-capture')
        except RuntimeError as exc:
            check(str(exc) == f'runtime changed between start and stop: {field}', f'{field}: {exc}')
        else:
            raise RuntimeError(f'a changed {field} was accepted')
        finally:
            worker.__globals__['runtime_receipt'] = real
    return len(descriptor)


def runtime(client, node, root, check_pins, changed):
    """Replace a disposable copy of Node after the fill, with the same bytes or one byte more."""
    copy, replacement = root / 'node', root / 'node-replacement'
    shutil.copy(node, copy)

    def replace(run, active):
        done = run(active)
        shutil.copy(node, replacement)
        if changed:
            with replacement.open('ab') as stream:
                stream.write(b'\0')
        replacement.replace(copy)
        return done

    try:
        result = run_chained(client, copy, root, 'finalize', check_pins, replace)
    except RuntimeError as exc:
        check(changed and str(exc) == 'runtime changed between start and stop: node_sha256', f'unexpected refusal: {exc}')
    else:
        check(not changed, 'a changed runtime was accepted')
        return {'outcome': result['outcome'], 'outputVersion': result['outputVersion'], 'runtimeReceipt': result['runtimeReceipt'],
                'substitutedFieldsRefused': every_field_refuses(result['runtimeReceipt'])}
    found = json.loads(subprocess.run([node, HERE / 'strict-launcher-kill-check.mjs', root / 'finalize', root / 'copy'], env={},
                                      stdin=subprocess.DEVNULL, capture_output=True, timeout=20, check=True).stdout)
    check(found['admissions'] == 'revoked' and found['activeGeneration'] == 1 and found['receipts'] == 0 and not found['otherCaptures']
          and not found['published'] and found['finalization'] == 'COMPLETION_STOP', f'left: {found}')
    return {'outcome': 'refused', 'changed': ['node_sha256'], 'receipts': 0, 'published': False}


def exercise(client, node, scratch, case, check_pins):
    root = scratch / case
    root.mkdir(mode=0o700)
    if case == 'mcp':
        return {'case': case, **mcp(client, node, root, check_pins)}
    return {'case': case, **runtime(client, node, root, check_pins, case == 'runtime-changed')}


if __name__ == '__main__':
    chained['main'](__doc__, 'strict-chained-evidence-', exercise, CASES)
