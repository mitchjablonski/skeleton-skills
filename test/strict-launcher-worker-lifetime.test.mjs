// #99: the launcher fixture's authority must exit once its command channel closes.
// Its lifetime limit still ends an authority whose channel stays open.
import { storeTest, storeRoot } from './ext4-store-root.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const test = (name, fn) => storeTest(name, { skip: process.platform !== 'linux', timeout: 60_000 }, fn);
const WORKER = new URL('./live/strict-launcher-binding-worker.mjs', import.meta.url).pathname;
const SCALE = 300;
// Shortens only the lifetime limits, so the test doesn't wait 45 s or 12 minutes.
const SHORT = 'data:text/javascript,' + encodeURIComponent(
  `const real = setTimeout; globalThis.setTimeout = (fn, ms, ...rest) => real(fn, ms >= 45000 ? ms / ${SCALE} : ms, ...rest);`);

async function startAuthority(t, role, flags = []) {
  const root = fs.mkdtempSync(path.join(storeRoot(), 'skel-worker-lifetime-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const prepared = spawnSync(process.execPath, [WORKER, 'prepare-approved', root, 'lifetime'], { encoding: 'utf8' });
  assert.equal(prepared.status, 0, prepared.stderr);
  // 3 is the command channel and 4 the readiness report.
  const child = spawn(process.execPath, [...flags, WORKER, role, path.join(root, 'history'), 'lifetime', '3', '4'],
    { stdio: ['ignore', 'ignore', 'inherit', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  t.after(async () => { child.kill('SIGKILL'); await exited; });
  await Promise.race([once(child.stdio[4], 'data'), exited.then(status => assert.fail(`exited before ready: ${status}`))]);
  return { channel: child.stdio[3], exited, ready: performance.now() };
}

for (const role of ['managed-authority', 'operator-managed-authority']) {
  test(`${role} exits when its channel closes, long before its lifetime limit`, async t => {
    const { channel, exited, ready } = await startAuthority(t, role);
    channel.destroy();
    assert.deepEqual(await exited, [0, null]);
    assert.ok(performance.now() - ready < 10_000);
  });
}

for (const [role, limit] of [['managed-authority', 45_000], ['operator-managed-authority', 720_000]]) {
  test(`${role} is still ended by its lifetime limit while its channel stays open`, async t => {
    const { exited, ready } = await startAuthority(t, role, ['--import', SHORT]);
    assert.deepEqual(await exited, [1, null]);
    const elapsed = performance.now() - ready;
    assert.ok(elapsed > limit / SCALE - 100 && elapsed < limit / SCALE + 5_000, `${elapsed} ms`);
  });
}
