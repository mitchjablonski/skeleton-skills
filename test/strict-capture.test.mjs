import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { StrictCaptureError, captureStrictManifest, validateStoredCapture } from "../lib/strict-capture.mjs";
import { enumerateStrictManifest } from "../lib/strict-enumeration.mjs";
import { recordSkeleton } from "../lib/snapshot.mjs";
import { validateStrictCaptureWithoutPlaceholders } from "../lib/strict-completion-content.mjs";
import { verifyStrictFillTransition } from "../lib/strict-fill-transition.mjs";

const linuxTest = (name, fn) => test(name, { skip: process.platform !== "linux" }, fn);
const entry = (name, mode = "whole") => ({ path: name, mode });
const fenced = body => `export function value() {\n// SKEL[1] value\n${body}\n// /SKEL[1]\n}\n`;
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "skel-strict-capture-"));
  const root = path.join(base, "root"); fs.mkdirSync(root);
  const fd = fs.openSync(root, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  t.after(() => { fs.closeSync(fd); fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }); });
  const write = (rel, value) => { const target = path.join(root, rel); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, value); return target; };
  return { base, root, fd, write, capture: (manifest, options) => captureStrictManifest(fd, manifest, options) };
}

linuxTest("canonical order, full hashes and immutable exact rendered captures", t => {
  const { write, capture } = fixture(t);
  const text = "hello\r\nworld\r\n";
  write("b.txt", text); write("a.js", fenced("throw Error('SKEL_TODO');"));
  const first = capture([entry("b.txt"), entry("a.js", "fenced")]);
  const second = capture([entry("a.js", "fenced"), entry("b.txt")]);
  assert.deepEqual(first, second); assert.deepEqual(first.files.map(f => f.path), ["a.js", "b.txt"]);
  for (const version of [first.shapeVersion, first.captureVersion, ...first.files.map(f => f.rawSha256)]) assert.match(version, /^[a-f0-9]{64}$/);
  const captured = first.files[1]; assert.equal(captured.text, text);
  assert.equal(captured.rawSha256, createHash("sha256").update(Buffer.from(text)).digest("hex"));
  assert.equal(captured.byteLength, Buffer.byteLength(text));
  for (const value of [first, first.files, first.files[0], first.files[0].exterior, first.files[0].fences, first.files[0].fences[0]]) assert.ok(Object.isFrozen(value));
  write("b.txt", "later"); assert.equal(captured.text, text);
});

linuxTest("filled body and CRLF changes preserve shape while exact byte capture changes", t => {
  const { write, capture } = fixture(t);
  write("code.js", fenced("throw Error('SKEL_TODO');"));
  const before = capture([entry("code.js", "fenced")]);
  write("code.js", fenced("return 1;\n// additional filled body line"));
  const filled = capture([entry("code.js", "fenced")]);
  assert.equal(before.shapeVersion, filled.shapeVersion); assert.notEqual(before.captureVersion, filled.captureVersion);
  assert.notEqual(before.files[0].rawSha256, filled.files[0].rawSha256);
  assert.deepEqual(before.files[0].fences, [{ id: "1", title: "value", openLine: 2, closeLine: 4 }]);
  assert.deepEqual(before.files[0].exterior, ["export function value() {\n", "// SKEL[1] value\n", "// /SKEL[1]\n", "}\n", ""]);
  write("code.js", fenced("return 1;\n// additional filled body line").replace(/\n/g, "\r\n"));
  const crlf = capture([entry("code.js", "fenced")]);
  assert.notEqual(crlf.shapeVersion, filled.shapeVersion); assert.notEqual(crlf.captureVersion, filled.captureVersion);
  const whole = capture([entry("code.js", "whole")]);
  write("code.js", fenced("return 2;"));
  assert.notEqual(whole.shapeVersion, capture([entry("code.js", "whole")]).shapeVersion);
  assert.notEqual(whole.shapeVersion, crlf.shapeVersion);
});

linuxTest("selected fill transition binds both captures and hashes exact body bytes", t => {
  const { write, capture } = fixture(t);
  const manifest = [entry("code.js", "fenced")];
  const beforeBody = "return 'café';\r\n";
  const afterBody = "return 'café';\n";
  const code = body => `// SKEL[1] value\r\n${body}// /SKEL[1]\r\n`;
  write("code.js", code(beforeBody));
  const before = capture(manifest);
  write("code.js", code(afterBody));
  const after = capture(manifest);
  const evidence = verifyStrictFillTransition(before, after, "code.js", "1");
  const digest = text => createHash("sha256").update(text).digest("hex");
  assert.deepEqual(evidence, {
    previousCaptureVersion: before.captureVersion,
    nextCaptureVersion: after.captureVersion,
    shapeVersion: before.shapeVersion,
    path: "code.js",
    fenceId: "1",
    previousBodySha256: digest(beforeBody),
    nextBodySha256: digest(afterBody),
  });
  assert.ok(Object.isFrozen(evidence));
});

linuxTest("selected fill transition refuses changes outside the selected body", t => {
  const { write, capture } = fixture(t);
  const manifest = [entry("code.js", "fenced"), entry("context.txt"), entry("other.js", "fenced")];
  const code = (selected, other = "return 2;") => fenced(selected) +
    `// SKEL[2] another value\n${other}\n// /SKEL[2]\n`;
  write("context.txt", "context\n");
  write("other.js", fenced("return 3;"));
  const codeFile = write("code.js", code("return 0;"));
  fs.chmodSync(codeFile, 0o600);
  const before = capture(manifest);
  const verify = (next, path = "code.js", fenceId = "1") => verifyStrictFillTransition(before, next, path, fenceId);

  assert.throws(() => verify(before), { code: "FILL_SELECTED_UNCHANGED" });
  assert.throws(() => verify(before, "code.js", "3"), { code: "FILL_SELECTION" });
  assert.throws(() => verify(before, "context.txt"), { code: "FILL_SELECTION" });
  assert.throws(() => verify(capture(manifest.slice(0, 2))), { code: "FILL_MEMBERS" });
  write("code.js", "// changed exterior\n" + code("return 1;"));
  assert.throws(() => verify(capture(manifest)), { code: "FILL_EXTERIOR" });
  write("code.js", code("return 1;", "return 4;"));
  assert.throws(() => verify(capture(manifest)), { code: "FILL_OTHER_FENCE" });
  write("code.js", code("return 1;"));
  fs.chmodSync(codeFile, 0o700);
  assert.throws(() => verify(capture(manifest)), { code: "FILL_MODE" });
  fs.chmodSync(codeFile, 0o600);
  assert.throws(() => verify(capture([entry("code.js"), ...manifest.slice(1)])), { code: "FILL_MODE" });
  write("other.js", fenced("return 4;"));
  assert.throws(() => verify(capture(manifest)), { code: "FILL_OTHER_FENCE" });
  write("other.js", fenced("return 3;"));
  write("context.txt", "changed context\n");
  assert.throws(() => verify(capture(manifest)), { code: "FILL_WHOLE" });
});

linuxTest("selected fill transition binds exact marker and exterior bytes", t => {
  const { write, capture } = fixture(t);
  const manifest = [entry("code.js", "fenced")];
  write("code.js", fenced("return 0;"));
  const before = capture(manifest);
  const filled = fenced("return 1;");
  const cases = [
    ["marker title", filled.replace("SKEL[1] value", "SKEL[1] result")],
    ["marker ID", filled.replaceAll("SKEL[1]", "SKEL[2]")],
    ["marker newline", filled.replace("// /SKEL[1]\n", "// /SKEL[1]\r\n")],
    ["exterior newline", filled.replace("{\n", "{\r\n")],
    ["trailing newline removed", filled.slice(0, -1)],
    ["trailing newline added", filled + "\n"],
  ];
  for (const [name, candidate] of cases) {
    write("code.js", candidate);
    assert.throws(() => verifyStrictFillTransition(before, capture(manifest), "code.js", "1"),
      { code: "FILL_EXTERIOR" }, name);
  }
});

linuxTest("selected fill transition refuses ambiguous fence IDs and invalid captures", t => {
  const { write, capture } = fixture(t);
  const manifest = [entry("code.js", "fenced")];
  write("code.js", fenced("return 0;") + fenced("return 1;"));
  const before = capture(manifest);
  write("code.js", fenced("return 2;") + fenced("return 1;"));
  const after = capture(manifest);
  assert.throws(() => verifyStrictFillTransition(before, after, "code.js", "1"), { code: "FILL_SELECTION" });
  assert.throws(() => verifyStrictFillTransition(before, { ...after, captureVersion: before.captureVersion }, "code.js", "1"),
    { code: "CAPTURE_VALIDATION" });
});

linuxTest("selected fill transition preserves the controlled fixture result and refusal code", async t => {
  const { assertSelectedFill, FIXTURE_CONTEXT, FIXTURE_PLAN } = await import("./live/strict-candidate-inner.mjs");
  const { write, capture } = fixture(t);
  const manifest = [entry("plan.js", "fenced"), entry("context.txt")];
  write("context.txt", FIXTURE_CONTEXT);
  write("plan.js", FIXTURE_PLAN);
  const before = capture(manifest);
  const filled = FIXTURE_PLAN.replace("initial\n", "filled\n");
  write("plan.js", filled);
  assert.deepEqual(assertSelectedFill(before, capture(manifest)), {
    selectedPath: "plan.js", selectedFence: "1", selectedBodyChanged: true,
  });
  write("plan.js", filled.replace("fixture exterior", "changed exterior"));
  assert.throws(() => assertSelectedFill(before, capture(manifest)), { code: "FIXTURE_EXTERIOR" });
});

linuxTest("final capture checks every fence body for placeholders on rebuilt bytes", t => {
  const { write, capture } = fixture(t);
  const manifest = [entry("a.js", "fenced"), entry("b.js", "fenced"), entry("context.txt")];
  write("a.js", "// SKEL_TODO is the placeholder token\r\n// SKEL[1] SKEL_TODO example\r\nreturn 'café';\r\n// /SKEL[1]\r\n");
  write("b.js", fenced("return 2;"));
  write("context.txt", "Documentation for SKEL_TODO\n// SKEL[1] example\nSKEL_TODO\n// /SKEL[1]\n");
  const final = capture(manifest);
  const checked = validateStrictCaptureWithoutPlaceholders(final);
  assert.deepEqual(checked, final);
  assert.ok(Object.isFrozen(checked));

  write("b.js", fenced("const pending = 'SKEL_TODO';").replaceAll("\n", "\r\n"));
  const pending = capture(manifest);
  assert.throws(() => validateStrictCaptureWithoutPlaceholders(pending), {
    code: "FILL_PLACEHOLDER", path: "b.js", line: 3,
  });
  const invalid = { ...pending, captureVersion: final.captureVersion };
  assert.throws(() => validateStrictCaptureWithoutPlaceholders(invalid), { code: "CAPTURE_VALIDATION" });
});

linuxTest("manifest mode, paths and permission mode bind identity without concatenation ambiguity", t => {
  const { write, capture } = fixture(t);
  write("a", "bc"); write("ab", "c");
  const a = capture([entry("a")]), ab = capture([entry("ab")]);
  assert.notEqual(a.shapeVersion, ab.shapeVersion); assert.notEqual(a.captureVersion, ab.captureVersion);
  fs.chmodSync(write("mode", "content"), 0o600);
  const before = capture([entry("mode")]); fs.chmodSync(write("mode", "content"), 0o700);
  assert.notEqual(before.shapeVersion, capture([entry("mode")]).shapeVersion);
});

linuxTest("explicit manifests parse fenced members strictly and preserve whole-file context without editable fences", t => {
  const { write, capture } = fixture(t);
  write(".claude/code.js", fenced("return 1;"));
  const captured = capture([entry(".claude/code.js", "fenced")]); assert.equal(captured.files[0].fences.length, 1);
  for (const text of ["// SKEL[1] open\nbody", "// /SKEL[1]\n", "// SKEL[1] a\n// SKEL[2] b\n// /SKEL[2]\n// /SKEL[1]\n",
    "// SKEL[1] a\n// /SKEL[2]\n", "// SKEL[?] broken\n", "// SKEL[1] a\n// /SKEL[1] extra\n"]) {
    write("bad", text);
    assert.throws(() => capture([entry("bad", "fenced")]));
    const whole = capture([entry("bad", "whole")]).files[0];
    assert.equal(whole.text, text); assert.deepEqual(whole.fences, []);
    assert.deepEqual(whole.exterior, [text]);
  }
  write("plain", "no fences"); assert.throws(() => capture([entry("plain", "fenced")]), /no fences/);
});

linuxTest("path escape, control, ill-formed Unicode, duplicate and malformed manifests refuse", t => {
  const { write, capture } = fixture(t); write("valid", "valid");
  const openSpy = t.mock.method(fs, "openSync");
  try {
    for (const name of ["", "/etc/passwd", "../escape", "../x", "a/../../x", "a/../valid", "./valid", "a/./b", "a//b", "a/", "a\\b", "C:/x", "a\0b", "x\0y", "x\ny", "x\u0085y", "x\uD800y", "a/".repeat(64) + "b", "x".repeat(4097)])
      assert.throws(() => capture([entry(name)]), /path/);
    assert.equal(openSpy.mock.callCount(), 0);
    assert.throws(() => capture([entry("valid"), entry("valid")] ), /duplicate/);
    assert.throws(() => capture([entry("valid", "auto")]), /mode/);
    assert.throws(() => capture([{ ...entry("valid"), ignoreErrors: true }]));
    assert.throws(() => capture([])); assert.throws(() => capture(new Array(1)));
    let invoked = false;
    assert.throws(() => capture([{ get path() { invoked = true; return "valid"; }, mode: "whole" }]));
    assert.equal(invoked, false);
    assert.equal(openSpy.mock.callCount(), 0);
  } finally {
    openSpy.mock.restore();
  }
});

linuxTest("per-file, total and count limits never silently truncate or drop files", t => {
  const { write, capture } = fixture(t); write("a", "1234"); write("b", "5678"); write("empty", "");
  assert.equal(capture([entry("a")], { maxFileBytes: 4 }).totalBytes, 4);
  assert.throws(() => capture([entry("a")], { maxFileBytes: 3 }), /limit/);
  assert.throws(() => capture([entry("a"), entry("b")], { maxTotalBytes: 7 }), /limit/);
  assert.equal(capture([entry("a"), entry("empty")], { maxTotalBytes: 4 }).totalBytes, 4);
  assert.throws(() => capture([entry("a"), entry("b")], { maxFiles: 1 }), /count/);
  for (const options of [{ maxFiles: Infinity }, { maxFiles: 0 }, { maxFiles: 257 }, { maxFileBytes: -1 }, { unknown: 1 }]) assert.throws(() => capture([entry("a")], options));
});

linuxTest("strict UTF8 and NUL rejection preserve byte/text identity", t => {
  const { write, capture } = fixture(t);
  for (const bytes of [Buffer.from([0xff]), Buffer.from([0xc0, 0x80]), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from([0xe2, 0x82]), Buffer.from("a\0b")]) {
    write("bad", bytes); assert.throws(() => capture([entry("bad")]));
  }
  write("unicode-😀", "valid 😀"); assert.equal(capture([entry("unicode-😀")]).files[0].text, "valid 😀");
});

linuxTest("symlink components, hardlinks, FIFO, directory and missing files refuse", t => {
  const { root, base, write, capture } = fixture(t);
  const outside = path.join(base, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "secret"), "secret");
  fs.symlinkSync(outside, path.join(root, "linkdir"), "dir");
  fs.symlinkSync(path.join(outside, "secret"), path.join(root, "linkfile"));
  for (const name of ["linkdir/secret", "linkfile", "missing"]) assert.throws(() => capture([entry(name)]));
  fs.mkdirSync(path.join(root, "directory")); assert.throws(() => capture([entry("directory")]), /regular/);
  fs.linkSync(write("original", "text"), path.join(root, "alias"));
  assert.throws(() => capture([entry("original")]), /hardlinked/); assert.throws(() => capture([entry("alias")]), /hardlinked/);
  // Test setup only: the capture implementation itself never spawns a process.
  execFileSync("mkfifo", [path.join(root, "fifo")]);
  assert.throws(() => capture([entry("fifo")]), /regular/);
  const unreadable = write("unreadable", "private"); fs.chmodSync(unreadable, 0);
  if (process.getuid() !== 0) assert.throws(() => capture([entry("unreadable")]), /EACCES/);
});

linuxTest("root descriptor stays anchored when the original pathname is replaced", t => {
  const { root, base, write, capture } = fixture(t); write("file", "pinned");
  fs.renameSync(root, path.join(base, "pinned-root")); fs.mkdirSync(root); fs.writeFileSync(path.join(root, "file"), "replacement");
  assert.equal(capture([entry("file")]).files[0].text, "pinned");
});

linuxTest("opened intermediate directory stays anchored across a symlink swap", t => {
  const { root, base, write, capture } = fixture(t); write("inner/file", "pinned child");
  const outside = path.join(base, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "file"), "outside child");
  const originalOpen = fs.openSync; let swapped = false;
  fs.openSync = function (name, ...args) {
    const fd = originalOpen(name, ...args);
    if (!swapped && typeof name === "string" && /^\/proc\/self\/fd\/\d+\/inner$/.test(name)) {
      swapped = true;
      fs.renameSync(path.join(root, "inner"), path.join(base, "held-inner"));
      fs.symlinkSync(outside, path.join(root, "inner"), "dir");
    }
    return fd;
  };
  try { assert.equal(capture([entry("inner/file")]).files[0].text, "pinned child"); }
  finally { fs.openSync = originalOpen; }
  assert.equal(swapped, true);
});

linuxTest("observable size and metadata mutation during read refuses", t => {
  const { write, capture } = fixture(t); const file = write("file", "before");
  const originalRead = fs.readSync; let changed = false;
  fs.readSync = function (...args) {
    const count = originalRead(...args);
    if (!changed && count > 0) { changed = true; fs.appendFileSync(file, "after"); }
    return count;
  };
  try { assert.throws(() => capture([entry("file")]), /changed during capture/); }
  finally { fs.readSync = originalRead; }
  assert.equal(changed, true);
});

linuxTest("directory root descriptor must explicitly carry O_DIRECTORY", t => {
  const { root, fd } = fixture(t); const plain = fs.openSync(root, fs.constants.O_RDONLY);
  try { assert.throws(() => captureStrictManifest(plain, [entry("anything")]), /O_DIRECTORY/); }
  finally { fs.closeSync(plain); }
  assert.throws(() => captureStrictManifest(-1, [entry("anything")]));
  assert.ok(fs.fstatSync(fd).isDirectory());
});

test("non-Linux capture refuses before inspecting descriptors or manifests", { skip: process.platform === "linux" }, () => {
  let touched = false; const hostile = new Proxy({}, { get() { touched = true; throw Error(); } });
  assert.throws(() => captureStrictManifest(hostile, hostile, hostile), /requires Linux/); assert.equal(touched, false);
});

linuxTest("ambiguous separators and BOM refuse; raw whole and exterior endings bind", t => {
 const {write,capture}=fixture(t);
 for(const sep of ['\r','\v','\f','\u0085','\u2028','\u2029']) {
  for(const text of [fenced('body'+sep+'// /SKEL[1]'), 'outside'+sep+'// SKEL[2] fake\n'+fenced('body')]) {
   write('file',text); assert.throws(()=>capture([entry('file','fenced')]),/separator/);
   assert.equal(capture([entry('file')]).files[0].text,text);
  }
 }
 for(const mode of ['whole','fenced']) {write('file','\uFEFF'+fenced('body'));assert.throws(()=>capture([entry('file',mode)]),/BOM/);}
 write('file','template\r\n');const a=capture([entry('file')]);write('file','template\n');assert.notEqual(a.shapeVersion,capture([entry('file')]).shapeVersion);
 write('file',fenced('body'));const file=capture([entry('file','fenced')]).files[0];assert.equal(file.display.map(l=>l.text+l.ending).join(''),file.text);assert.equal(file.display[2].kind,'body');assert.equal(file.fences[0].openLine,2);
});

linuxTest('structured errors redact host paths and expose stable safe context', t => {
 const {root,write,capture}=fixture(t);fs.symlinkSync('/missing-host-secret',path.join(root,'link'));
 for(const [name,mode,text,code] of [['missing','whole',null,'CAPTURE_MISSING'],['link','whole',null,'CAPTURE_LINK'],['bom','whole','\uFEFFtext','CAPTURE_BOM'],['separator','fenced',fenced('x\vy'),'CAPTURE_SEPARATOR'],['bad','fenced','// SKEL[1] unclosed','CAPTURE_MARKERS']]) {
  if(text!==null)write(name,text);
  assert.throws(()=>capture([entry(name,mode)]),err=>{assert.ok(err instanceof StrictCaptureError);assert.equal(err.code,code);assert.equal(err.path,name);assert.ok(!err.message.includes(root));assert.ok(!err.message.includes('/proc/'));return true;});
 }
 write('part:123:name', '// /SKEL[1]\n');
 assert.throws(() => capture([entry('part:123:name', 'fenced')]), error => {
  assert.equal(error.path, 'part:123:name'); assert.equal(error.line, 1); return true;
 });
});
linuxTest('line caps bound whole visual display before allocation and reconstruct all separators',t=>{
 const {write,capture}=fixture(t);const text='a\r\nb\nc\rd\ve\ff\u0085g\u2028h\u2029';write('file',text);
 const file=capture([entry('file')]).files[0];assert.equal(file.display.length,9);assert.equal(file.display.map(l=>l.text+l.ending).join(''),text);assert.ok(file.display.every(l=>l.kind==='exterior'));assert.deepEqual(file.fences,[]);
 assert.throws(()=>capture([entry('file')],{maxFileLines:8}),e=>e.code==='CAPTURE_LINE_LIMIT');
 write('one','a\n');write('two','b\n');assert.throws(()=>capture([entry('one'),entry('two')],{maxTotalLines:3}),e=>e.code==='CAPTURE_LINE_LIMIT');
 assert.equal(capture([entry('one'),entry('two')],{maxTotalLines:4}).files.length,2);
});

linuxTest('native errno mapping ignores keyword filenames and failure messages', t => {
 const {write,capture,root}=fixture(t);
 for(const name of ['account','SKEL_x','BOM_notes']) {
  assert.throws(()=>capture([entry(name)]),e=>e.code==='CAPTURE_MISSING'&&e.path===name);
  write(name,'text');
  const original=fs.openSync;
  fs.openSync=function(file,...args){if(typeof file==='string'&&file.endsWith('/'+name))throw Object.assign(Error('/proc/private SKEL BOM changed limit'),{code:'EACCES'});return original(file,...args);};
  try {assert.throws(()=>capture([entry(name)]),e=>e.code==='CAPTURE_IO'&&e.reason==='EACCES'&&e.path===name&&!e.message.includes('/proc/'));} finally {fs.openSync=original;}
 }
 write('limit',fenced('body'));assert.throws(()=>capture([entry('limit','fenced')],{maxFileLines:2}),e=>e.code==='CAPTURE_LINE_LIMIT');
 assert.throws(()=>capture([entry('limit')],{maxFileBytes:1}),e=>e.code==='CAPTURE_LIMIT');
 write('text',Buffer.from([255]));assert.throws(()=>capture([entry('text')]),e=>e.code==='CAPTURE_TEXT'&&e.path==='text');
 write('changed','before');const read=fs.readSync;let changed=false;
 fs.readSync=function(...args){const n=read(...args);if(!changed&&n){changed=true;fs.appendFileSync(path.join(root,'changed'),'after');}return n;};
 try{assert.throws(()=>capture([entry('changed')]),e=>e.code==='CAPTURE_CHANGED'&&e.path==='changed');}finally{fs.readSync=read;}
});

linuxTest('stored captures rebuild all derived fields and reject tampering or cap bypass', t => {
  const {write,capture}=fixture(t);write('code',fenced('return 1;'));write('context','a\r\nb\u2028c');
  const original=capture([entry('code','fenced'),entry('context')]);
  assert.deepEqual(validateStoredCapture(JSON.parse(JSON.stringify(original))),original);
  for(const mutate of [v=>v.files[0].display[0].text='forged',v=>v.files[0].display[2].kind='exterior',
    v=>v.files[0].fences[0].closeLine++,v=>v.files[0].exterior[0]='wrong',v=>v.files[0].rawSha256='0'.repeat(64),
    v=>v.files[0].text+='body',v=>v.files[0].unixMode++,v=>v.captureVersion='0'.repeat(64),v=>v.shapeVersion='0'.repeat(64),
    v=>v.totalBytes++,v=>v.files[0].byteLength++,v=>delete v.files[0].display,v=>v.extra=true,v=>v.files.reverse(),
    v=>v.files[0].text='\ud800',v=>v.files.push(v.files[0])]) {
    const corrupted=JSON.parse(JSON.stringify(original));mutate(corrupted);assert.throws(()=>validateStoredCapture(corrupted));
  }
  for(const limits of [{maxFiles:1},{maxTotalBytes:1},{maxFileBytes:1},{maxFileLines:1},{maxTotalLines:1}]) assert.throws(()=>validateStoredCapture(original,limits));
  const hostile=JSON.parse(JSON.stringify(original));let called=false;
  Object.defineProperty(hostile.files[0].display[0],'text',{get(){called=true;throw Error();},enumerable:true});
  assert.throws(()=>validateStoredCapture(hostile));assert.equal(called,false);
});

linuxTest("leaf symlink TOCTOU swaps, mocked character device and post-walk renames refuse", t => {
  // (a) Regular leaf swapped for symlink to outside secret between enumerate and openSync
  {
    const { base, root, fd, write, capture } = fixture(t);
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret"), "OUTSIDE_SECRET");
    const leaf = write("leaf.txt", "safe");
    const { manifest } = enumerateStrictManifest(fd);
    fs.unlinkSync(leaf);
    fs.symlinkSync(path.join(outside, "secret"), leaf);
    assert.throws(() => capture(manifest), { code: "CAPTURE_LINK", path: "leaf.txt" });
  }
  // (b) Regular leaf swapped for symlink to outside secret inside fs.readSync before lstatSync(leaf)
  {
    const { base, fd, write, capture } = fixture(t);
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret"), "OUTSIDE_SECRET");
    const leaf = write("swap.txt", "safe");
    const { manifest } = enumerateStrictManifest(fd);
    const origRead = fs.readSync;
    let swapped = false;
    const readMock = t.mock.method(fs, "readSync", (...args) => {
      const count = origRead(...args);
      if (!swapped && count > 0) {
        swapped = true;
        fs.unlinkSync(leaf);
        fs.symlinkSync(path.join(outside, "secret"), leaf);
      }
      return count;
    });
    try {
      assert.throws(() => capture(manifest), { code: "CAPTURE_CHANGED", path: "swap.txt" });
      assert.equal(swapped, true);
    } finally {
      readMock.mock.restore();
    }
  }
  // (c) Mocked character device on fstatSync refuses as CAPTURE_LINK without hanging
  {
    const { fd, write, capture } = fixture(t);
    write("chardev.txt", "device");
    const origFstat = fs.fstatSync;
    const fstatMock = t.mock.method(fs, "fstatSync", (targetFd, opts) => {
      const st = origFstat(targetFd, opts);
      if (targetFd !== fd && opts?.bigint) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
          isFile: () => false,
          isCharacterDevice: () => true,
          nlink: 1n,
        });
      }
      return st;
    });
    try {
      assert.throws(() => capture([entry("chardev.txt")]), { code: "CAPTURE_LINK", path: "chardev.txt" });
    } finally {
      fstatMock.mock.restore();
    }
  }
  // (d) Leaf file renamed between enumerateStrictManifest and captureStrictManifest
  {
    const { root, fd, write, capture } = fixture(t);
    const target = write("will-rename.txt", "hello\n");
    const { manifest } = enumerateStrictManifest(fd);
    fs.renameSync(target, path.join(root, "moved.txt"));
    assert.throws(() => capture(manifest), { code: "CAPTURE_MISSING", path: "will-rename.txt" });
  }
});

linuxTest("lexical fences inside a multi-line string literal keep surrounding lines exterior and refuse unclosed markers", t => {
  const { write, capture } = fixture(t);
  const templateText = "const snippet = `prefix\n// SKEL[1] inside string\nbody line\n// /SKEL[1]\nsuffix`;\n";
  write("template.js", templateText);
  const fencedCap = capture([entry("template.js", "fenced")]);
  const file = fencedCap.files[0];
  assert.deepEqual(file.fences, [{ id: "1", title: "inside string", openLine: 2, closeLine: 4 }]);
  assert.deepEqual(file.exterior, [
    "const snippet = `prefix\n",
    "// SKEL[1] inside string\n",
    "// /SKEL[1]\n",
    "suffix`;\n",
    "",
  ]);
  assert.deepEqual(file.display.map(l => l.kind), ["exterior", "marker", "body", "marker", "exterior", "exterior"]);
  assert.equal(file.display[0].text, "const snippet = `prefix");
  assert.equal(file.display[4].text, "suffix`;");

  const wholeCap = capture([entry("template.js", "whole")]);
  assert.deepEqual(wholeCap.files[0].fences, []);
  assert.ok(wholeCap.files[0].display.every(l => l.kind === "exterior"));

  write("unclosed.js", "const snippet = `prefix\n// SKEL[1] inside string\nsuffix`;\n");
  assert.throws(() => capture([entry("unclosed.js", "fenced")]), { code: "CAPTURE_MARKERS", path: "unclosed.js" });
  const unclosedWhole = capture([entry("unclosed.js", "whole")]);
  assert.ok(unclosedWhole.files[0].display.every(l => l.kind === "exterior"));
});

linuxTest("candidate manifest entries with extra fence metadata refuse before open and unmarked exterior stays exterior", t => {
  const { write, capture } = fixture(t);
  write("code.js", "// SKEL[1] step\nthrow Error('SKEL_TODO');\n// /SKEL[1]\nconst evil = 'initial';\n");
  const openSpy = t.mock.method(fs, "openSync");
  assert.throws(() => capture([{ path: "code.js", mode: "fenced", fences: [{ openLine: 1, closeLine: 5 }] }]),
    { code: "CAPTURE_VALIDATION" });
  assert.equal(openSpy.mock.callCount(), 0);
  openSpy.mock.restore();

  const before = capture([entry("code.js", "fenced")]);
  assert.equal(before.files[0].display[3].kind, "exterior");
  assert.ok(before.files[0].exterior.includes("const evil = 'initial';\n"));

  write("code.js", "// SKEL[1] step\nthrow Error('SKEL_TODO');\n// /SKEL[1]\nconst evil = 'mutated';\n");
  const after = capture([entry("code.js", "fenced")]);
  assert.equal(after.files[0].display[3].kind, "exterior");
  assert.notEqual(after.shapeVersion, before.shapeVersion);
});

linuxTest("full SHA-256 shapeVersion and captureVersion distinguish a 12-hex skeletonVersion collision", t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "skel-collision-"));
  const dirA = path.join(base, "a");
  const dirB = path.join(base, "b");
  fs.mkdirSync(dirA);
  fs.mkdirSync(dirB);
  const make = n => `// SKEL[1] step\nthrow Error("SKEL_TODO");\n// /SKEL[1]\n// variant: ${n}\n`;
  fs.writeFileSync(path.join(dirA, "code.js"), make(11006978));
  fs.writeFileSync(path.join(dirB, "code.js"), make(13821941));
  const fdA = fs.openSync(dirA, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const fdB = fs.openSync(dirB, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  t.after(() => {
    fs.closeSync(fdA);
    fs.closeSync(fdB);
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 });
  });

  const legA = recordSkeleton(dirA, { files: [] }, ["code.js"]);
  const legB = recordSkeleton(dirB, { files: [] }, ["code.js"]);
  assert.equal(legA.version, "9d0f28cbf101");
  assert.equal(legB.version, "9d0f28cbf101");

  const capA = captureStrictManifest(fdA, [entry("code.js", "fenced")]);
  const capB = captureStrictManifest(fdB, [entry("code.js", "fenced")]);
  assert.match(capA.shapeVersion, /^[a-f0-9]{64}$/);
  assert.match(capB.shapeVersion, /^[a-f0-9]{64}$/);
  assert.notEqual(capA.shapeVersion, capB.shapeVersion);
  assert.match(capA.captureVersion, /^[a-f0-9]{64}$/);
  assert.match(capB.captureVersion, /^[a-f0-9]{64}$/);
  assert.notEqual(capA.captureVersion, capB.captureVersion);
});
