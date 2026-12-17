import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { parseRecordedLine, readOperatorApproval } from './live/strict-operator-terminal-input.mjs';
import { resultPacket } from './live/strict-real-seat-launcher.mjs';
import fs from 'node:fs';
import { REASK_MARGIN_MS, REASK_MIN_TIMEOUT_MS, REASK_QUIET_MS, STEP_DEADLINE_MS, WITHHELD_REPORT_LIMIT, approvalRecorder, parseWithheldLines, renderIdleWithheldNotice, renderWithheldReports, runNamespace } from './live/strict-real-seat-contained.mjs';
import { confirmAtTerminal, requireQuietTerminal } from './live/strict-real-seat-rehearsal.mjs';

const command = 'approve M3P8-4TWZ';
function fixture(options = {}) {
  const input = new EventEmitter(), output = new EventEmitter();
  Object.assign(input, { isTTY: true, isRaw: false, paused: true,
    isPaused() { return this.paused; }, pause() { this.paused = true; },
    resume() { this.paused = false; }, setRawMode(value) { this.isRaw = value; } });
  let text = '', calls = [];
  Object.assign(output, { isTTY: true, write(value) { text += value; } });
  const args = { input, output, interactive: () => true,
    console: { banner: 'CONTROL', async handle(value) { calls.push(value); return ['Recorded: approve']; } },
    committed: () => true, timeout: 1000, ...options };
  const promise = readOperatorApproval(args);
  const feed = (value) => input.emit('data', Buffer.from(value));
  async function result(expected) {
    assert.equal(await promise, expected);
    assert.equal(input.isRaw, false);
    assert.equal(input.paused, true);
    assert.equal(input.listenerCount('data'), 0);
    assert.equal(input.listenerCount('error'), 0);
    assert.ok(text.endsWith('\x1b[?2004l'));
    assert.ok(!text.includes('M3P8-4TWZ'));
  }
  return { input, output, calls, promise, feed, result, text: () => text };
}

test('typed bursts require Enter and authoritative commit, without echo', async () => {
  const f = fixture();
  f.feed(command);
  assert.deepEqual(f.calls, []);
  f.feed('\r\n');
  await f.result(true);
  assert.deepEqual(f.calls, [command]);
  const split = fixture();
  split.feed(command + '\r');
  split.feed('\n');
  await split.result(true);
  const rejected = fixture({ committed: () => false });
  rejected.feed(command + '\r');
  await rejected.result(false);
});

test('refuses paste, batches, other actions and incomplete cancellation', async () => {
  for (const bytes of [command + '\rstatus\r', command + '\rX',
    '\x1b[200~' + command + '\x1b[201~\r', 'reshape M3P8-4TWZ\r',
    'status\r', command + '\x03', '\x00\r']) {
    const f = fixture();
    f.feed(bytes);
    await f.result(false);
    assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  f.feed(command);
  f.input.emit('end');
  await f.result(false);
});

test('timeout, abort, loss of terminal identity and handler failure restore state', async () => {
  const timed = fixture({ timeout: 5 });
  timed.feed('approve');
  await timed.result(false);
  const abort = new AbortController();
  const cancelled = fixture({ signal: abort.signal });
  abort.abort();
  await cancelled.result(false);
  let live = true;
  const lost = fixture({ interactive: () => live });
  live = false;
  lost.feed(command + '\r');
  await lost.result(false);
  assert.deepEqual(lost.calls, []);
  const failed = fixture({ console: { banner: 'CONTROL', handle() { throw new Error('hidden'); } } });
  failed.feed(command + '\r');
  await failed.result(false);
});

test('queued second command cancels before an approval can be invoked', async () => {
  const f = fixture();
  f.feed(command + '\r');
  f.feed('status\r');
  await f.result(false);
  assert.deepEqual(f.calls, []);
});

function restartDriver(confirmAgent) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  const report = new PassThrough();
  child.stdio = [child.stdin, child.stdout, null, report];
  const output = [];
  const acks = [];
  child.stdin.on('data', (bytes) => acks.push(bytes.toString()));
  let prompt;
  const prompting = new Promise((resolve) => { prompt = resolve; });
  const run = runNamespace({
    scratch: '/fixture', review: { binding: {} },
    output: { write(text) { output.push(text); } }, client: {},
    control: { signal: new AbortController().signal, windowCurrent: () => true },
    confirmAgent: async (_text, signal) => {
      prompt();
      return confirmAgent(signal);
    },
  }, () => child);
  const stop = (status) => {
    child.emit('exit', status);
    child.stdout.end();
    report.end();
    child.emit('close', status);
  };
  child.stdout.write('1');
  return { prompting, run, stop, acks, report, output };
}

test('a failed driver aborts the pending confirmation and preserves its fixed outcome', { timeout: 2000 }, async () => {
  for (const [status, label] of [
    [40, 'interactive-agent-pane-closed'],
    [41, 'interactive-agent-input-refused'],
    [42, 'interactive-agent-not-ready'],
    [43, 'interactive-agent-channel-refused'],
    [44, 'interactive-agent-turn-missing'],
    [125, 'real-seat-cleanup-unproven'],
    [1, 'contained-restart-refused'],
  ]) {
    const fixture = restartDriver((signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(false), { once: true });
    }));
    const rejected = assert.rejects(fixture.run, { label });
    await fixture.prompting;
    fixture.stop(status);
    await rejected;
    assert.deepEqual(fixture.acks, []);
  }
});

test('only a valid private withheld record can supplement a fixed launcher refusal', { timeout: 2000 }, async () => {
  for (const [chunks, expected] of [
    [['1 osc ', '9\n'], /worker 1.*OSC.*9 withheld bytes/],
    [['1 osc 0\n2 csi 2\n'], /worker 1.*0 withheld bytes.*worker 2.*2 withheld bytes/s],
    [['1 osc 9\n1 osc 10\n'], null],
    [['1 osc 9\n2 csi 2\n2 escape 3\n'], null],
    [['2 osc 9007199254740992\n'], null],
    [['1 osc 9\n2 osc 1'], null],
  ]) {
    const fixture = restartDriver((signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(false), { once: true });
    }));
    const rejected = assert.rejects(fixture.run, { label: 'interactive-agent-pane-closed' });
    await fixture.prompting;
    for (const chunk of chunks) fixture.report.write(chunk);
    fixture.stop(40);
    await rejected;
    const text = fixture.output.join('');
    if (expected) assert.match(text, expected);
    else assert.doesNotMatch(text, /withheld bytes/);
    assert.deepEqual(fixture.acks, []);
  }
});

test('the private notice pipe drops excess bytes before copying and discards reports on error', { timeout: 2000 }, async () => {
  const invalidate = [
    (report) => {
      const excess = Buffer.alloc(WITHHELD_REPORT_LIMIT - 8 + 1);
      excess.copy = () => assert.fail('copied a chunk past the report limit');
      report.emit('data', excess);
    },
    (report) => report.emit('error', new Error('report pipe failed')),
  ];
  for (const rejectReport of invalidate) {
    const fixture = restartDriver((signal) => new Promise((resolve) => {
      signal.addEventListener('abort', () => resolve(false), { once: true });
    }));
    const rejected = assert.rejects(fixture.run, { label: 'interactive-agent-pane-closed' });
    await fixture.prompting;
    fixture.report.write('1 osc 9\n');
    rejectReport(fixture.report);
    fixture.report.write('2 csi 2\n');
    fixture.stop(40);
    await rejected;
    assert.doesNotMatch(fixture.output.join(''), /withheld bytes/);
    assert.deepEqual(fixture.acks, []);
  }
});

test('a closed agent pane is reported before queued output can be written', { skip: process.platform !== 'linux' }, () => {
  const entry = fileURLToPath(new URL('./live/strict-interactive-claude-relay.py', import.meta.url));
  const script = `
import runpy, socket, sys
from contextlib import ExitStack
module = runpy.run_path(sys.argv[1])
relay = object.__new__(module["AgentRelay"])
failure = module["RelayRefused"]
with ExitStack() as stack:
    relay.listener, listener_peer = socket.socketpair()
    stack.enter_context(relay.listener)
    stack.enter_context(listener_peer)
    relay.channel, other = socket.socketpair()
    stack.enter_context(relay.channel)
    stack.enter_context(other)
    relay.pane, pane = socket.socketpair()
    stack.enter_context(relay.pane)
    pane.close()
    relay.output = bytearray(b"fixture text")
    relay.send = bytearray()
    try:
        relay.poll(0.2)
    except failure as error:
        assert error.status == failure.PANE_CLOSED
    else:
        raise AssertionError("expected pane closure")
    assert relay.output == b"fixture text"
`;
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, entry], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('Option D quiet-stdin guard rejects missing input, buffered type-ahead, and driver exit, and counts quiet elapsed against step deadline', async () => {
  // 1. Missing input fails closed before printing idle notice or re-asking.
  {
    const calls = [];
    const f = interactiveDriver({
      input: null,
      now: () => 1_000,
      onConfirm: async (prompt, _sig, timeoutMs, report) => {
        calls.push({ prompt, timeoutMs });
        report.write('idle 1 csi 12\n');
        return true;
      },
    });
    f.child.stdout.write('\n1\n');
    await assert.rejects(f.run, (err) => err?.label === 'interactive-agent-witness-refused');
    assert.equal(calls.length, 1);
    assert.equal(f.output.some((line) => line.includes('The agent pane may be hiding output')), false);
    assert.equal(f.acks.join(''), '');
  }

  // 2. Buffered byte arriving before or during the 50 ms quiet window refuses without re-asking.
  {
    const calls = [];
    let f;
    f = interactiveDriver({
      quietMs: 40,
      now: () => 1_000,
      onConfirm: async (prompt, _sig, timeoutMs, report) => {
        calls.push({ prompt, timeoutMs });
        report.write('idle 1 osc 9\n');
        setTimeout(() => f.input.write('yes\n'), 5);
        return true;
      },
    });
    f.child.stdout.write('\n1\n');
    await assert.rejects(f.run, (err) => err?.label === 'interactive-agent-witness-refused');
    assert.equal(calls.length, 1);
    assert.equal(f.output.some((line) => line.includes('The agent pane may be hiding output')), false);
    assert.equal(f.acks.join(''), '');
  }

  // 3. Quiet check elapsed time counts against step deadline (now() after requireQuietTerminal).
  {
    const calls = [];
    let phase = 'arrive';
    const f = interactiveDriver({
      quietMs: 25,
      now: () => (phase === 'arrive' ? 1_000 : 1_000 + STEP_DEADLINE_MS['1'] - REASK_MARGIN_MS - REASK_MIN_TIMEOUT_MS + 1),
      onConfirm: async (_prompt, _sig, timeoutMs, report) => {
        calls.push(timeoutMs);
        if (calls.length === 1) {
          report.write('idle 1 csi 3\n');
          setTimeout(() => { phase = 'after_quiet'; }, 5);
        }
        return true;
      },
    });
    f.child.stdout.write('\n1\n');
    await assert.rejects(f.run, (err) => err?.label === 'interactive-agent-witness-refused');
    assert.equal(calls.length, 1);
    assert.ok(f.output.some((line) => line.includes('The agent pane may be hiding output for worker 1:')));
  }

  // 4. Driver exit during the quiet wait throws the driverEnded abort rather than witness-refused.
  {
    const f = interactiveDriver({
      quietMs: 500,
      now: () => 1_000,
      onConfirm: async (_prompt, _sig, _timeoutMs, report) => {
        report.write('idle 1 escape 4\n');
        setTimeout(() => f.child.emit('exit', 1, null), 10);
        return true;
      },
    });
    f.child.stdout.write('\n1\n');
    await assert.rejects(f.run, (err) => err?.name === 'AbortError');
  }
});

test('Option D re-ask forwards promptSignal, honors post-re-ask driverEnded abort, and clears idle state on malformed or over-limit fd-3 records', async () => {
  // 1. Re-ask receives promptSignal and aborts when driver exits mid-re-ask.
  {
    const signals = [];
    let abortedInCall2 = false;
    const f = interactiveDriver({
      quietMs: 10,
      now: () => 1_000,
      onConfirm: async (_prompt, signal, _timeoutMs, report) => {
        signals.push(signal);
        if (signals.length === 1) {
          report.write('idle 1 csi 7\n');
          return true;
        }
        return new Promise((resolve) => {
          signal?.addEventListener('abort', () => {
            abortedInCall2 = true;
            resolve(true); // Even resolving true after abort must fail on driverEnded.signal.throwIfAborted()
          }, { once: true });
          setTimeout(() => f.child.emit('exit', 1, null), 10);
        });
      },
    });
    f.child.stdout.write('\n1\n');
    await assert.rejects(f.run, (err) => err?.name === 'AbortError');
    assert.equal(signals.length, 2);
    assert.ok(signals[1] instanceof AbortSignal);
    assert.equal(abortedInCall2, true);
    assert.equal(f.acks.join(''), '');
  }

  // 2. Malformed line after a valid idle line clears idleByGen so no re-ask runs.
  {
    const calls = [];
    const f = interactiveDriver({
      quietMs: 5,
      now: () => 1_000,
      onConfirm: async (_prompt, _sig, _timeoutMs, report) => {
        calls.push(calls.length);
        if (calls.length === 1) {
          report.write('idle 1 csi 5\nbogus\n');
        }
        return true;
      },
    });
    f.child.stdin.on('data', () => {
      if (f.acks.length === 1) setImmediate(() => f.child.stdout.write('\n2\n'));
      else if (f.acks.length >= 2) setImmediate(() => { f.report.end(); f.child.emit('exit', 0, null); });
    });
    f.child.stdout.write('\n1\n');
    await f.run;
    assert.equal(calls.length, 2);
    assert.equal(f.output.some((line) => line.includes('The agent pane may be hiding output')), false);
  }

  // 3. Over-limit bytes after a valid idle line clear idleByGen so no re-ask runs.
  {
    const calls = [];
    const f = interactiveDriver({
      quietMs: 5,
      now: () => 1_000,
      onConfirm: async (_prompt, _sig, _timeoutMs, report) => {
        calls.push(calls.length);
        if (calls.length === 1) {
          report.write('idle 1 csi 5\n');
          report.write('x'.repeat(WITHHELD_REPORT_LIMIT));
        }
        return true;
      },
    });
    f.child.stdin.on('data', () => {
      if (f.acks.length === 1) setImmediate(() => f.child.stdout.write('\n2\n'));
      else if (f.acks.length >= 2) setImmediate(() => { f.report.end(); f.child.emit('exit', 0, null); });
    });
    f.child.stdout.write('\n1\n');
    await f.run;
    assert.equal(calls.length, 2);
    assert.equal(f.output.some((line) => line.includes('The agent pane may be hiding output')), false);
  }

  // 4. requireQuietTerminal standalone unit checks.
  {
    assert.equal(await requireQuietTerminal(null, 10), false);
    const pt = new PassThrough();
    assert.equal(await requireQuietTerminal(pt, -1), false);
    const ac = new AbortController();
    ac.abort();
    assert.equal(await requireQuietTerminal(pt, 10, ac.signal), false);
    assert.equal(await requireQuietTerminal(pt, 15), true);
  }
});

test('Option D real Linux PTY via pty.openpty() rejects buffered yes\\n after first yes\\n and accepts fresh yes\\n / rejects no\\n', { skip: process.platform !== 'linux' }, () => {
  const containedPath = fileURLToPath(new URL('./live/strict-real-seat-contained.mjs', import.meta.url));
  const rehearsalPath = fileURLToPath(new URL('./live/strict-real-seat-rehearsal.mjs', import.meta.url));
  const nodeRunner = `
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

const [containedFile, rehearsalFile, mode] = process.argv.slice(1);
const { REASK_QUIET_MS, runNamespace } = await import(pathToFileURL(containedFile).href);
const { confirmAtTerminal } = await import(pathToFileURL(rehearsalFile).href);

const cToPFd = Number(process.env.C_TO_P_FD);
const pToCFd = Number(process.env.P_TO_C_FD);
const child = new EventEmitter();
child.stdin = new PassThrough();
child.stdout = new PassThrough();
const report = new PassThrough();
child.stdio = [child.stdin, child.stdout, null, report];
let acks = '';
let confirmCalls = 0;
let firstConfirmed = false;

child.stdin.on('data', (b) => {
  acks += b.toString();
  if (acks === 'y') {
    setImmediate(() => child.stdout.write('\\n2\\n'));
  } else if (acks === 'yy') {
    setImmediate(() => {
      report.end();
      child.emit('exit', 0, null);
    });
  }
});

setTimeout(() => {
  report.write('idle 1 csi 12\\n');
  child.stdout.write('\\n1\\n');
}, 10);

const codePromise = runNamespace({
  scratch: '/fixture',
  review: { binding: {} },
  output: process.stdout,
  client: {},
  input: process.stdin,
  quietMs: REASK_QUIET_MS,
  control: {
    signal: new AbortController().signal,
    windowCurrent: () => true,
    confirmRestart: async () => {},
    confirmRetained: async () => {},
  },
  confirmAgent: async (prompt, signal, timeoutMs = 120_000) => {
    confirmCalls += 1;
    const ok = await confirmAtTerminal(process.stdin, process.stdout, prompt, timeoutMs, signal);
    if (confirmCalls === 1 && ok) {
      firstConfirmed = true;
      if (mode === 'buffered_yes') {
        // Tell Python PTY master that prompt 1 confirmed while stdin is paused; wait for it to push yes\\n into PTY.
        fs.writeSync(cToPFd, 'CONFIRMED1\\n');
        const ackBuf = Buffer.alloc(1);
        fs.readSync(pToCFd, ackBuf, 0, 1, null);
      }
    }
    return ok;
  },
}, () => child).then(() => 'OK', (err) => err?.label || err?.message || 'ERR');

const result = await codePromise;
process.stderr.write(JSON.stringify({ mode, result, confirmCalls, firstConfirmed, acks }) + '\\n');
`;

  const pyScript = `
import json, os, pty, select, subprocess, sys, time

node_bin, runner, contained, rehearsal, mode = sys.argv[1:6]
master_fd, slave_fd = pty.openpty()
c_to_p_r, c_to_p_w = os.pipe()
p_to_c_r, p_to_c_w = os.pipe()

env = dict(os.environ)
env["C_TO_P_FD"] = str(c_to_p_w)
env["P_TO_C_FD"] = str(p_to_c_r)
proc = subprocess.Popen(
    [node_bin, "--input-type=module", "-e", runner, contained, rehearsal, mode],
    stdin=slave_fd, stdout=slave_fd, stderr=subprocess.PIPE,
    pass_fds=(c_to_p_w, p_to_c_r),
    close_fds=True, env=env,
)
os.close(slave_fd)
os.close(c_to_p_w)
os.close(p_to_c_r)

out = b""
prompt_str = b"Did the separate agent pane show its expected reply? Type yes to continue."
notice_str = b"The agent pane may be hiding output for worker 1: the filter was inside CSI (12 withheld bytes) when output paused. Check the pane, then answer again."
prompts_seen = 0
sent_p1 = False
sent_p2 = False
sent_step2 = False
handled_buffered = False

deadline = time.monotonic() + 8.0
while time.monotonic() < deadline:
    rlist = [master_fd]
    if not handled_buffered:
        rlist.append(c_to_p_r)
    ready, _, _ = select.select(rlist, [], [], 0.05)
    if master_fd in ready:
        try:
            chunk = os.read(master_fd, 4096)
        except OSError:
            chunk = b""
        if chunk:
            out += chunk
            prompts_seen = out.count(prompt_str)
            if not sent_p1 and prompts_seen >= 1:
                sent_p1 = True
                time.sleep(0.02)
                os.write(master_fd, b"yes\\n")
            if mode in ("fresh_yes", "fresh_no") and not sent_p2 and prompts_seen >= 2 and notice_str in out:
                sent_p2 = True
                os.write(master_fd, b"yes\\n" if mode == "fresh_yes" else b"no\\n")
            if mode == "fresh_yes" and not sent_step2 and prompts_seen >= 3:
                sent_step2 = True
                os.write(master_fd, b"yes\\n")
    if c_to_p_r in ready:
        sig = os.read(c_to_p_r, 64)
        if b"CONFIRMED1" in sig and not handled_buffered:
            handled_buffered = True
            os.write(master_fd, b"yes\\n")
            time.sleep(0.02)
            os.write(p_to_c_w, b"x")
    if proc.poll() is not None and not ready:
        break

_, err = proc.communicate(timeout=5)
os.close(master_fd)
os.close(c_to_p_r)
os.close(p_to_c_w)
text = out.decode("utf-8", "replace")
payload = json.loads(err.decode("utf-8").strip().splitlines()[-1])
payload["promptsSeen"] = text.count(prompt_str.decode())
payload["noticeSeen"] = notice_str.decode() in text
print(json.dumps(payload))
`;

  for (const mode of ['buffered_yes', 'fresh_yes', 'fresh_no']) {
    const res = spawnSync('/usr/bin/python3', ['-I', '-c', pyScript, process.execPath, nodeRunner, containedPath, rehearsalPath, mode], {
      encoding: 'utf8',
      timeout: 12000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout.trim());
    if (mode === 'buffered_yes') {
      assert.equal(data.firstConfirmed, true);
      assert.equal(data.confirmCalls, 1);
      assert.equal(data.promptsSeen, 1);
      assert.equal(data.noticeSeen, false);
      assert.equal(data.result, 'interactive-agent-witness-refused');
      assert.equal(data.acks, '');
    } else if (mode === 'fresh_yes') {
      assert.equal(data.firstConfirmed, true);
      assert.equal(data.confirmCalls, 3);
      assert.equal(data.promptsSeen, 3);
      assert.equal(data.noticeSeen, true);
      assert.equal(data.result, 'OK');
      assert.equal(data.acks, 'yy');
    } else if (mode === 'fresh_no') {
      assert.equal(data.firstConfirmed, true);
      assert.equal(data.confirmCalls, 2);
      assert.equal(data.promptsSeen, 2);
      assert.equal(data.noticeSeen, true);
      assert.equal(data.result, 'interactive-agent-witness-refused');
      assert.equal(data.acks, '');
    }
  }
});

// #78 sts-1j7b: after a commit the operator sees the console's Recorded line.
const RECORDED_LINE = 'Recorded: approve · shape 0123456789ab… · capture fedcba987654… · revision 1 · 2026-12-12T01:02:03.456Z.';

test('a commit echoes the console Recorded line before the prompt closes, and reports it', async () => {
  const seen = [];
  const f = fixture({
    console: { banner: 'CONTROL', async handle() { return [RECORDED_LINE]; } },
    onRecorded: (value) => seen.push(value),
  });
  f.feed(command + '\r');
  await f.result(true);
  assert.ok(f.text().endsWith(`${RECORDED_LINE}\r\n\x1b[?2004l`), 'the Recorded line is shown to the operator');
  assert.equal(seen.length, 1);
  assert.deepEqual({ ...seen[0] }, { line: RECORDED_LINE, action: 'approve', shapePrefix: '0123456789ab',
    capturePrefix: 'fedcba987654', revision: 1, at: '2026-12-12T01:02:03.456Z' });
});

test('no echo without an authoritative commit or a well-formed Recorded line; the result is unchanged', async () => {
  for (const [options, expected] of [
    [{ committed: () => false }, false],
    [{ console: { banner: 'CONTROL', async handle() { return ['Recorded: approve']; } } }, true],
    [{ console: { banner: 'CONTROL', async handle() { return [RECORDED_LINE, 'extra']; } } }, true],
    [{ onRecorded: () => { throw new Error('caller failed'); } }, true],
  ]) {
    const seen = [];
    const f = fixture({ console: { banner: 'CONTROL', async handle() { return [RECORDED_LINE]; } },
      onRecorded: (value) => seen.push(value), ...options });
    f.feed(command + '\r');
    await f.result(expected);
    if (!options.onRecorded) {
      assert.equal(f.text().includes('Recorded: approve ·'), false);
      assert.deepEqual(seen, []);
    }
  }
});

test('parseRecordedLine accepts only the console commit line', () => {
  assert.equal(parseRecordedLine([RECORDED_LINE]).revision, 1);
  assert.equal(parseRecordedLine([RECORDED_LINE.replace('.456Z', 'Z')]).at, '2026-12-12T01:02:03Z');
  for (const lines of [null, [], [RECORDED_LINE, RECORDED_LINE], [RECORDED_LINE.replace('approve', 'reshape')],
    [RECORDED_LINE.replace('0123456789ab', '0123456789AB')], [RECORDED_LINE.replace('revision 1', 'revision 0')],
    [RECORDED_LINE.slice(0, -1)], [`${RECORDED_LINE}\n`], [RECORDED_LINE.replace('…', '...')]]) {
    assert.equal(parseRecordedLine(lines), null, JSON.stringify(lines));
  }
});

test('the result packet carries the Recorded fields only with the success code', () => {
  const recorded = parseRecordedLine([RECORDED_LINE]);
  assert.equal(resultPacket('done-passed', 'done-passed', recorded),
    'done-passed\nrecorded approve 0123456789ab fedcba987654 1 2026-12-12T01:02:03.456Z\n');
  assert.equal(resultPacket('some-refusal', 'done-passed', recorded), 'some-refusal\n');
  assert.equal(resultPacket('done-passed', 'done-passed', null), 'done-passed\n');
});

test('the Python wrapper parses the packet into the JSON recorded field', { skip: process.platform !== 'linux' }, () => {
  const entry = fileURLToPath(new URL('./live/strict-real-seat-launcher.py', import.meta.url));
  const recorded = parseRecordedLine([RECORDED_LINE]);
  const cases = [
    resultPacket('ok-code', 'ok-code', recorded),
    resultPacket('ok-code', 'ok-code', null),
    'other-code\nrecorded approve 0123456789ab fedcba987654 1 2026-12-12T01:02:03.456Z\n',
    resultPacket('ok-code', 'ok-code', recorded) + 'x\n',
    resultPacket('ok-code', 'ok-code', recorded).replace('0123456789ab', '0123456789AB'),
  ];
  const script = `
import json, runpy, sys
module = runpy.run_path(sys.argv[1])
print(json.dumps([module["parse_packet"](case.encode("utf-8"), "ok-code") for case in json.loads(sys.argv[2])]))
`;
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, entry, JSON.stringify(cases)], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [
    ['ok-code', { action: 'approve', shapePrefix: '0123456789ab', capturePrefix: 'fedcba987654', revision: 1, at: '2026-12-12T01:02:03.456Z' }],
    ['ok-code', null],
    null,
    null,
    null,
  ]);
});

test('parseRecordedLine refuses terminal controls anywhere, including the time field', () => {
  for (const line of [
    RECORDED_LINE.replace('2026-12-12T01:02:03.456Z', '2026-12-12T01:02:03.456Z\x1b]0;spoof\x07'),
    RECORDED_LINE.replace('2026-12-12T01:02:03.456Z', '\x1b[2J2026-12-12T01:02:03.456Z'),
    RECORDED_LINE.replace('Recorded: ', 'Recorded:\x1b[1m '),
    RECORDED_LINE.replace('revision 1', 'revision 1\r'),
    `${RECORDED_LINE}\rRecorded: approve`,
    `\r${RECORDED_LINE}`,
  ]) assert.equal(parseRecordedLine([line]), null, JSON.stringify(line));
});

test('a failing echo write is not fatal: approval still returns true', async () => {
  for (const mode of ['throw', 'error-event']) {
    const seen = [];
    const f = fixture({
      console: { banner: 'CONTROL', async handle() { return [RECORDED_LINE]; } },
      onRecorded: (value) => seen.push(value),
    });
    const write = f.output.write;
    f.output.write = function (value) {
      if (String(value).startsWith('Recorded:')) {
        if (mode === 'throw') throw new Error('terminal write failed');
        this.emit('error', new Error('terminal write failed'));
        return false;
      }
      return write.call(this, value);
    };
    f.feed(command + '\r');
    await f.result(true);
    assert.equal(seen.length, 1, `${mode}: the parsed line still reaches the caller`);
  }
});

test('approvalRecorder keeps the parsed Recorded line for the result packet', () => {
  const recorder = approvalRecorder();
  assert.equal(recorder.recorded(), null);
  for (const bad of [null, 'Recorded: approve', { ...parseRecordedLine([RECORDED_LINE]), action: 'reshape' },
    { ...parseRecordedLine([RECORDED_LINE]), revision: 0 }, { ...parseRecordedLine([RECORDED_LINE]), shapePrefix: 'XYZ' }]) {
    recorder.onRecorded(bad);
    assert.equal(recorder.recorded(), null, JSON.stringify(bad));
  }
  const recorded = parseRecordedLine([RECORDED_LINE]);
  recorder.onRecorded(recorded);
  assert.equal(recorder.recorded(), recorded);
  assert.equal(resultPacket('ok', 'ok', recorder.recorded()),
    'ok\nrecorded approve 0123456789ab fedcba987654 1 2026-12-12T01:02:03.456Z\n');
});

test('configureContainedRun wires its recorder into readOperatorApproval and the result', () => {
  const source = fs.readFileSync(new URL('./live/strict-real-seat-contained.mjs', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('export function configureContainedRun('));
  assert.match(body, /const recorder = approvalRecorder\(\);/);
  assert.match(body, /recorded: recorder\.recorded,/);
  assert.match(body, /readOperatorApproval\(\{[^}]*onRecorded: recorder\.onRecorded,[^}]*\}\)/s);
  assert.match(body, /runNamespace\(\{[^}]*\binput\b,[^}]*\}\)/s);
});

test('renderWithheldReports keeps end reports when valid idle records appear and rejects malformed idle lines', () => {
  const chunks = [];
  renderWithheldReports(Buffer.from('idle 1 osc 9\n1 osc 12\nidle 2 csi 4\n2 csi 7\n'), { write: (s) => chunks.push(s) });
  assert.deepEqual(chunks, [
    'Agent pane output may be incomplete for worker 1. The filter ended inside OSC with 12 withheld bytes.\n',
    'Agent pane output may be incomplete for worker 2. The filter ended inside CSI with 7 withheld bytes.\n',
  ]);
  for (const bad of [
    'idle 1 osc 9\nidle 1 osc 10\n1 osc 12\n',
    'idle 2 osc 9\nidle 1 osc 10\n1 osc 12\n',
    '1 osc 12\nidle 1 csi 4\n',
    'idle 2 osc 9\n1 osc 12\n',
    'idle 3 osc 9\n1 osc 12\n',
    'idle 1 bogus 9\n1 osc 12\n',
    'idle 1 osc 9007199254740992\n1 osc 12\n',
    'idle 1 osc 9\n2 csi 2\n1 osc 1\n',
  ]) {
    const out = [];
    renderWithheldReports(Buffer.from(bad), { write: (s) => out.push(s) });
    assert.deepEqual(out, [], bad);
    assert.equal(parseWithheldLines(bad.trimEnd().split('\n')), null, bad);
  }
  // 4 maximum-length records (114 bytes <= 128 WITHHELD_REPORT_LIMIT) fit and parse cleanly.
  const maxLines = [
    'idle 1 escape 9007199254740991',
    '1 escape 9007199254740991',
    'idle 2 escape 9007199254740991',
    '2 escape 9007199254740991',
  ];
  const maxBuf = Buffer.from(`${maxLines.join('\n')}\n`, 'latin1');
  assert.equal(maxBuf.length, 114);
  assert.ok(maxBuf.length <= WITHHELD_REPORT_LIMIT);
  const maxOut = [];
  renderWithheldReports(maxBuf, { write: (s) => maxOut.push(s) });
  assert.equal(maxOut.length, 2);
});

test('renderIdleWithheldNotice formats 0, 1, and multi-byte paused notices cleanly', () => {
  assert.equal(
    renderIdleWithheldNotice(1, 'escape', 0),
    'The agent pane may be hiding output for worker 1: the filter was inside ESCAPE when output paused. Check the pane, then answer again.\n',
  );
  assert.equal(
    renderIdleWithheldNotice(1, 'csi', 1),
    'The agent pane may be hiding output for worker 1: the filter was inside CSI (1 withheld byte) when output paused. Check the pane, then answer again.\n',
  );
  assert.equal(
    renderIdleWithheldNotice(2, 'osc', 9),
    'The agent pane may be hiding output for worker 2: the filter was inside OSC (9 withheld bytes) when output paused. Check the pane, then answer again.\n',
  );
});

function interactiveDriver({ now, input = new PassThrough(), quietMs, confirmRestart, confirmRetained, onConfirm }) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  const report = new PassThrough();
  child.stdio = [child.stdin, child.stdout, null, report];
  const output = [];
  const acks = [];
  child.stdin.on('data', (bytes) => acks.push(bytes.toString()));
  const run = runNamespace({
    scratch: '/fixture', review: { binding: {} },
    output: { write(text) { output.push(text); } }, client: {},
    input, ...(quietMs === undefined ? {} : { quietMs }), now,
    control: {
      signal: new AbortController().signal,
      windowCurrent: () => true,
      confirmRestart: async () => { if (confirmRestart) await confirmRestart(child); },
      confirmRetained: async () => { if (confirmRetained) await confirmRetained(child); },
    },
    confirmAgent: (prompt, signal, timeoutMs) => onConfirm(prompt, signal, timeoutMs, report),
  }, () => child);
  return { child, report, input, output, acks, run };
}

test('Option D step 1 prints idle notice after first yes, re-asks with remaining budget, and refuses without re-asking on no', { timeout: 2000 }, async () => {
  // Re-ask accepted -> advances through R and 2 cleanly.
  let clock = 1000;
  const calls = [];
  const f = interactiveDriver({
    now: () => clock,
    confirmRestart: async (child) => { setImmediate(() => child.stdout.write('2')); },
    onConfirm: async (prompt, _signal, timeoutMs, report) => {
      calls.push({ step: calls.length + 1, prompt, timeoutMs });
      if (calls.length === 1) {
        report.write('idle 1 osc 9\n');
        clock += 5000;
        return true;
      }
      if (calls.length === 2) {
        clock += 1000;
        setImmediate(() => f.child.stdout.write('R'));
        return true;
      }
      setImmediate(() => {
        f.child.emit('exit', 0);
        f.child.stdout.end();
        f.report.end();
        f.child.emit('close', 0);
      });
      return true;
    },
  });
  f.child.stdout.write('1');
  await f.run;
  assert.equal(calls.length, 3);
  assert.equal(calls[1].timeoutMs, Math.min(120_000, STEP_DEADLINE_MS['1'] - 5000 - REASK_MARGIN_MS));
  assert.equal(f.acks.join(''), 'yyy');
  assert.ok(f.output.includes('The agent pane may be hiding output for worker 1: the filter was inside OSC (9 withheld bytes) when output paused. Check the pane, then answer again.\n'));

  // Second answer false -> refuses with no y written.
  let clock2 = 1000;
  const calls2 = [];
  const f2 = interactiveDriver({
    now: () => clock2,
    onConfirm: async (_p, _s, timeoutMs, report) => {
      calls2.push(timeoutMs);
      if (calls2.length === 1) { report.write('idle 1 csi 4\n'); clock2 += 2000; return true; }
      setImmediate(() => { f2.child.emit('exit', 1); f2.child.stdout.end(); f2.report.end(); f2.child.emit('close', 1); });
      return false;
    },
  });
  f2.child.stdout.write('1');
  await assert.rejects(f2.run, { label: 'interactive-agent-witness-refused' });
  assert.equal(calls2.length, 2);
  assert.deepEqual(f2.acks, []);

  // First answer false -> never prints idle notice or re-asks.
  let clock3 = 1000;
  const calls3 = [];
  const f3 = interactiveDriver({
    now: () => clock3,
    onConfirm: async (_p, _s, timeoutMs, report) => {
      calls3.push(timeoutMs);
      report.write('idle 1 csi 4\n');
      setImmediate(() => { f3.child.emit('exit', 1); f3.child.stdout.end(); f3.report.end(); f3.child.emit('close', 1); });
      return false;
    },
  });
  f3.child.stdout.write('1');
  await assert.rejects(f3.run, { label: 'interactive-agent-witness-refused' });
  assert.equal(calls3.length, 1);
  assert.equal(f3.output.some((line) => line.includes('hiding output')), false);
  assert.deepEqual(f3.acks, []);
});

test('Option D step 2 counts confirmRetained elapsed time and refuses without re-ask when under margin', { timeout: 2000 }, async () => {
  let clock = 5000;
  const step2Calls = [];
  const f = interactiveDriver({
    now: () => clock,
    confirmRestart: async (child) => { setImmediate(() => { clock += 1000; child.stdout.write('2'); }); },
    confirmRetained: async () => { clock += 200_000; },
    onConfirm: async (_p, _s, timeoutMs, report) => {
      if (timeoutMs === undefined && !f.acks.includes('y')) {
        setImmediate(() => f.child.stdout.write('R'));
        return true;
      }
      step2Calls.push(timeoutMs);
      report.write('idle 2 dcs 14\n');
      clock += STEP_DEADLINE_MS['2'] - 200_000 - REASK_MARGIN_MS - REASK_MIN_TIMEOUT_MS + 1;
      setImmediate(() => { f.child.emit('exit', 1); f.child.stdout.end(); f.report.end(); f.child.emit('close', 1); });
      return true;
    },
  });
  f.child.stdout.write('1');
  await assert.rejects(f.run, { label: 'interactive-agent-witness-refused' });
  assert.equal(step2Calls.length, 1, 'did not re-ask when under remaining time margin');
  assert.equal(f.acks.join(''), 'yy');
  assert.ok(f.output.includes('The agent pane may be hiding output for worker 2: the filter was inside DCS (14 withheld bytes) when output paused. Check the pane, then answer again.\n'));
});

test('Option D step 2 caps re-ask timeout at 120s and handles 4 maximum-length fd-3 records within WITHHELD_REPORT_LIMIT', { timeout: 2000 }, async () => {
  let clock = 5000;
  let callCount = 0;
  const step2Timeouts = [];
  const f = interactiveDriver({
    now: () => clock,
    confirmRestart: async (child) => { setImmediate(() => { child.stdout.write('2'); }); },
    onConfirm: async (_p, _s, timeoutMs, report) => {
      callCount++;
      if (callCount === 1) {
        report.write('idle 1 escape 9007199254740991\n');
        return true;
      }
      if (callCount === 2) {
        report.write('1 escape 9007199254740991\n');
        setImmediate(() => f.child.stdout.write('R'));
        return true;
      }
      step2Timeouts.push(timeoutMs);
      if (callCount === 3) {
        report.write('idle 2 escape 9007199254740991\n');
        clock += 1000;
        return true;
      }
      report.write('2 escape 9007199254740991\n');
      setImmediate(() => { f.child.emit('exit', 0); f.child.stdout.end(); f.report.end(); f.child.emit('close', 0); });
      return true;
    },
  });
  f.child.stdout.write('1');
  await f.run;
  assert.equal(callCount, 4);
  assert.deepEqual(step2Timeouts, [undefined, 120_000]);
  assert.equal(f.acks.join(''), 'yyy');
  assert.ok(f.output.includes('Agent pane output may be incomplete for worker 1. The filter ended inside ESCAPE with 9007199254740991 withheld bytes.\n'));
  assert.ok(f.output.includes('Agent pane output may be incomplete for worker 2. The filter ended inside ESCAPE with 9007199254740991 withheld bytes.\n'));
});

test('strict-real-seat-restart.py report_idle writes idle <gen> <kind> <count> on fd 3, wires report_idle into AgentRelay, and matches STEP_DEADLINE_MS', { skip: process.platform !== 'linux' }, () => {
  const entry = fileURLToPath(new URL('./live/strict-real-seat-restart.py', import.meta.url));
  const restartSrc = fs.readFileSync(entry, 'utf8');
  const m1 = /ask\(b"1",\s*timeout=(\d+)\b/.exec(restartSrc);
  const m2 = /ask\(b"2",\s*timeout=(\d+)\b/.exec(restartSrc);
  assert.ok(m1 && m2, 'expected literal step 1/2 ask() timeouts in strict-real-seat-restart.py');
  assert.equal(STEP_DEADLINE_MS['1'], Number(m1[1]) * 1000);
  assert.equal(STEP_DEADLINE_MS['2'], Number(m2[1]) * 1000);

  const script = `
import os, pathlib, runpy, sys
m = runpy.run_path(sys.argv[1])
r_fd, w_fd = os.pipe()
if r_fd == 3:
    r_fd = os.dup(r_fd)
    os.close(3)
if w_fd != 3:
    os.dup2(w_fd, 3)
    os.close(w_fd)
m["report_idle"](1, ("csi", 42))
m["report_idle"](2, ("osc", 7))
m["report_idle"](3, ("escape", 5))
os.close(3)
data = os.read(r_fd, 256).decode("ascii")
os.close(r_fd)
assert data == "idle 1 csi 42\\nidle 2 osc 7\\n", repr(data)

class StopEarly(Exception): pass
captured = {}
m["admission"]["read_runtime_selection"] = lambda _: {}
m["admission"]["runtime_check"] = lambda *a, **kw: (lambda: None)
m["OperatorLauncher"] = lambda *a, **kw: type("L", (), {"close": lambda self: None})()
m["interactive"]["pin_client"] = lambda *a: "pinned"
def fake_relay(*args, **kwargs):
    captured["args"] = args
    captured["kwargs"] = kwargs
    raise StopEarly()
m["interactive"]["AgentRelay"] = fake_relay
try:
    m["exercise"](pathlib.Path("/tmp"), "node", "runtime", "pin", "rev", "cap", profile=("cli", "epin", (1, 1, 1)))
except StopEarly:
    pass
assert captured["args"][4] is m["report_withheld"]
assert captured["kwargs"].get("report_idle") is m["report_idle"]
`;
  const child = spawnSync('/usr/bin/python3', ['-I', '-c', script, entry], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});

test('Option D quiet-stdin guard rejects missing input, buffered type-ahead, and driver exit, and counts quiet elapsed against step deadline', async () => {
  // 1. Missing input fails closed before printing idle notice or re-asking.
  {
    const calls = [];
    const f = interactiveDriver({
      input: null,
      now: () => 1_000,
      onConfirm: async (prompt, _sig, timeoutMs, report) => {
        calls.push({ prompt, timeoutMs });
        report.write('idle 1 csi 12\n');
        return true;
      },
    });
    f.child.stdout.write('\n1\n');
    await assert.rejects(f.run, (err) => err?.label === 'interactive-agent-witness-refused');
    assert.equal(calls.length, 1);
    assert.equal(f.output.some((line) => line.includes('The agent pane may be hiding output')), false);
    assert.equal(f.acks.join(''), '');
  }

  // 2. Buffered byte arriving before or during the 50 ms quiet window refuses without re-asking.
  {
    const calls = [];
    let f;
    f = interactiveDriver({
      quietMs: 40,
      now: () => 1_000,
      onConfirm: async (prompt, _sig, timeoutMs, report) => {
        calls.push({ prompt, timeoutMs });
        report.write('idle 1 osc 9\n');
        setTimeout(() => f.input.write('yes\n'), 5);
        return true;
      },
    });
    f.child.stdout.write('\n1\n');
    await assert.rejects(f.run, (err) => err?.label === 'interactive-agent-witness-refused');
    assert.equal(calls.length, 1);
    assert.equal(f.output.some((line) => line.includes('The agent pane may be hiding output')), false);
    assert.equal(f.acks.join(''), '');
  }

  // 3. Quiet check elapsed time counts against step deadline (now() after requireQuietTerminal).
  {
    const calls = [];
    let phase = 'arrive';
    const f = interactiveDriver({
      quietMs: 25,
      now: () => (phase === 'arrive' ? 1_000 : 1_000 + STEP_DEADLINE_MS['1'] - REASK_MARGIN_MS - REASK_MIN_TIMEOUT_MS + 1),
      onConfirm: async (_prompt, _sig, timeoutMs, report) => {
        calls.push(timeoutMs);
        if (calls.length === 1) {
          report.write('idle 1 csi 3\n');
          setTimeout(() => { phase = 'after_quiet'; }, 5);
        }
        return true;
      },
    });
    f.child.stdout.write('\n1\n');
    await assert.rejects(f.run, (err) => err?.label === 'interactive-agent-witness-refused');
    assert.equal(calls.length, 1);
    assert.ok(f.output.some((line) => line.includes('The agent pane may be hiding output for worker 1:')));
  }

  // 4. Driver exit during the quiet wait throws the driverEnded abort rather than witness-refused.
  {
    const f = interactiveDriver({
      quietMs: 500,
      now: () => 1_000,
      onConfirm: async (_prompt, _sig, _timeoutMs, report) => {
        report.write('idle 1 escape 4\n');
        setTimeout(() => f.child.emit('exit', 1, null), 10);
        return true;
      },
    });
    f.child.stdout.write('\n1\n');
    await assert.rejects(f.run, (err) => err?.name === 'AbortError');
  }
});

test('Option D re-ask forwards promptSignal, honors post-re-ask driverEnded abort, and clears idle state on malformed or over-limit fd-3 records', async () => {
  // 1. Re-ask receives promptSignal and aborts when driver exits mid-re-ask.
  {
    const signals = [];
    let abortedInCall2 = false;
    const f = interactiveDriver({
      quietMs: 10,
      now: () => 1_000,
      onConfirm: async (_prompt, signal, _timeoutMs, report) => {
        signals.push(signal);
        if (signals.length === 1) {
          report.write('idle 1 csi 7\n');
          return true;
        }
        return new Promise((resolve) => {
          signal?.addEventListener('abort', () => {
            abortedInCall2 = true;
            resolve(true); // Even resolving true after abort must fail on driverEnded.signal.throwIfAborted()
          }, { once: true });
          setTimeout(() => f.child.emit('exit', 1, null), 10);
        });
      },
    });
    f.child.stdout.write('\n1\n');
    await assert.rejects(f.run, (err) => err?.name === 'AbortError');
    assert.equal(signals.length, 2);
    assert.ok(signals[1] instanceof AbortSignal);
    assert.equal(abortedInCall2, true);
    assert.equal(f.acks.join(''), '');
  }

  // 2. Malformed line after a valid idle line clears idleByGen so no re-ask runs.
  {
    const calls = [];
    const f = interactiveDriver({
      quietMs: 5,
      now: () => 1_000,
      onConfirm: async (_prompt, _sig, _timeoutMs, report) => {
        calls.push(calls.length);
        if (calls.length === 1) {
          report.write('idle 1 csi 5\nbogus\n');
        }
        return true;
      },
    });
    f.child.stdin.on('data', () => {
      if (f.acks.length === 1) setImmediate(() => f.child.stdout.write('\n2\n'));
      else if (f.acks.length >= 2) setImmediate(() => { f.report.end(); f.child.emit('exit', 0, null); });
    });
    f.child.stdout.write('\n1\n');
    await f.run;
    assert.equal(calls.length, 2);
    assert.equal(f.output.some((line) => line.includes('The agent pane may be hiding output')), false);
  }

  // 3. Over-limit bytes after a valid idle line clear idleByGen so no re-ask runs.
  {
    const calls = [];
    const f = interactiveDriver({
      quietMs: 5,
      now: () => 1_000,
      onConfirm: async (_prompt, _sig, _timeoutMs, report) => {
        calls.push(calls.length);
        if (calls.length === 1) {
          report.write('idle 1 csi 5\n');
          report.write('x'.repeat(WITHHELD_REPORT_LIMIT));
        }
        return true;
      },
    });
    f.child.stdin.on('data', () => {
      if (f.acks.length === 1) setImmediate(() => f.child.stdout.write('\n2\n'));
      else if (f.acks.length >= 2) setImmediate(() => { f.report.end(); f.child.emit('exit', 0, null); });
    });
    f.child.stdout.write('\n1\n');
    await f.run;
    assert.equal(calls.length, 2);
    assert.equal(f.output.some((line) => line.includes('The agent pane may be hiding output')), false);
  }

  // 4. requireQuietTerminal standalone unit checks.
  {
    assert.equal(await requireQuietTerminal(null, 10), false);
    const pt = new PassThrough();
    assert.equal(await requireQuietTerminal(pt, -1), false);
    const ac = new AbortController();
    ac.abort();
    assert.equal(await requireQuietTerminal(pt, 10, ac.signal), false);
    assert.equal(await requireQuietTerminal(pt, 15), true);
  }
});

test('Option D real Linux PTY via pty.openpty() rejects buffered yes\\n after first yes\\n and accepts fresh yes\\n / rejects no\\n', { skip: process.platform !== 'linux' }, () => {
  const containedPath = fileURLToPath(new URL('./live/strict-real-seat-contained.mjs', import.meta.url));
  const rehearsalPath = fileURLToPath(new URL('./live/strict-real-seat-rehearsal.mjs', import.meta.url));
  const nodeRunner = `
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

const [containedFile, rehearsalFile, mode] = process.argv.slice(1);
const { REASK_QUIET_MS, runNamespace } = await import(pathToFileURL(containedFile).href);
const { confirmAtTerminal } = await import(pathToFileURL(rehearsalFile).href);

const cToPFd = Number(process.env.C_TO_P_FD);
const pToCFd = Number(process.env.P_TO_C_FD);
const child = new EventEmitter();
child.stdin = new PassThrough();
child.stdout = new PassThrough();
const report = new PassThrough();
child.stdio = [child.stdin, child.stdout, null, report];
let acks = '';
let confirmCalls = 0;
let firstConfirmed = false;

child.stdin.on('data', (b) => {
  acks += b.toString();
  if (acks === 'y') {
    setImmediate(() => child.stdout.write('\\n2\\n'));
  } else if (acks === 'yy') {
    setImmediate(() => {
      report.end();
      child.emit('exit', 0, null);
    });
  }
});

setTimeout(() => {
  report.write('idle 1 csi 12\\n');
  child.stdout.write('\\n1\\n');
}, 10);

const codePromise = runNamespace({
  scratch: '/fixture',
  review: { binding: {} },
  output: process.stdout,
  client: {},
  input: process.stdin,
  quietMs: REASK_QUIET_MS,
  control: {
    signal: new AbortController().signal,
    windowCurrent: () => true,
    confirmRestart: async () => {},
    confirmRetained: async () => {},
  },
  confirmAgent: async (prompt, signal, timeoutMs = 120_000) => {
    confirmCalls += 1;
    const ok = await confirmAtTerminal(process.stdin, process.stdout, prompt, timeoutMs, signal);
    if (confirmCalls === 1 && ok) {
      firstConfirmed = true;
      if (mode === 'buffered_yes') {
        // Tell Python PTY master that prompt 1 confirmed while stdin is paused; wait for it to push yes\\n into PTY.
        fs.writeSync(cToPFd, 'CONFIRMED1\\n');
        const ackBuf = Buffer.alloc(1);
        fs.readSync(pToCFd, ackBuf, 0, 1, null);
      }
    }
    return ok;
  },
}, () => child).then(() => 'OK', (err) => err?.label || err?.message || 'ERR');

const result = await codePromise;
process.stderr.write(JSON.stringify({ mode, result, confirmCalls, firstConfirmed, acks }) + '\\n');
`;

  const pyScript = `
import json, os, pty, select, subprocess, sys, time

node_bin, runner, contained, rehearsal, mode = sys.argv[1:6]
master_fd, slave_fd = pty.openpty()
c_to_p_r, c_to_p_w = os.pipe()
p_to_c_r, p_to_c_w = os.pipe()

env = dict(os.environ)
env["C_TO_P_FD"] = str(c_to_p_w)
env["P_TO_C_FD"] = str(p_to_c_r)
proc = subprocess.Popen(
    [node_bin, "--input-type=module", "-e", runner, contained, rehearsal, mode],
    stdin=slave_fd, stdout=slave_fd, stderr=subprocess.PIPE,
    pass_fds=(c_to_p_w, p_to_c_r),
    close_fds=True, env=env,
)
os.close(slave_fd)
os.close(c_to_p_w)
os.close(p_to_c_r)

out = b""
prompt_str = b"Did the separate agent pane show its expected reply? Type yes to continue."
notice_str = b"The agent pane may be hiding output for worker 1: the filter was inside CSI (12 withheld bytes) when output paused. Check the pane, then answer again."
prompts_seen = 0
sent_p1 = False
sent_p2 = False
sent_step2 = False
handled_buffered = False

deadline = time.monotonic() + 8.0
while time.monotonic() < deadline:
    rlist = [master_fd]
    if not handled_buffered:
        rlist.append(c_to_p_r)
    ready, _, _ = select.select(rlist, [], [], 0.05)
    if master_fd in ready:
        try:
            chunk = os.read(master_fd, 4096)
        except OSError:
            chunk = b""
        if chunk:
            out += chunk
            prompts_seen = out.count(prompt_str)
            if not sent_p1 and prompts_seen >= 1:
                sent_p1 = True
                time.sleep(0.02)
                os.write(master_fd, b"yes\\n")
            if mode in ("fresh_yes", "fresh_no") and not sent_p2 and prompts_seen >= 2 and notice_str in out:
                sent_p2 = True
                os.write(master_fd, b"yes\\n" if mode == "fresh_yes" else b"no\\n")
            if mode == "fresh_yes" and not sent_step2 and prompts_seen >= 3:
                sent_step2 = True
                os.write(master_fd, b"yes\\n")
    if c_to_p_r in ready:
        sig = os.read(c_to_p_r, 64)
        if b"CONFIRMED1" in sig and not handled_buffered:
            handled_buffered = True
            os.write(master_fd, b"yes\\n")
            time.sleep(0.02)
            os.write(p_to_c_w, b"x")
    if proc.poll() is not None and not ready:
        break

_, err = proc.communicate(timeout=5)
os.close(master_fd)
os.close(c_to_p_r)
os.close(p_to_c_w)
text = out.decode("utf-8", "replace")
payload = json.loads(err.decode("utf-8").strip().splitlines()[-1])
payload["promptsSeen"] = text.count(prompt_str.decode())
payload["noticeSeen"] = notice_str.decode() in text
print(json.dumps(payload))
`;

  for (const mode of ['buffered_yes', 'fresh_yes', 'fresh_no']) {
    const res = spawnSync('/usr/bin/python3', ['-I', '-c', pyScript, process.execPath, nodeRunner, containedPath, rehearsalPath, mode], {
      encoding: 'utf8',
      timeout: 12000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, res.stderr);
    const data = JSON.parse(res.stdout.trim());
    if (mode === 'buffered_yes') {
      assert.equal(data.firstConfirmed, true);
      assert.equal(data.confirmCalls, 1);
      assert.equal(data.promptsSeen, 1);
      assert.equal(data.noticeSeen, false);
      assert.equal(data.result, 'interactive-agent-witness-refused');
      assert.equal(data.acks, '');
    } else if (mode === 'fresh_yes') {
      assert.equal(data.firstConfirmed, true);
      assert.equal(data.confirmCalls, 3);
      assert.equal(data.promptsSeen, 3);
      assert.equal(data.noticeSeen, true);
      assert.equal(data.result, 'OK');
      assert.equal(data.acks, 'yy');
    } else if (mode === 'fresh_no') {
      assert.equal(data.firstConfirmed, true);
      assert.equal(data.confirmCalls, 2);
      assert.equal(data.promptsSeen, 2);
      assert.equal(data.noticeSeen, true);
      assert.equal(data.result, 'interactive-agent-witness-refused');
      assert.equal(data.acks, '');
    }
  }
});
