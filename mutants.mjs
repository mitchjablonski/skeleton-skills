// Temporary, never merged: undo each fix by itself and show which tests fail.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const B = 'signal.pthread_sigmask(signal.SIG_BLOCK, ';
// The nth held block of a file, as it was before the fix.
const late = (file, n, tests) => [`late block ${file} #${n}`, file, s => {
  let i = 0;
  return s.replace(/before = signal\.pthread_sigmask\(signal\.SIG_BLOCK, \(\)\)\n(\s*)try:\n\s*signal\.pthread_sigmask\(signal\.SIG_BLOCK, _INTERRUPTS\)\n/g,
    (all, pad) => ++i === n ? `before = ${B}_INTERRUPTS)\n${pad}try:\n` : all);
}, tests];
const swap = (name, file, from, to, tests) => [name, file, s => s.replace(from, to), tests];
const A = 'agent-stop', E = ['early-signal'];
const all = ['agent-stop', 'early-signal', 'publish', 'authority', 'browser', 'final-capture'];
const list = [
  ['control', null, null, all],
  late(A, 1, [A]), late(A, 2, [A]), late(A, 3, [A]),
  late('capture-copy', 1, E), late('final-capture', 1, E), late('history', 1, E), late('history', 2, E), late('publish', 1, ['publish']),
  swap('second discard hides the failure', A, 'return entry[5] if entry[4]', 'return True if entry[4]', [A]),
  swap('unknown opens', 'authority', 'if opens not in ("fill", "skeleton"):', 'if False:', ['authority']),
  swap('project left open', 'authority', "            self.close()  # Nobody else knows this descriptor yet.\n", '', ['authority']),
  swap('no second look', 'browser', 'if time.monotonic() >= until:\n            return False', 'if True:\n            return False', ['browser']),
  swap('no look at all', 'browser', 'if not os.listdir(folder):\n            return True', 'if True:\n            return True', ['browser']),
  ...['SIGALRM', 'SIGINT', 'SIGTERM', 'SIGHUP'].map(name => [`${name} not held`, 'final-capture', s => s.replace(/_INTERRUPTS = \((.*?)\)/,
    (_, names) => `_INTERRUPTS = (${names.split(', ').filter(n => n !== `signal.${name}`).join(', ')})`), ['final-capture']]),
];
let bad = 0;
for (const [name, file, change, tests] of list) {
  const path = file && `lib/strict-launcher-${file}.py`, before = path && fs.readFileSync(path, 'utf8');
  if (path) {
    const after = change(before);
    if (after === before) { console.log(`MUTANT ${name}: NOT APPLIED`); bad++; continue; }
    fs.writeFileSync(path, after);
  }
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...tests.map(t => `test/strict-launcher-${t}.test.mjs`)], { encoding: 'utf8' });
  if (path) fs.writeFileSync(path, before);
  const failed = [...run.stdout.matchAll(/^\s*not ok \d+ - (.*)$/gm)].map(m => m[1]);
  const passed = /^# pass (\d+)/m.exec(run.stdout)?.[1], skipped = /^# skipped (\d+)/m.exec(run.stdout)?.[1];
  console.log(`MUTANT ${name}: exit ${run.status}, pass ${passed}, skipped ${skipped}, failed ${JSON.stringify(failed)}`);
  for (const line of run.stdout.split('\n').filter(l => /^\s+[+-] |AssertionError/.test(l)).slice(0, 12)) console.log('    ' + line.trim());
  if ((run.status === 0) !== (path === null)) bad++;
}
console.log(`MUTANTS DONE, unexpected: ${bad}`);
process.exitCode = bad ? 1 : 0;
