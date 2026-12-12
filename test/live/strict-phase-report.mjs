// One diagnostic run only. A marker stream alone cannot prove success.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const SUCCESS = new Map([
  ["synthetic-contained-restart", "real-seat-contained-restart-passed"],
  ["interactive-cli-local-fixture", "real-seat-interactive-restart-passed"],
]);
const OUTCOMES = new Map([
  ["real-seat-timeout", "timeout"],
  ["real-seat-interrupted", "interrupted"],
  ["wslg-owned-window-lost", "window-lost"],
  ["protected-control-terminal-lost", "terminal-lost"],
  ["protected-operator-approval-refused", "refused"],
  ["protected-operator-approval-outcome-unknown", "outcome-unknown"],
]);

// Both writers emit this exact wire format. Parse the monotonic timestamp
// directly as a bigint: after 104 days of uptime Number loses nanoseconds.
const PHASE = "(launch|ack|confirm|stop|restart|cleanup|prompt)";
const TAIL = '"t":(0|[1-9]\\d{0,19}),"wall":"\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z"\\}$';
const LINE = new RegExp(`^\\{"phase":"${PHASE}","mark":"(start|end)",${TAIL}`);
// A span that won't reach its end (sts-56mm follow-up). Only the class is written.
const ABORT = new RegExp(`^\\{"phase":"${PHASE}","mark":"abort","reason":"(timeout|refused|cancelled|lost|failed)",${TAIL}`);
const ms = ns => Number(ns) / 1e6;
const excluded = status => ({ strictState: "unverified", status });

/**
 * Per-phase abort counts by class, and starts left with neither an end nor an
 * abort (for example when the wrapper's watchdog killed the launcher). Returns
 * null for an empty or malformed log. Counts only; never timings.
 */
export function countAborts(log) {
  if (typeof log !== "string" || !log || !log.endsWith("\n")) return null;
  const open = {}, aborts = {};
  for (const line of log.slice(0, -1).split("\n")) {
    const abort = ABORT.exec(line);
    const match = abort ?? LINE.exec(line);
    if (!match) return null;
    const [, phase, mark] = match;
    if (mark === "start") open[phase] = (open[phase] ?? 0) + 1;
    else if (open[phase]) open[phase] -= 1;
    if (abort) {
      aborts[phase] ??= {};
      aborts[phase][abort[2]] = (aborts[phase][abort[2]] ?? 0) + 1;
    }
  }
  const unpaired = Object.fromEntries(Object.entries(open).filter(([, n]) => n > 0));
  return { aborts, unpaired };
}

// An unsuccessful run reports its fixed outcome, plus abort counts when its log parses.
const unsuccessful = (status, log) => {
  const counts = countAborts(log);
  return counts ? { ...excluded(status), ...counts } : excluded(status);
};

export function reportTrial(log, result) {
  if (!result || result.strictState !== "unverified" || !SUCCESS.has(result.scope))
    return excluded("invalid-result");
  if (result.ok === false) return unsuccessful(OUTCOMES.get(result.code) ?? "unsuccessful", log);
  if (result.ok !== true || result.code !== SUCCESS.get(result.scope) || Object.hasOwn(result, "leftover"))
    return excluded("invalid-result");
  if (typeof log !== "string" || !log.endsWith("\n")) return excluded("invalid-markers");

  const lines = log.slice(0, -1).split("\n");
  const interactive = result.scope === "interactive-cli-local-fixture";
  let index = 0, previous = 0n, waiting = 0n;
  function take(phase, mark) {
    const match = LINE.exec(lines[index++]);
    if (!match || match[1] !== phase || match[2] !== mark) throw Error("unexpected marker");
    const t = BigInt(match[3]);
    if (t < previous) throw Error("clock moved backwards");
    previous = t;
    return t;
  }
  function interval(phase) {
    const start = take(phase, "start");
    return take(phase, "end") - start;
  }
  function prompt() {
    const elapsed = interval("prompt");
    waiting += elapsed;
    return elapsed;
  }
  // Consume the entire expected sequence, including prompt pairs. Losing
  // *both* restart prompt markers must not turn think time into host time.
  try {
    for (let n = 0; n < 7; n++) prompt(); // attestations
    const launch = interval("launch");
    prompt(); // compare
    prompt(); // approval input, up to Enter
    const ack = interval("ack");
    const confirm = interval("confirm"); // commit returned to the visible Recorded echo
    if (interactive) prompt(); // first agent exchange
    const stop = interval("stop"); // stop request to the driver's stop proof
    const start = take("restart", "start");
    const restartWait = prompt();
    const restart = take("restart", "end") - start - restartWait;
    prompt(); // retained window
    if (interactive) prompt(); // second agent exchange
    const cleanup = interval("cleanup");
    if (index !== lines.length) return excluded("invalid-markers");
    return {
      strictState: "unverified", status: "diagnostic", scope: result.scope,
      hostMs: { launch: ms(launch), ack: ms(ack), confirm: ms(confirm), stop: ms(stop), restart: ms(restart),
        cleanup: ms(cleanup) },
      promptMs: ms(waiting), restartPromptMs: ms(restartWait),
    };
  } catch {
    return excluded("invalid-markers");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let report;
  try {
    if (process.argv.length !== 4) throw Error("expected markers and result");
    const result = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
    // A refusal may happen before the first marker is written, so an
    // unsuccessful run may have no log; its abort counts are then omitted.
    let log = "";
    if (result?.ok === true) log = fs.readFileSync(process.argv[2], "utf8");
    else try { log = fs.readFileSync(process.argv[2], "utf8"); } catch {}
    report = reportTrial(log, result);
  } catch {
    report = excluded("invalid-input");
  }
  console.log(JSON.stringify(report));
  if (report.status !== "diagnostic") process.exitCode = 2;
}
