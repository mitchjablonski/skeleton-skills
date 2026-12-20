import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('fill admission, physical stop and single-use restart through the launcher', {
  skip: process.platform !== 'linux',
}, () => {
  const result = spawnSync('/usr/bin/python3', ['-I', '-S', '-B', 'test/live/strict-launcher-agent-check.py'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), env: {}, encoding: 'utf8', timeout: 90_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'launcher agent checks passed\n');
});
