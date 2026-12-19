// #76/#78 C10/C16: the two-process evidence lifecycle fixture (sts-f1km). Plain
// Node children, disposable keys and fake facts. Strict stays unverified.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { EVIDENCE_CHANNEL_FORMAT as format, encodeEvidenceFrame } from "../lib/strict-evidence-frame.mjs";
import { createFakeFactSource } from "./fixtures/strict-evidence-fake-facts.mjs";
import { startEvidencePeer } from "./fixtures/strict-evidence-lifecycle.mjs";

const IDS = { projectId: "project-1", sessionId: "session-1" }, FIXTURE = new URL("./fixtures/strict-evidence-lifecycle.mjs", import.meta.url).href;
// The private socketpair, the signals and /proc are Linux; strict runs nowhere else.
const linux = { skip: process.platform !== "linux" && "Linux only" };
const started = [];
const start = (t, options) => {
  const peer = startEvidencePeer({ ...IDS, ...options });
  started.push(peer.child);
  t.after(() => peer.close());
  return peer;
};
const exited = (child) => child.exitCode !== null || child.signalCode !== null;
after(() => { assert.ok(linux.skip || started.length > 0); for (const child of started) assert.ok(exited(child), "a signer was left behind"); });
/** Torn down at once, before the child has been reaped. */
const tornDown = (peer, label) => { assert.ok(peer.channel.destroyed, label); assert.throws(() => peer.host.issue(), TypeError, label); };
/** The peer is gone for `reason`, its child is reaped, and nothing revives it. */
const retired = async (peer, reason, label = reason) => {
  assert.equal((await peer.closed).reason, reason, label);
  assert.ok(exited(peer.child), label);
  tornDown(peer, label);
  await assert.rejects(peer.request(), { code: "channel-retired" }, label);
};

test("one generation: each fake fact is verified in turn, and an accepted ended closes both ends", linux, async (t) => {
  const peer = start(t);
  await peer.ready;
  const seen = [];
  for (let i = 0; i < 3; i++) { const { kind, sequence, launchGeneration } = await peer.request(); assert.equal(launchGeneration, peer.binding.launchGeneration); seen.push([kind, sequence]); }
  assert.deepEqual(seen, [["unverified", 1], ["unsupported", 2], ["ended", 3]]);
  await retired(peer, "ended");
  assert.deepEqual(await peer.closed, { reason: "ended", code: 0, signal: null }, "the child exited by itself");
});

test("a second request, or one before the key, is refused without disturbing the first", linux, async (t) => {
  const peer = start(t);
  await assert.rejects(peer.request(), { code: "request-outstanding" });
  await peer.ready;
  const first = peer.request();
  await assert.rejects(peer.request(), { code: "request-outstanding" });
  assert.equal((await first).sequence, 1);
});

test("every failure before the key is pinned retires the channel", linux, async (t) => {
  for (const [fault, reason, options] of [["no-key", "deadline", { startupMs: 200 }], ["key-generation", "key-generation"]]) {
    const peer = start(t, { fault: [fault], ...options });
    await assert.rejects(peer.ready, { code: reason }, fault);
    await retired(peer, reason, fault);
  }
});

test("every failed reply rejects the request and retires the channel", linux, async (t) => {
  const cases = { silent: "deadline", dribble: "deadline", lost: "peer-closed", hangup: "peer-closed", partial: "incomplete-frame", altered: "signature-invalid", "old-generation": "generation-mismatch", "second-key": "message-invalid" };
  for (const [fault, reason] of Object.entries(cases)) {
    const peer = start(t, { fault: [fault], ...(reason === "deadline" && { deadlineMs: 300 }) });
    await peer.ready;
    await assert.rejects(peer.request(), { code: reason }, fault);
    tornDown(peer, fault);
    await retired(peer, reason, fault);
  }
});

test("a signer that won't exit is killed, at once on close and after the deadline on ended", linux, async (t) => {
  const closing = start(t, { fault: ["stubborn"] }), ending = start(t, { fault: ["stubborn"], deadlineMs: 2_000 });
  await Promise.all([closing.ready, ending.ready]);
  assert.deepEqual(await closing.close(), { reason: "closed", code: null, signal: "SIGKILL" });
  for (let i = 0; i < 3; i++) await ending.request();
  assert.deepEqual(await ending.closed, { reason: "ended", code: null, signal: "SIGKILL" });
});

test("a reply that arrives after the deadline is refused even if the timer hasn't run", linux, async (t) => {
  const peer = start(t);
  await peer.ready;
  const reply = peer.request(), late = performance.now() + 60_000;
  t.mock.method(performance, "now", () => late);
  await assert.rejects(reply, { code: "deadline" });
  t.mock.restoreAll();
  await retired(peer, "deadline");
});

test("a wall-clock step during an exchange changes nothing, but a steady clock that steps back retires the channel", linux, async (t) => {
  const peer = start(t);
  await peer.ready;
  const wall = t.mock.method(Date, "now");
  for (const [i, now] of [0, Date.UTC(2100, 0)].entries()) {
    const stepped = peer.request();
    wall.mock.mockImplementation(() => now);
    assert.equal((await stepped).sequence, i + 1);
  }
  wall.mock.restore();
  const reply = peer.request(), clock = t.mock.method(performance, "now", () => 0);
  await assert.rejects(reply, { code: "refused" });
  clock.mock.restore();
  await retired(peer, "refused");
});

test("bytes with no request outstanding retire the channel, before and after an exchange", linux, async (t) => {
  for (const exchanges of [0, 1]) {
    const peer = start(t, { fault: ["late"] });
    await peer.ready;
    for (let i = 0; i < exchanges; i++) await peer.request();
    peer.child.kill("SIGUSR2");
    await retired(peer, "late-data", `after ${exchanges}`);
  }
});

test("a dead peer and a closed host retire the channel, with or without a request", linux, async (t) => {
  for (const outstanding of [false, true]) for (const [reason, act] of [["peer-closed", (peer) => peer.child.kill("SIGKILL")], ["closed", (peer) => peer.close()]]) {
    const peer = start(t, { fault: ["silent"] });
    await peer.ready;
    const reply = outstanding && assert.rejects(peer.request(), { code: reason });
    act(peer);
    await reply;
    await retired(peer, reason);
  }
});

test("the signer exits on a request for another binding, or two at once", linux, async (t) => {
  const other = { projectId: "project-2", sessionId: "session-2", launchGeneration: "0".repeat(64) };
  for (const key of [...Object.keys(other), null]) {
    const peer = start(t), request = { format, kind: "request", ...peer.binding, challenge: "c3".repeat(32) };
    await peer.ready;
    const frame = encodeEvidenceFrame("request", key ? { ...request, [key]: other[key] } : request);
    peer.channel.write(key ? frame : Buffer.concat([frame, frame]));
    await retired(peer, "peer-closed", String(key));
  }
});

test("a replacement has a new generation and key, and an old reply is refused", linux, async (t) => {
  const old = start(t), bytes = [];
  const oldKey = await old.ready;
  old.channel.on("data", (chunk) => bytes.push(chunk));
  await old.request();
  await old.close();
  const fresh = start(t, { fault: ["replay", Buffer.concat(bytes).toString("hex")] });
  assert.notEqual(await fresh.ready, oldKey);
  assert.notEqual(fresh.binding.launchGeneration, old.binding.launchGeneration);
  await assert.rejects(fresh.request(), { code: "signature-invalid" });
  await retired(fresh, "signature-invalid");
});

test("each side holds only its own end, a later child holds neither, and only the signer is killed", linux, async (t) => {
  const peer = start(t), key = await peer.ready, proc = `/proc/${peer.child.pid}`, { fd } = peer.channel._handle;
  const links = (dir) => fs.readdirSync(dir).flatMap((n) => { try { return [fs.readlinkSync(`${dir}/${n}`)]; } catch { return []; } });
  const hostEnd = fs.readlinkSync(`/proc/self/fd/${fd}`), signerEnd = fs.readlinkSync(`${proc}/fd/3`);
  for (const end of [hostEnd, signerEnd]) assert.match(end, /^socket:/);
  const holds = (list) => [list.includes(hostEnd), list.includes(signerEnd)];
  assert.deepEqual(holds(links("/proc/self/fd")), [true, false], "host");
  assert.deepEqual(holds(links(`${proc}/fd`)), [false, true], "signer");
  for (const info of [`/proc/self/fdinfo/${fd}`, `${proc}/fdinfo/3`]) assert.ok(parseInt(fs.readFileSync(info, "utf8").match(/flags:\s*(\d+)/)[1], 8) & 0o2000000, "close-on-exec");

  const later = spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('up')"], { stdio: ["pipe", "pipe", "ignore"] });
  t.after(async () => { if (!exited(later)) { const gone = once(later, "exit"); later.kill("SIGKILL"); await gone; } });
  await once(later.stdout, "data");
  assert.deepEqual(holds(links(`/proc/${later.pid}/fd`)), [false, false], "later child");

  assert.equal(fs.readFileSync(`${proc}/environ`, "utf8"), "");
  const args = fs.readFileSync(`${proc}/cmdline`, "utf8").split("\0").slice(2, -1);
  assert.deepEqual(args, [JSON.stringify(peer.binding)], "the binding is the only argument");
  assert.ok(!args[0].includes(key));
  await peer.close();
  assert.ok(!exited(later) && fs.existsSync(`/proc/${later.pid}`), "the later child is untouched");
});

test("a signer exits when its host is killed", linux, async (t) => {
  const code = `const { startEvidencePeer } = await import(${JSON.stringify(FIXTURE)}); const p = startEvidencePeer(${JSON.stringify(IDS)}); await p.ready; console.log(p.child.pid); setInterval(() => {}, 1000);`;
  const host = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => host.kill("SIGKILL"));
  const pid = Number(String((await once(host.stdout, "data"))[0]));
  assert.ok(pid > 0 && fs.existsSync(`/proc/${pid}`));
  host.kill("SIGKILL");
  const running = () => { try { return !/^State:\s*Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; } };
  for (let i = 0; i < 500 && running(); i++) await new Promise((done) => setTimeout(done, 20));
  assert.ok(!running());
});

test("the facts are fake, never active, and out of reach of production code", () => {
  const facts = createFakeFactSource();
  assert.deepEqual(Array.from({ length: 5 }, () => facts.sample().kind), ["unverified", "unsupported", "ended", "ended", "ended"]);
  for (const dir of ["bin", "lib", "hooks"]) for (const name of fs.readdirSync(new URL(`../${dir}/`, import.meta.url), { recursive: true })) {
    if (/\.m?js$/.test(name)) assert.doesNotMatch(fs.readFileSync(new URL(`../${dir}/${name}`, import.meta.url), "utf8"), /strict-evidence-(fake-facts|lifecycle|signer-child)/, name);
  }
});
