// F7. Ordinary tests only trace cooperative writes. A process interruption
// requires an explicit disposable WSL distribution and targets only this writer.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { storeRoot } from '../ext4-store-root.mjs';
import { matrix, setup, write, reopen } from '../fixtures/strict-store-boundaries.mjs';

const self = fileURLToPath(import.meta.url);
const option = '--approved-disposable-distro';
function approved(args) {
  if (args.length === 1 && args[0] === '--trace') return false;
  if (args.length !== 2 || args[0] !== option || !args[1] ||
      args[1] !== process.env.WSL_DISTRO_NAME || process.platform !== 'linux' ||
      !/microsoft/i.test(fs.readFileSync('/proc/sys/kernel/osrelease', 'utf8'))) {
    throw Error('use --trace or name the independently approved disposable WSL distribution');
  }
  return true;
}

export function runTracingWriter(kind, target, interrupt) {
  assert.ok(Object.hasOwn(matrix, kind));
  assert.ok(interrupt ? matrix[kind].includes(target) : target === 'done');
  const root = path.resolve('fixture'), dir = path.join(root, 'store');
  const seed = setup(root, kind);
  fs.writeSync(1, JSON.stringify(seed) + '\n');
  const points = matrix[kind];
  let index = 0, temp, installed;
  function mark(point) {
    assert.equal(point, points[index++], kind + ' unexpected barrier ' + point);
    fs.writeSync(1, point + '\n');
    if (interrupt && point === target) process.kill(process.pid, 'SIGKILL');
    if (!interrupt) reopen(dir, kind, seed, point);
  }

  // Record completed syscalls. Ignore lock setup before the actual temp write.
  // Only this single-use child wraps write/unlink. Adapter reopens use their
  // own real fsync/rename/link implementations, outside the observed writer.
  const location = fd => fs.readlinkSync('/proc/self/fd/' + fd);
  const { writeFileSync, unlinkSync } = fs;
  fs.writeFileSync = (fd, ...rest) => {
    writeFileSync(fd, ...rest);
    if (typeof fd !== 'number' || temp) return;
    const file = location(fd);
    const first = path.relative(dir, file).split(path.sep)[0];
    if (!first.endsWith('.tmp')) return;
    temp = path.join(dir, first);
    mark('write');
  };
  fs.unlinkSync = file => {
    unlinkSync(file);
    if (kind === 'capture' && file === temp) mark('unlink');
  };
  write(dir, kind, seed, {
    fsyncSync(fd) {
      fs.fsyncSync(fd);
      if (!temp) return;
      const file = location(fd);
      if (file === root) mark(kind === 'journal' && !fs.existsSync(path.join(dir, '.publication-lock'))
        ? 'unlock-parent' : 'parent');
      else if (file === dir) mark((kind === 'authority' && !fs.existsSync(path.join(dir, '.authority-lock')))
        || (kind === 'journal' && !fs.existsSync(path.join(dir, '.publication-lock')))
        ? 'unlock-directory' : 'directory');
      else if (file === installed) mark('installed-file');
      else if (file === temp && kind === 'version') mark('stage');
      else if (file === temp || file === path.join(temp, 'sample.txt')) mark('file');
      else throw Error('unexpected sync target');
    },
    linkSync(from, to) {
      assert.equal(from, temp);
      fs.linkSync(from, to);
      installed = to;
      mark('link');
    },
    renameSync(from, to) {
      assert.equal(from, temp);
      fs.renameSync(from, to);
      installed = to;
      mark('rename');
    },
  });
  assert.equal(index, points.length);
  assert.equal(interrupt, false, 'writer survived interruption');
}

function writer(kind, target, args) {
  runTracingWriter(kind, target, approved(args));
}

export function checkExit(child, expected, interrupt) {
  if (child.error) throw child.error;
  assert.equal(child.signal, interrupt ? 'SIGKILL' : null, child.stderr);
  assert.equal(child.status, interrupt ? null : 0, child.stderr);
  const [seed, ...trace] = child.stdout.trimEnd().split('\n');
  assert.deepEqual(trace, expected);
  return JSON.parse(seed);
}

export function runMatrix(args) {
  const interrupt = approved(args);
  const checked = {};
  for (const [kind, points] of Object.entries(matrix)) {
    checked[kind] = [];
    for (const target of interrupt ? points : ['done']) {
      const cwd = fs.mkdtempSync(path.join(storeRoot(), 'skel-f7-'));
      try {
        const child = spawnSync(process.execPath, [self, '--writer', kind, target, ...args], {
          cwd, encoding: 'utf8', timeout: 30000,
          env: { LANG: 'C', ...(interrupt ? { WSL_DISTRO_NAME: args[1] } : {}) },
        });
        const expected = interrupt ? points.slice(0, points.indexOf(target) + 1) : points;
        const seed = checkExit(child, expected, interrupt);
        reopen(path.join(cwd, 'fixture', 'store'), kind, seed, target, interrupt);
        if (interrupt) checked[kind].push(target);
        else checked[kind].push(...expected);
      } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
    }
  }
  return { strictState: 'unverified', mode: interrupt ? 'process-only' : 'trace', checked };
}

if (process.argv[1] === self) {
  const [command, kind, target, ...args] = process.argv.slice(2);
  if (command === '--writer') writer(kind, target, args);
  else console.log(JSON.stringify(runMatrix(process.argv.slice(2))));
}
