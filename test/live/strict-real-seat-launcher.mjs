import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createDecisionListener } from "../../lib/strict-decision-listener.mjs";
import { captureStrictManifest } from "../../lib/strict-capture.mjs";
import { createFixture, Fail, live, sleep, stat } from "./strict-browser-fixture.mjs";
import { CHROME_PATH } from "./strict-real-seat-preflight.mjs";
import { bindControlTerminal, bindOperatorSeat, confirmAtTerminal } from "./strict-real-seat-rehearsal.mjs";
import { bindDecisionWindows, WSLG_ENV } from "./strict-wslg-window.mjs";
import { abortReason, configurePhaseLog, markedPrompt, openPhaseLogFromEnvironment, phaseAbortOpen, phaseEnd, phaseLogActive,
  phaseMark, phaseStart } from "./strict-phase-log.mjs";

const MATCHED = "seat-metadata-matched";
const SUCCESS = "real-seat-window-checkpoint-passed";
const INVOCATION_REFUSED = "real-desktop-invocation-invalid";
const TMPFS_MAGIC = 0x01021994;
const CHECKPOINT_SAMPLE = Object.freeze({ window: 600, shortfallGraceMs: 600 });

function captureFixture(scratch) {
  const directory = path.join(scratch, "candidate");
  fs.mkdirSync(directory, { mode: 0o700 });
  fs.writeFileSync(path.join(directory, "example.js"),
    "// SKEL[1] Fixture greeting\nthrow Error('SKEL_TODO');\n// /SKEL[1]\n", { mode: 0o600, flag: "wx" });
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const capture = captureStrictManifest(fd, [{ path: "example.js", mode: "fenced" }]);
    const binding = Object.freeze({
      protocolVersion: 2, projectId: "seat-witness", sessionId: "seat-witness", reviewRoundId: "seat-witness",
      phase: "scaffold", reviewVersion: capture.shapeVersion, captureVersion: capture.captureVersion,
      approvedVersion: null, approvedCaptureVersion: null, pendingNotes: false,
    });
    return { binding, capture };
  } finally {
    fs.closeSync(fd);
  }
}

function isPrivateScratch(scratch) {
  const entry = fs.lstatSync(scratch);
  return /^\/dev\/shm\/skel-wslg-[a-z0-9_]{8}$/.test(scratch)
    && entry.isDirectory() && entry.uid === process.getuid() && (entry.mode & 0o7777) === 0o700
    && fs.realpathSync(scratch) === scratch && fs.statfsSync(scratch).type === TMPFS_MAGIC
    && fs.readdirSync(scratch).length === 0;
}

function requireCode(code, expected = MATCHED) {
  if (code !== expected) throw new Fail(code);
}

export async function launchWindowCheckpoint({ seat, scratch, signal, environment, review, exercise }) {
  const windows = bindDecisionWindows(seat, environment);
  const before = windows.decisionWindows();
  if (!before) throw new Fail(`wslg-window-inventory-unavailable-${windows.inventoryFailure() ?? "unknown"}`);
  if (before.length) throw new Fail("wslg-decision-window-already-present");

  const fixed = review ?? captureFixture(scratch);
  // X8 (sts-56mm): launch ends when the listener has served the first view read.
  let viewServed = false;
  const observe = ({ method, url, status }) => {
    if (!viewServed && method === "GET" && url === "/api/view" && status === 200) {
      viewServed = true;
      phaseEnd("launch");
    }
  };
  const listener = createDecisionListener({ provider: { read: fixed.read ?? (() => fixed) },
    ...(phaseLogActive() ? { observe } : {}) });
  const fixture = createFixture({ prefix: "skel-wslg-" });
  fixture.state.scratch = scratch;
  fixture.state.binary = CHROME_PATH;
  fixture.state.display = { environment };
  let browser, windowId;
  const windowLoss = new AbortController();
  const interrupted = () => {
    if (signal.aborted) throw new Fail("real-seat-interrupted");
  };
  const installation = fs.statSync(CHROME_PATH, { bigint: true });
  const isOwned = () => {
    if (!browser?.pid || browser.exit !== null) return false;
    try {
      const processState = stat(browser.pid);
      const executable = `/proc/${browser.pid}/exe`;
      const current = fs.statSync(executable, { bigint: true });
      return live(processState) && processState.ppid === process.pid && processState.sid === browser.pid
        && fs.readlinkSync(executable) === CHROME_PATH
        && current.dev === installation.dev && current.ino === installation.ino;
    } catch {
      return false;
    }
  };
  const isCurrent = () => Boolean(windowId) && isOwned() && windows.find(browser.pid, windowId) === windowId && isOwned();
  const sampleBrowser = async (options) => {
    const sample = await fixture.sampleRun(browser, options);
    const result = fixture.assessPrimary(browser, sample);
    if (!result.ranClean || !sample.privateDisplayMatched || fixture.failures.length || !isOwned())
      throw new Fail("wslg-browser-verification-failed");
  };
  const whileOwned = async (operation) => {
    if (!isCurrent()) throw new Fail("wslg-owned-window-lost");
    const watchdog = AbortSignal.any([signal, windowLoss.signal]);
    const timer = setInterval(() => {
      if (!isCurrent()) windowLoss.abort();
    }, 500);
    try {
      await operation(watchdog);
      interrupted();
      if (watchdog.aborted) throw new Fail("wslg-owned-window-lost");
      if (!isCurrent()) throw new Fail("wslg-owned-window-lost");
    } catch (error) {
      if (error?.label === "real-seat-cleanup-unproven") throw error;
      interrupted();
      if (watchdog.aborted) throw new Fail("wslg-owned-window-lost");
      throw error;
    } finally {
      clearInterval(timer);
    }
  };

  // The first failure is kept; teardown still runs and is checked on refusal
  // paths too (#270). Unproven process cleanup outranks everything, then an
  // unproven window teardown, then the original failure. run() and the Python
  // wrapper still report an interrupt, timeout or lost terminal as such. A
  // lost seat makes the window uninspectable, so it reports teardown-unproven
  // (inventory-unavailable, or browser-running if the browser also outlived
  // SIGTERM) and hides the first failure: check the window by hand.
  let failed = false, failure = null;
  try {
    await listener.start();
    const presentation = seat.prepareWindow(listener, fixed.binding);
    if (!presentation) throw new Fail("wslg-window-binding-unavailable");
    interrupted();
    requireCode(seat.recheck());
    browser = fixture.launch("browser-data", ["--new-window", presentation.navigation.url],
      { display: fixture.state.display });
    browser.exited.then(() => windowLoss.abort());
    await sampleBrowser({ window: 4000 });
    let selected = false;
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline && isOwned()) {
      interrupted();
      selected ||= presentation.navigation.takeView();
      windowId = windows.find(browser.pid);
      if (selected && windowId) break;
      await sleep(50);
    }
    if (!windowId) throw new Fail("wslg-owned-window-not-mapped");
    if (!selected || presentation.navigation.takeView()) throw new Fail("wslg-selected-view-unverified");

    const compare = async (confirm, ownedSignal) => requireCode(await confirm(ownedSignal));
    await whileOwned((ownedSignal) => compare(presentation.confirmMatch, ownedSignal));
    if (exercise) {
      await whileOwned((ownedSignal) => exercise({
        signal: ownedSignal,
        windowCurrent: () => isCurrent() && Boolean(presentation.comparison()),
        async confirmRestart(promptSignal = ownedSignal) {
          await sampleBrowser(CHECKPOINT_SAMPLE);
          await compare(presentation.confirmRestart, promptSignal);
        },
        async confirmRetained(promptSignal = ownedSignal) {
          await sampleBrowser(CHECKPOINT_SAMPLE);
          await compare(presentation.confirmMatch, promptSignal);
        },
      }));
    } else {
      process.stdout.write("Checking the retained window at the restart checkpoint.\n");
      await sampleBrowser(CHECKPOINT_SAMPLE);
      await whileOwned((ownedSignal) => compare(presentation.confirmRestart, ownedSignal));
      await sampleBrowser(CHECKPOINT_SAMPLE);
    }
    if (!isCurrent() || !presentation.comparison()) throw new Fail("wslg-owned-window-lost");
    interrupted();
  } catch (error) {
    failed = true;
    failure = error;
  }
  // X8: a span the failure interrupted gets an explicit abort before cleanup.
  phaseAbortOpen(!failed ? "failed" : signal.aborted ? "cancelled" : abortReason(failure?.label));
  phaseMark("cleanup", "start");
  try {
    await listener.close();
  } catch (error) {
    if (!failed) failure = error;
    failed = true;
  }
  if (browser && browser.exit === null) {
    browser.proc.kill("SIGTERM");
    const deadline = performance.now() + 4000;
    while (browser.exit === null && performance.now() < deadline) await sleep(50);
  }
  const unproven = await windowTeardownUnproven(browser, windows);
  if (failure?.label === "real-seat-cleanup-unproven") throw failure;
  if (unproven) throw new Fail(`wslg-window-teardown-unproven-${unproven}`);
  if (failed) throw failure;
}

/**
 * Null when the owned window is proven gone, otherwise which proof is missing
 * (#79): the browser was still running, the window inventory couldn't be read
 * (with the inventory's own fixed cause), or a decision window stayed mapped
 * until the deadline. The cause is a
 * diagnostic only; every cause refuses the same way. With no browser launched
 * there is no owned window to prove gone.
 */
export async function windowTeardownUnproven(browser, windows, { wait = sleep, now = () => performance.now(), timeout = 2000 } = {}) {
  if (!browser) return null;
  if (browser.exit === null) return "browser-running";
  // No inventory query starts at or after the deadline: a late empty result
  // doesn't prove the window went away within it.
  const deadline = now() + timeout;
  while (now() < deadline) {
    const remaining = windows.decisionWindows();
    if (!remaining) return `inventory-unavailable-${windows.inventoryFailure?.() ?? "unknown"}`;
    if (remaining.length === 0) return null;
    await wait(50);
  }
  return "window-remained";
}

/**
 * The result packet strict-real-seat-launcher.py reads from this process's
 * stderr: the code line, then on success the approval's Recorded fields
 * (#78, sts-1j7b). One write keeps the packet whole.
 */
export function resultPacket(code, success, recorded) {
  const fields = code === success && recorded
    ? `recorded ${recorded.action} ${recorded.shapePrefix} ${recorded.capturePrefix} ${recorded.revision} ${recorded.at}\n` : "";
  return `${code}\n${fields}`;
}

async function run(scratch, input, output, contained) {
  const interactive = bindControlTerminal(input, output);
  if (!interactive() || !isPrivateScratch(scratch)) return INVOCATION_REFUSED;
  const cancelled = new AbortController();
  const abort = () => cancelled.abort();
  const signalNames = ["SIGINT", "SIGHUP", "SIGTERM"];
  for (const name of signalNames) process.on(name, abort);
  try {
    const seat = await bindOperatorSeat({
      interactive,
      confirm: (prompt, signal = cancelled.signal) =>
        markedPrompt((note) => confirmAtTerminal(input, output, prompt, 120_000, signal, note)),
    });
    if (cancelled.signal.aborted) return "real-seat-interrupted";
    requireCode(seat.code, "real-seat-preflight-passed");
    phaseStart("launch");
    const options = contained ? contained.prepare({ input, output, interactive,
      confirmAgent: (prompt, signal, timeoutMs = 120_000, expected = "yes") =>
        markedPrompt((note) => confirmAtTerminal(input, output, prompt, timeoutMs, signal, note, expected)) }) : {};
    await launchWindowCheckpoint({ seat, scratch, signal: cancelled.signal, environment: WSLG_ENV, ...options });
    return cancelled.signal.aborted ? "real-seat-interrupted" : contained?.success ?? SUCCESS;
  } catch (error) {
    return error?.label === "real-seat-cleanup-unproven" ? error.label
      : cancelled.signal.aborted ? "real-seat-interrupted"
      : error instanceof Fail ? error.label : "real-seat-evidence-unavailable";
  } finally {
    for (const name of signalNames) process.off(name, abort);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [flag, scratch, workspace, receipt, terminalPin, client, clientPin] = process.argv.slice(2);
  const full = flag === "--supervised-wslg-contained" && process.argv.length === 7;
  const useClient = flag === "--supervised-wslg-interactive" && process.argv.length === 9;
  if (!full && !useClient && (process.argv.length !== 4 || flag !== "--supervised-wslg-window")) process.exit(2);
  let code;
  let success = SUCCESS;
  let contained = null;
  try {
    if (!fs.fstatSync(2).isFIFO()) process.exit(2);
    try {
      configurePhaseLog(openPhaseLogFromEnvironment());
    } catch {
      fs.writeSync(2, "real-seat-phase-log-invalid\n");
      process.exit(1);
    }
    contained = full || useClient
      ? (await import("./strict-real-seat-contained.mjs")).configureContainedRun(
        workspace, receipt, terminalPin, useClient ? { path: client, pin: clientPin } : null) : null;
    success = contained?.success ?? SUCCESS;
    code = await run(scratch, process.stdin, process.stdout, contained);
  } catch {
    code = "real-seat-evidence-unavailable";
  }
  // X8: a refusal before the checkpoint (or anything it missed) still closes its spans.
  phaseAbortOpen(abortReason(code));
  let recorded = null;
  try { recorded = contained?.recorded?.() ?? null; } catch {}
  fs.writeSync(2, resultPacket(code, success, recorded));
  process.exit(code === success ? 0 : 1);
}
