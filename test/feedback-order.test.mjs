import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { addSession, storeFeedback, takeFeedback, mergeRecords, lastReview, queueDir, historyDir, withFeedbackLock } from "../lib/feedback.mjs";
import { readState } from "../lib/state.mjs";
const BIN = fileURLToPath(new URL("../bin/skel.mjs", import.meta.url));
const MODULE = new URL("../lib/feedback.mjs", import.meta.url).href;
function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "feedback-order-"));
  const root = path.join(base, "project");
  fs.mkdirSync(root);
  const old = process.env.XDG_CONFIG_HOME;
  const oldState = process.env.XDG_STATE_HOME;
  const oldLocal = process.env.LOCALAPPDATA;
  process.env.XDG_CONFIG_HOME = path.join(base, "config");
  process.env.XDG_STATE_HOME = path.join(base, "state");
  process.env.LOCALAPPDATA = path.join(base, "local");
  t.after(() => { fs.rmSync(base, { recursive: true, force: true }); if (old === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = old; if (oldState === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = oldState; if (oldLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = oldLocal; });
  const cli = (...args) => spawnSync(process.execPath, ["--import", "data:text/javascript,Date.now=()=>1", BIN, ...args], { cwd: root, env: process.env, encoding: "utf8" });
  assert.equal(cli("init", "logical ordering").status, 0);
  fs.writeFileSync(path.join(root, "a.js"), '// SKEL[1] value\nconst value=1;\n// /SKEL[1]\n');
  addSession(root, "known-session");
  return { root, cli };
}
function send(root, time, version, verdict = "approve") {
  const code = `import {storeFeedback} from ${JSON.stringify(MODULE)}; Date.now=()=>${time}; storeFeedback(${JSON.stringify(root)},"known-session",{version:${JSON.stringify(version)},verdict:${JSON.stringify(verdict)},general:"note",comments:[]});`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
}
test("backward/same clock sends never hide unread, latest survives archive and process restart", t => {
  const { root, cli } = fixture(t);
  send(root, -1000, "111111111111");
  send(root, -2000, "222222222222", "changes");
  send(root, -2000, "333333333333", "approve");
  assert.equal(lastReview(root, readState(root).reviewRound).record.version, "333333333333");
  assert.equal(lastReview(root).unread, 3);
  assert.match(cli("approve").stderr, /haven't read/);
  assert.equal(fs.existsSync(path.join(queueDir(root), ".order-lock")), false);
  const merged = mergeRecords(takeFeedback(root).records);
  assert.equal(merged.version, "333333333333");
  assert.equal(merged.verdict, "approve");
  fs.rmSync(path.join(queueDir(root), ".order"));
  send(root, -3000, "444444444444");
  assert.equal(lastReview(root).record.version, "444444444444");
  assert.equal(lastReview(root).record.order, "4");
  assert.equal(fs.readdirSync(historyDir(root)).length, 3);
});
test("reshape changes round while older unread remains visible; legacy never wins verdict", t => {
  const { root, cli } = fixture(t);
  assert.equal(cli("approve").status, 0);
  send(root, -500, "111111111111");
  const before = readState(root).reviewRound;
  assert.equal(cli("reshape").status, 0);
  assert.notEqual(readState(root).reviewRound, before);
  assert.equal(lastReview(root).record, null);
  assert.equal(lastReview(root).unread, 1);
  assert.match(cli("approve").stderr, /haven't read/);
  takeFeedback(root);
  fs.writeFileSync(path.join(queueDir(root), "legacy.json"), JSON.stringify({ session: "known-session", at: 9999999999999, version: "ffffffffffff", verdict: "approve", general: "legacy note" }));
  assert.equal(lastReview(root).unread, 1);
  const merged = mergeRecords(takeFeedback(root).records);
  assert.equal(merged.verdict, null);
  assert.equal(merged.version, null);
  assert.match(merged.general, /legacy note/);
  assert.match(merged.general, /send any old notes that still apply|resend any notes that still apply/);
});
test("concurrent accepted sends get unique order; busy lock refuses without stealing", async t => {
  const { root } = fixture(t);
  assert.throws(() => withFeedbackLock(root, () => storeFeedback(root, "known-session", {})), /locked/);
  const code = `import {storeFeedback} from ${JSON.stringify(MODULE)}; for(let n=0;n<100;n++){try{storeFeedback(${JSON.stringify(root)},"known-session",{version:"111111111111",comments:[]});process.exit(0)}catch(e){if(!e.message.includes("locked"))throw e;await new Promise(r=>setTimeout(r,10))}}process.exit(1);`;
  await Promise.all(Array.from({ length: 5 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code]);
    let error = "";
    child.stderr.on("data", chunk => error += chunk);
    child.on("exit", status => status === 0 ? resolve() : reject(new Error(error || "send failed")));
  })));
  const records = takeFeedback(root).records;
  assert.deepEqual(records.map(r => r.order), ["1", "2", "3", "4", "5"]);
});
test("new feedback writes reject outward directory links and corrupt state", t => {
  const { root } = fixture(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "feedback-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.mkdirSync(queueDir(root), { recursive: true });
  fs.rmSync(queueDir(root), { recursive: true });
  try { fs.symlinkSync(outside, queueDir(root), process.platform === "win32" ? "junction" : "dir"); }
  catch (err) { if (["EPERM", "EACCES"].includes(err.code)) return t.skip("symlink privilege unavailable"); throw err; }
  assert.throws(() => storeFeedback(root, "known-session", {}), /real directory/);
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.unlinkSync(queueDir(root));
  fs.writeFileSync(path.join(root, ".skeleton/state.json"), '{}');
  assert.throws(() => storeFeedback(root, "known-session", {}), /state is invalid/);
});
test("corrupt counter recovers verified maximum; duplicate ordinals refuse", t => {
  const { root } = fixture(t);
  send(root, 10, "111111111111");
  fs.writeFileSync(path.join(queueDir(root), ".order"), '{');
  send(root, 1, "222222222222");
  assert.equal(lastReview(root).record.order, "2");
  const file = fs.readdirSync(queueDir(root)).find(name => name.endsWith('.json'));
  fs.copyFileSync(path.join(queueDir(root), file), path.join(queueDir(root), 'duplicate.json'));
  assert.throws(() => takeFeedback(root), /duplicate feedback order/);
});
test("serve replaces verified clock-only server instead of silently reusing it", { timeout: 60000 }, async t => {
  const { root } = fixture(t);
  const old = spawn(process.execPath, ["-e", 'const http=require("http");const server=http.createServer((req,res)=>res.end(JSON.stringify({serverId:"clock-only",pid:process.pid,feedbackEnabled:true,storeProtocol:2})));server.listen(0,"127.0.0.1",()=>console.log(server.address().port));']);
  const replaced = new Promise(resolve => old.once("exit", () => resolve(true)));
  let current;
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("legacy start timeout")), 5000);
      old.stdout.once("data", data => { clearTimeout(timer); resolve(Number(String(data).trim())); });
    });
    fs.writeFileSync(path.join(root, ".skeleton/serve.json"), JSON.stringify({ url: `http://127.0.0.1:${port}/`, serverId: "clock-only", pid: old.pid }));
    // No limit on the old server's answer: if the machine stalls for 1.5 s, serve rightly refuses
    // to replace it. skel.test.mjs tests that refusal.
    const preload = "Date.now=(()=>{let n=-1000;return()=>--n})();AbortSignal.timeout=()=>new AbortController().signal";
    current = spawn(process.execPath, ["--import", "data:text/javascript," + preload, BIN, "serve", "--send", "--port", "0"], { cwd: root, env: process.env });
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("replacement start timeout")), 15000);
      let output = "", errors = "";
      current.stdout.on("data", data => { output += data; const match = output.match(/http:\/\/127\.0\.0\.1:\d+\//); if (match) { clearTimeout(timer); resolve(match[0]); } });
      current.stderr.on("data", data => { errors += data; });
      // "close" comes after both streams have ended, so nothing it printed is missing.
      current.on("close", (code, signal) => { clearTimeout(timer); reject(new Error(`server exited ${code ?? signal}: ${errors}${output}`)); });
    });
    assert.ok(await Promise.race([replaced, delay(10000, false, { ref: false })]), "the old server was stopped, not left running");
    const token = JSON.parse(fs.readFileSync(path.join(root, ".skeleton/serve.json"), "utf8")).token;
    const headers = { "x-skeleton-token": token };
    const version = await (await fetch(new URL("api/version", url), { headers })).json();
    assert.equal(version.feedbackOrder, 1);
    assert.notEqual(version.serverId, "clock-only");
    assert.notEqual(version.pid, old.pid);
    assert.equal(version.storeProtocol, 2);
    assert.equal(version.readAuth, 1);
    assert.equal((await fetch(new URL("api/data", url))).status, 401);
    assert.equal((await fetch(new URL("api/version", url), { headers: { "x-skeleton-token": "wrong" } })).status, 401);
    const data = await (await fetch(new URL("api/data", url), { headers })).json();
    assert.ok(data.skeletonVersion);
    for (const verdict of ["approve", "changes"]) {
      const response = await fetch(new URL("api/feedback", url), { method: "POST", headers: { "content-type": "application/json", "x-skeleton-token": token }, body: JSON.stringify({ verdict, version: version.skeletonVersion, comments: [] }) });
      assert.equal(response.status, 204);
    }
    assert.equal(lastReview(root).unread, 2);
    assert.equal(lastReview(root).record.verdict, "changes");
    const drained = takeFeedback(root).records;
    assert.ok(drained[1].at < drained[0].at);
    assert.equal(mergeRecords(drained).verdict, "changes");
    fs.mkdirSync(path.join(queueDir(root), ".order-lock"));
    const busy = await fetch(new URL("api/feedback", url), { method: "POST", headers: { "content-type": "application/json", "x-skeleton-token": token }, body: JSON.stringify({ comments: [] }) });
    assert.equal(busy.status, 503);
    const busyText = await busy.text();
    assert.match(busyText, /busy/i);
    assert.doesNotMatch(busyText, /remove|external terminal/i);
    fs.rmdirSync(path.join(queueDir(root), ".order-lock"));
    fs.writeFileSync(path.join(root, ".skeleton/state.json"), "{");
    const broken = await fetch(new URL("api/feedback", url), { method: "POST", headers: { "content-type": "application/json", "x-skeleton-token": token }, body: JSON.stringify({ verdict: "approve", comments: [] }) });
    assert.equal(broken.status, 503);
    const diagnostic = await broken.text();
    assert.ok(diagnostic.includes(path.join(root, ".skeleton/state.json")));
    assert.match(diagnostic, /external terminal/);
    for (const route of ["api/version", "api/data", "api/version"]) {
      const failed = await fetch(new URL(route, url), { headers });
      assert.equal(failed.status, 500, route);
      assert.equal(await failed.text(), "internal error");
    }
    assert.equal((await fetch(url)).status, 200, "corrupt state leaves the server running");
    assert.equal((await fetch(new URL("api/version", url))).status, 401);
    const invalid = await fetch(new URL("api/feedback", url), { method: "POST", headers: { "content-type": "application/json", "x-skeleton-token": token }, body: "{" });
    assert.equal(invalid.status, 400);
  } finally {
    if (current && current.exitCode === null) current.kill();
    if (old.exitCode === null) old.kill();
    await Promise.all([old, current].filter(Boolean).map(child => (child.exitCode !== null || child.signalCode !== null) ? Promise.resolve() : new Promise(resolve => child.once("exit", resolve))));
  }
});
test("async lock remains held through fulfillment or rejection; synchronous calls stay synchronous", async t => {
  const { root } = fixture(t);
  const listeners = process.listenerCount("exit");
  let release;
  const held = withFeedbackLock(root, async () => {
    await new Promise(resolve => { release = resolve; });
    return 42;
  });
  assert.throws(() => withFeedbackLock(root, () => "unexpected"), /locked/);
  release();
  assert.equal(await held, 42);
  assert.equal(withFeedbackLock(root, () => 7), 7);
  await assert.rejects(withFeedbackLock(root, async () => { throw new Error("rejected operation"); }), /rejected operation/);
  assert.equal(fs.existsSync(path.join(queueDir(root), ".order-lock")), false);
  assert.equal(process.listenerCount("exit"), listeners);
});
test("failed approve on legacy fill does not initialize a review round or rewrite state", t => {
  const { root, cli } = fixture(t);
  assert.equal(cli("approve").status, 0);
  const file = path.join(root, ".skeleton/state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  delete state.reviewRound;
  fs.writeFileSync(file, JSON.stringify(state));
  const before = fs.readFileSync(file, "utf8");
  const result = cli("approve");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /already approved/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});
test("feedback wait terminates with a frozen wall clock", { timeout: 10000 }, t => {
  const { root } = fixture(t);
  const result = spawnSync(process.execPath, ["--import", "data:text/javascript,Date.now=()=>1", BIN, "feedback", "--wait", "0.1"], {
    cwd: root, env: process.env, encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /NO_FEEDBACK/);
});
test("CLI retains earlier round notes without canonical approval, current review wins without legacy nag", t => {
  const { root, cli } = fixture(t);
  assert.equal(cli("approve").status, 0);
  send(root, 10, "111111111111");
  assert.equal(cli("reshape").status, 0);
  const earlier = cli("feedback");
  assert.equal(earlier.status, 0, earlier.stderr);
  assert.match(earlier.stdout, /Earlier review round/);
  assert.doesNotMatch(earlier.stdout, /APPROVED/);
  assert.match(earlier.stdout, /Reviewed skeleton version: unknown/);
  assert.equal(cli("review").status, 0);
  const html = fs.readFileSync(path.join(root, ".skeleton/review.html"), "utf8");
  const data = JSON.parse(/<script id="skeleton-data" type="application\/json">(.*?)<\/script>/s.exec(html)[1]);
  send(root, 5, data.skeletonVersion);
  fs.writeFileSync(path.join(queueDir(root), "legacy.json"), JSON.stringify({ session: "known-session", at: 1000, version: "ffffffffffff", verdict: "changes", general: "old note" }));
  const current = cli("feedback");
  assert.match(current.stdout, /APPROVED/);
  assert.match(current.stdout, new RegExp(`Reviewed skeleton version: ${data.skeletonVersion}`));
  assert.match(current.stdout, /old note/);
  const approved = cli("approve");
  assert.equal(approved.status, 0, approved.stderr);
  assert.doesNotMatch(approved.stdout, /legacy feedback ordering is unknown/);
});
test("restored state without round never promotes queued modern approval", t => {
  const { root, cli } = fixture(t);
  send(root, 1, "111111111111");
  const file = path.join(root, ".skeleton/state.json");
  const state = JSON.parse(fs.readFileSync(file, "utf8"));
  delete state.reviewRound;
  fs.writeFileSync(file, JSON.stringify(state));
  const before = fs.readFileSync(file, "utf8");
  const result = cli("feedback");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /note/);
  assert.doesNotMatch(result.stdout, /Verdict: APPROVED/);
  assert.match(result.stdout, /Reviewed skeleton version: unknown/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});


test("status reports a present ordering lock read-only and approval recovers after external removal", t => {
  const { root, cli } = fixture(t);
  const lock = path.join(queueDir(root), ".order-lock");
  fs.mkdirSync(lock, { recursive: true });
  const before = fs.readFileSync(path.join(root, ".skeleton/state.json"), "utf8");
  const status = cli("status");
  assert.equal(status.status, 0, status.stderr);
  assert.ok(status.stdout.includes(lock));
  assert.match(status.stdout, /may be active/);
  assert.match(status.stdout, /stop all skel servers\/commands.*external terminal/);
  const json = cli("status", "--json");
  assert.equal(json.status, 0, json.stderr);
  assert.ok(JSON.parse(json.stdout).feedbackLockNotice.includes(lock));
  assert.equal(fs.lstatSync(lock).isDirectory(), true, "status never repairs the lock");
  assert.equal(fs.readFileSync(path.join(root, ".skeleton/state.json"), "utf8"), before);
  const blocked = cli("approve");
  assert.notEqual(blocked.status, 0);
  assert.ok(blocked.stderr.includes(lock));
  assert.match(blocked.stderr, /external terminal/);
  fs.rmdirSync(lock); // external repair, after the fixture's commands have exited
  assert.equal(JSON.parse(cli("status", "--json").stdout).feedbackLockNotice, undefined);
  const approved = cli("approve");
  assert.equal(approved.status, 0, approved.stderr);
  assert.equal(readState(root).phase, "fill");
});
test("legacy review blocks rendered fallback until explicitly reviewed, and duplicate diagnostics name both files", t => {
  const { root, cli } = fixture(t);
  assert.equal(cli("review").status, 0);
  fs.mkdirSync(queueDir(root), { recursive: true });
  fs.writeFileSync(path.join(queueDir(root), "legacy.json"), JSON.stringify({ session: "known-session", at: 10, version: "111111111111", verdict: "approve", general: "legacy" }));
  assert.match(cli("feedback").stdout, /informational only: 111111111111/);
  fs.appendFileSync(path.join(root, "a.js"), '// changed exterior\n');
  assert.equal(cli("review").status, 0);
  const refused = cli("approve");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /last rendered page cannot replace/);
  assert.doesNotMatch(refused.stderr, /at .*\.mjs:\d+/);
  const html = fs.readFileSync(path.join(root, ".skeleton/review.html"), "utf8");
  const data = JSON.parse(/<script id="skeleton-data" type="application\/json">(.*?)<\/script>/s.exec(html)[1]);
  assert.equal(cli("approve", "--reviewed", data.skeletonVersion).status, 0);
  assert.equal(cli("reshape").status, 0);
  send(root, 1, data.skeletonVersion);
  const first = fs.readdirSync(queueDir(root)).find(n => n.endsWith('.json'));
  const copy = path.join(historyDir(root), "duplicate.json");
  fs.copyFileSync(path.join(queueDir(root), first), copy);
  const status = cli("status", "--json");
  const notice = JSON.parse(status.stdout).feedbackLockNotice;
  assert.ok(notice.includes(copy));
  assert.ok(notice.includes(path.join(queueDir(root), first)));
  assert.ok(fs.existsSync(copy));
  const queueFile = path.join(queueDir(root), first);
  const beforeQueue = fs.readFileSync(queueFile, "utf8");
  const beforeHistory = fs.readFileSync(copy, "utf8");
  for (const command of ["feedback", "approve"]) {
    const refused = cli(command);
    assert.notEqual(refused.status, 0);
    assert.ok(refused.stderr.includes(queueFile));
    assert.ok(refused.stderr.includes(copy));
    assert.doesNotMatch(refused.stderr, /at .*\.mjs:\d+/);
  }
  assert.equal(fs.readFileSync(queueFile, "utf8"), beforeQueue);
  assert.equal(fs.readFileSync(copy, "utf8"), beforeHistory);
});
test("HTTP feedback retries only transient acquisition busy and never suggests removing live locks", async t => {
  const { root } = fixture(t);
  const { storeFeedbackForHttp } = await import("../lib/feedback.mjs");
  fs.mkdirSync(path.join(queueDir(root), ".order-lock"), { recursive: true });
  let clock = 0;
  const sleeps = [];
  await storeFeedbackForHttp(root, "known-session", { comments: [] }, null, {
    now: () => clock,
    sleep: async ms => {
      sleeps.push(ms);
      clock += ms;
      if (sleeps.length === 2) fs.rmdirSync(path.join(queueDir(root), ".order-lock"));
    },
  });
  assert.deepEqual(sleeps, [50, 50]);
  assert.equal(lastReview(root).unread, 1);
  fs.mkdirSync(path.join(queueDir(root), ".order-lock"));
  let exhaustedClock = 0;
  const exhaustedSleeps = [];
  await assert.rejects(
    storeFeedbackForHttp(root, "known-session", {}, null, {
      now: () => exhaustedClock,
      sleep: async ms => {
        exhaustedSleeps.push(ms);
        exhaustedClock += ms;
      },
    }),
    err => err.code === "SKEL_FEEDBACK_BUSY" && /busy/i.test(err.message) && !/remove|external terminal/i.test(err.message),
  );
  assert.equal(exhaustedClock, 1500);
  assert.equal(exhaustedSleeps.length, 30);
  assert.ok(exhaustedSleeps.every(ms => ms === 50));
  fs.rmdirSync(path.join(queueDir(root), ".order-lock"));
  let calls = 0;
  let callbackClock = 0;
  let callbackSleeps = 0;
  await assert.rejects(
    storeFeedbackForHttp(root, "known-session", {}, () => { calls++; throw new Error("callback failure"); }, {
      now: () => callbackClock,
      sleep: async ms => {
        callbackSleeps++;
        callbackClock += ms;
        throw new Error("unexpected retry sleep");
      },
    }),
    /callback failure/,
  );
  assert.equal(calls, 1);
  assert.equal(callbackSleeps, 0);
});
test("owned async lock releases on SIGINT and SIGTERM and the process still terminates", { skip: process.platform === "win32", timeout: 15000 }, async t => {
  const { root } = fixture(t);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const code = `import {withFeedbackLock} from ${JSON.stringify(MODULE)}; await withFeedbackLock(${JSON.stringify(root)},async()=>{console.log("locked");await new Promise(r=>setTimeout(r,60000))}); console.log("continued");`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code]);
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
    let output = "";
    child.stdout.on("data", chunk => output += chunk);
    await new Promise(resolve => child.stdout.once("data", resolve));
    const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
    child.kill(signal);
    const result = await exited;
    assert.equal(result.signal, signal);
    assert.doesNotMatch(output, /continued/);
    assert.equal(fs.existsSync(path.join(queueDir(root), ".order-lock")), false);
  }
});

// A shared guard must cover same-turn nesting without building up per-call listeners.
test("shared signal guard stays bounded across nested owners and same-turn operations", async t => {
  const { root } = fixture(t);
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
  const before = ["SIGINT", "SIGTERM"].map(signal => process.listenerCount(signal));
  const other = path.join(root, "other");
  fs.mkdirSync(path.join(other, ".skeleton"), { recursive: true });
  const owned = path.join(queueDir(root), ".order-lock");
  const foreign = path.join(queueDir(other), ".order-lock");
  withFeedbackLock(root, () => {
    withFeedbackLock(other, () => {
      assert.equal(fs.existsSync(owned), true);
      assert.equal(fs.existsSync(foreign), true);
    });
    assert.equal(fs.existsSync(owned), true);
    assert.equal(fs.existsSync(foreign), false);
  });
  const guarded = ["SIGINT", "SIGTERM"].map(signal => process.listenerCount(signal));
  assert.ok(guarded.every((n, i) => n >= before[i] && n <= before[i] + 1));
  for (let n = 0; n < 30; n++) withFeedbackLock(root, () => n);
  assert.deepEqual(["SIGINT", "SIGTERM"].map(signal => process.listenerCount(signal)), guarded);
  fs.mkdirSync(owned);
  fs.writeFileSync(path.join(owned, "foreign-owner"), "keep");
  assert.throws(() => withFeedbackLock(root, () => assert.fail("must not run")), /locked/);
  assert.equal(fs.readFileSync(path.join(owned, "foreign-owner"), "utf8"), "keep");
  await new Promise(resolve => setImmediate(() => setImmediate(resolve)));
  assert.deepEqual(["SIGINT", "SIGTERM"].map(signal => process.listenerCount(signal)), guarded);
});

function childExit(child) {
  return new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
}
function childClose(child) {
  return new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
}
async function bounded(promise, label, ms = 15000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label + " timed out")), ms); })]); }
  finally { clearTimeout(timer); }
}
async function killChild(child, exited) {
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  await exited;
}

test("signals queued during a synchronous locked callback still terminate after release", { skip: process.platform === "win32", timeout: 20000 }, async t => {
  const { root } = fixture(t);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    const code = `import fs from 'node:fs';import {withFeedbackLock} from ${JSON.stringify(MODULE)};setInterval(()=>{},1000);withFeedbackLock(${JSON.stringify(root)},()=>{fs.writeSync(1,'locked\\n');const end=performance.now()+750;while(performance.now()<end){}});`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code]);
    const exited = childExit(child);
    try {
      await bounded(new Promise((resolve, reject) => { child.stdout.once("data", resolve); child.once("error", reject); }), "sync child readiness");
      assert.equal(fs.existsSync(path.join(queueDir(root), ".order-lock")), true);
      child.kill(signal);
      assert.equal((await bounded(exited, "sync signal exit")).signal, signal);
      assert.equal(fs.existsSync(path.join(queueDir(root), ".order-lock")), false);
    } finally { await killChild(child, exited); }
  }
});

test("serve --stop terminates the real server during a feedback POST burst", { skip: process.platform === "win32", timeout: 60000 }, async t => {
  const { root } = fixture(t);
  for (let attempt = 0; attempt < 3; attempt++) {
    const server = spawn(process.execPath, [BIN, "serve", "--send", "--port", "0"], { cwd: root, env: process.env });
    const exited = childExit(server);
    let stop = false;
    const workers = [];
    try {
      const url = await bounded(new Promise((resolve, reject) => {
        let output = "";
        server.stdout.on("data", chunk => { output += chunk; const match = output.match(/http:\/\/127\.0\.0\.1:\d+\//); if (match) resolve(match[0]); });
        server.once("error", reject);
        server.once("exit", code => reject(new Error("server exited before ready: " + code)));
      }), "server readiness");
      const token = JSON.parse(fs.readFileSync(path.join(root, ".skeleton/serve.json"), "utf8")).token;
      let accepted = 0;
      let ready;
      const posted = new Promise(resolve => ready = resolve);
      for (let i = 0; i < 8; i++) workers.push((async () => {
        for (let n = 0; n < 100 && !stop; n++) {
          try {
            const response = await fetch(new URL("api/feedback", url), { method:"POST", headers:{"content-type":"application/json", "x-skeleton-token":token}, body:JSON.stringify({comments:[]}), signal:AbortSignal.timeout(3000) });
            await response.text();
            if (response.status === 204 && ++accepted >= 8) ready();
          } catch { break; }
        }
      })());
      await bounded(posted, "accepted POST burst");
      const command = spawn(process.execPath, [BIN, "serve", "--stop"], { cwd: root, env: process.env });
      const commandExit = childExit(command);
      const commandClose = childClose(command);
      let stopOutput = "";
      command.stdout.on("data", chunk => stopOutput += chunk);
      try {
        assert.equal((await bounded(commandClose, "stop command")).code, 0);
        assert.match(stopOutput, /stopped the review server/, "stop must verify and signal the server");
      }
      finally { await killChild(command, commandExit); }
      assert.equal((await bounded(exited, "stopped server exit")).signal, "SIGTERM");
      assert.equal(fs.existsSync(path.join(queueDir(root), ".order-lock")), false);
      assert.equal(fs.existsSync(path.join(root, ".skeleton/serve.json")), false);
      await assert.rejects(fetch(url, { signal:AbortSignal.timeout(2000) }), "stopped server no longer serves");
    } finally {
      stop = true;
      await killChild(server, exited);
      await Promise.all(workers);
    }
  }
});

async function checkSlowStop(t, stalled) {
  const { root } = fixture(t);
  const serverId = crypto.randomUUID();
  const token = crypto.randomBytes(24).toString("hex");
  const code = `import http from "node:http";
const s = http.createServer((req, res) => {
  if (req.url === "/api/version" && req.headers["x-skeleton-token"] === ${JSON.stringify(token)}) {
    if (${stalled}) return;
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ serverId: ${JSON.stringify(serverId)}, pid: process.pid, feedbackEnabled: true, storeProtocol: 2, readAuth: 1, feedbackOrder: 1 }));
    }, 2000);
    return;
  }
  res.writeHead(404);
  res.end();
});
s.listen(0, "127.0.0.1", () => console.log(JSON.stringify({ port: s.address().port })));`;
  const slowServer = spawn(process.execPath, ["--input-type=module", "-e", code], { cwd: root, env: process.env });
  const exited = childExit(slowServer);
  try {
    const { port } = await bounded(new Promise((resolve, reject) => {
      let output = "";
      slowServer.stdout.on("data", chunk => {
        output += chunk;
        if (output.includes("\n")) {
          try { resolve(JSON.parse(output.split("\n")[0])); } catch (err) { reject(err); }
        }
      });
      slowServer.once("error", reject);
      slowServer.once("exit", code => reject(new Error("slow server exited before ready: " + code)));
    }), "slow server readiness");
    const markerPath = path.join(root, ".skeleton/serve.json");
    const marker = JSON.stringify({ url: `http://127.0.0.1:${port}/`, serverId, pid: slowServer.pid, token });
    fs.writeFileSync(markerPath, marker);
    const command = spawn(process.execPath, [BIN, "serve", "--stop"], { cwd: root, env: process.env });
    const commandExit = childExit(command);
    const commandClose = childClose(command);
    let stopOutput = "", stopError = "";
    command.stdout.on("data", chunk => stopOutput += chunk);
    command.stderr.on("data", chunk => stopError += chunk);
    try {
      const { code } = await bounded(commandClose, "slow stop command");
      if (stalled) {
        assert.equal(code, 1);
        assert.match(stopError, /review server did not respond in time/);
        assert.equal(fs.readFileSync(markerPath, "utf8"), marker);
        assert.equal(slowServer.exitCode, null);
        assert.equal(slowServer.signalCode, null);
        return;
      }
      assert.equal(code, 0);
      assert.match(stopOutput, /stopped the review server/);
    } finally { await killChild(command, commandExit); }
    assert.equal((await bounded(exited, "slow server exit")).signal, "SIGTERM");
    assert.equal(fs.existsSync(markerPath), false);
  } finally {
    await killChild(slowServer, exited);
  }
}

for (const stalled of [false, true]) {
  const scenario = stalled ? "keeps the session if the server times out" : "signals a server whose /api/version lags past 1500ms";
  test(`serve --stop ${scenario}`, { skip: process.platform === "win32", timeout: 20000 }, t => checkSlowStop(t, stalled));
}
