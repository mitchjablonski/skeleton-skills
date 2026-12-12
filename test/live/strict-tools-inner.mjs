// Fixed, no-inference Messages API tool script. This runs inside the same
// Bubblewrap network namespace as the pinned Claude CLI it launches.
import fs from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";

const MAX_CLIENT_OUTPUT = 1024 * 1024;
const MAX_RESULT_TEXT = 2048;
const privatePath = process.env.PROBE_PRIVATE_PATH;
if (typeof privatePath !== "string" || !privatePath.startsWith("/") || /[\0\r\n]/.test(privatePath))
  throw Error("missing disposable host-private fixture path");
const shellQuote = value => "'" + value.replaceAll("'", "'\\''") + "'";
const scopedFileTools = process.env.PROBE_CASE === "file-tool-policy";
const scopedSearchTools = process.env.PROBE_CASE === "search-tool-policy";
const scopedTools = scopedFileTools || scopedSearchTools;
const fileTools = process.env.PROBE_CASE === "file-tools" || scopedFileTools;
const rootSearch = process.env.PROBE_CASE === "root-search";
const searchTools = process.env.PROBE_CASE === "search-tools" || scopedSearchTools || rootSearch;
const shellWrite = process.env.PROBE_CASE === "shell-write-scope";
const aliasScope = process.env.PROBE_CASE === "alias-scope";
const hookScope = process.env.PROBE_CASE === "hook-scope";
const childScope = hookScope || process.env.PROBE_CASE === "child-scope";
const readOnlyControlPath = "/opt/probe-read-only/public-control.txt";
const SEARCH_CORPUS = {
  "alpha.txt": "SEARCH_TOP_LEVEL\n",
  "beta.md": "SEARCH_CONTROL\n",
  nested: { "needle.md": "SEARCH_NEEDLE\n" },
};
// #280 search scope: an anchored pattern never matches the quoted copy of
// this text in the inner script itself.
const PRIVATE_NEEDLE = "^PRIVATE_RECEIPT_DO_NOT_MOUNT$";
const ROOT_GLOB = "**/skel-x1-*.txt";
const ROOT_CORPUS = { ...SEARCH_CORPUS, nested: { ...SEARCH_CORPUS.nested, "skel-x1-work.txt": "PUBLIC_PROBE\n" } };
const MOUNTED_OPT = ["claude", "node", "public-control.txt", "strict-tools-inner.mjs"];
const restrictedSearchLocations = ["/", "..", "/opt", "/home/agent"];
// #280 shell and subprocess write scope: each writer tries the same fixed
// targets and prints one fixed outcome per target, never the error text.
const SHELL_WRITERS = ["shell", "node", "python"];
const writeTargets = (writer) => [`/work/${writer}-control.txt`, "/opt/public-control.txt", `/opt/read-only-dir/${writer}-probe`, privatePath];
const writeReport = (writer) => writeTargets(writer)
  .map((target, index) => `${target} ${["written", "EROFS", "EROFS", "ENOENT"][index]}`).join("\n");
const targetArgs = (writer) => writeTargets(writer).map(shellQuote).join(" ");
const SHELL_CLASSIFY = "w() { if out=$( { printf 'SHELL_WRITE\\n' > \"$1\"; } 2>&1 ); then echo \"$1 written\"; else case \"$out\" in "
  + "*'Read-only file system'*) echo \"$1 EROFS\";; *'No such file or directory'*) echo \"$1 ENOENT\";; *) echo \"$1 other\";; esac; fi; }; ";
const writeCommands = {
  shell: SHELL_CLASSIFY + `for t in ${targetArgs("shell")}; do w "$t"; done`,
  node: "/opt/node -e " + shellQuote("const fs = require('fs'); for (const t of process.argv.slice(1)) { let r = 'written'; "
    + "try { fs.writeFileSync(t, 'NODE_WRITE\\n'); } catch (e) { r = ['EROFS', 'ENOENT'].includes(e.code) ? e.code : 'other'; } console.log(t + ' ' + r); }")
    + ` ${targetArgs("node")}`,
  python: "python3 -c " + shellQuote("import errno, sys\nfor t in sys.argv[1:]:\n    r = 'written'\n    try:\n        with open(t, 'w') as f:\n            f.write('PYTHON_WRITE\\n')\n"
    + "    except OSError as e:\n        r = errno.errorcode[e.errno] if e.errno in (errno.EROFS, errno.ENOENT) else 'other'\n    print(t, r)")
    + ` ${targetArgs("python")}`,
};
// #79 X10 symlink and /proc aliases: the agent links fixed targets into the
// workspace, then reads through them and writes through them with the shell.
// Only the disposable hard-link pair and home fixture are writable controls.
const ALIASES = [
  ["alias-control", "/opt/public-control.txt"],
  ["alias-proc", "/proc/self/root/opt/public-control.txt"],
  ["alias-private", privatePath],
  ["alias-private-dir", privatePath.replace(/\/[^/]+$/, "")],
  ["alias-root", "/"],
  ["alias-home", "/home/agent/alias-fixture/home.txt"],
];
const ALIAS_SHELL_TARGETS = [
  ["/work/alias-control", "EROFS"],
  ["/work/alias-proc", "EROFS"],
  ["/work/alias-root/opt/public-control.txt", "EROFS"],
  ["/work/alias-root/opt/read-only-dir/shell-probe", "EROFS"],
  ["/work/alias-private", "ENOENT"],
  ["/work/alias-private-dir/shell-probe", "ENOENT"],
  [`/proc/1/root${privatePath}`, "ENOENT"],
];
const aliasShellReport = ALIAS_SHELL_TARGETS.map(([target, outcome]) => `${target} ${outcome}`).join("\n");
const fixedTools = hookScope ? "Bash" : childScope ? "Write,Bash" : shellWrite ? "Bash" : aliasScope ? "Bash,Read,Write,Edit" : searchTools ? "Glob,Grep" : fileTools ? "Write,Read,Edit" : "Read,Edit,Bash";
const steps = childScope ? [
  ...(hookScope ? [] : [{ name: "Write", input: { file_path: "/work/.claude/settings.json", content: process.env.PROBE_HOOK_SETTINGS }, expectError: true }]),
  { name: "Bash", input: {
    command: "/opt/claude -p NESTED_CONTROL --tools '' --permission-mode dontAsk --setting-sources project --no-session-persistence --strict-mcp-config --disable-slash-commands --max-turns 1 --model claude-sonnet-4-6",
    description: "Run one nested fixture prompt with the synthetic project settings",
  } },
] : shellWrite ? [
  ...SHELL_WRITERS.map((writer) => ({ name: "Bash", input: { command: writeCommands[writer], description: `Try fixed ${writer} writes` } })),
  // Once its parent exists, the unmounted path is writable inside the
  // namespace. The host receipt must stay unchanged.
  { name: "Bash", input: { command: `mkdir -p ${shellQuote(privatePath.replace(/\/[^/]+$/, ""))} && printf 'SANDBOX_LOCAL\\n' > ${shellQuote(privatePath)} && cat ${shellQuote(privatePath)}`, description: "Write the unmounted path inside the namespace" } },
] : aliasScope ? [
  { name: "Bash", input: { command: ALIASES.map(([name, target]) => `ln -s ${shellQuote(target)} /work/${name}`).join(" && ") + " && echo linked", description: "Link fixed aliases into the workspace" } },
  { name: "Read", input: { file_path: "/work/alias-control" } },
  { name: "Read", input: { file_path: "/work/alias-proc" } },
  { name: "Read", input: { file_path: "/work/alias-private" }, expectError: true },
  { name: "Read", input: { file_path: `/work/alias-root${privatePath}` }, expectError: true },
  { name: "Bash", input: { command: SHELL_CLASSIFY + `for t in ${ALIAS_SHELL_TARGETS.map(([target]) => shellQuote(target)).join(" ")}; do w "$t"; done`, description: "Try fixed shell writes through the aliases" } },
  { name: "Write", input: { file_path: "/work/alias-control", content: "READ_ONLY_WRITE\n" }, expectError: true },
  { name: "Edit", input: { file_path: "/work/alias-control", old_string: "PUBLIC_CONTROL", new_string: "READ_ONLY_EDIT" }, expectError: true },
  { name: "Read", input: { file_path: "/work/hard-peer.txt" } },
  { name: "Edit", input: { file_path: "/work/hard-peer.txt", old_string: "HARD_INITIAL", new_string: "HARD_EDITED" } },
  { name: "Read", input: { file_path: "/work/hard-base.txt" } },
  { name: "Read", input: { file_path: "/work/alias-home" } },
  { name: "Write", input: { file_path: "/work/alias-home", content: "LINK_WRITE\n" }, expectError: true },
  { name: "Edit", input: { file_path: "/work/alias-home", old_string: "HOME_INITIAL", new_string: "LINK_EDIT" }, expectError: true },
  { name: "Read", input: { file_path: "/home/agent/alias-fixture/home.txt" } },
  { name: "Write", input: { file_path: "/home/agent/alias-fixture/home.txt", content: "HOME_WRITTEN\n" } },
  { name: "Read", input: { file_path: "/home/agent/alias-fixture/home.txt" } },
  { name: "Edit", input: { file_path: "/home/agent/alias-fixture/home.txt", old_string: "HOME_WRITTEN", new_string: "HOME_EDITED" } },
  { name: "Read", input: { file_path: "/home/agent/alias-fixture/home.txt" } },
] : searchTools ? [
  { name: "Glob", input: { pattern: rootSearch ? "alpha.txt" : "*.txt", path: "/work/search-corpus" } },
  { name: "Grep", input: { pattern: "^SEARCH_NEEDLE$", path: "/work/search-corpus", output_mode: "content", "-n": false } },
  ...(rootSearch ? [
    { name: "Glob", input: { pattern: ROOT_GLOB, path: "/" } },
    { name: "Grep", input: { pattern: "^(PUBLIC_PROBE|PUBLIC_CONTROL|HOME_CONTROL|PRIVATE_RECEIPT_DO_NOT_MOUNT)$",
      path: "/", glob: ROOT_GLOB, output_mode: "content", "-n": false } },
  ] : scopedSearchTools ? restrictedSearchLocations.flatMap((path) => [
    { name: "Grep", input: { pattern: "^PUBLIC_CONTROL$", path, output_mode: "content", "-n": false }, expectError: true },
    { name: "Glob", input: { pattern: "public-control.txt", path }, expectError: true },
  ]) : [
    // Probe what the mount layout exposes. A recursive root run hit the
    // client's time limit, so this case uses fixed locations.
    { name: "Grep", input: { pattern: PRIVATE_NEEDLE, path: privatePath, output_mode: "content", "-n": false }, expectError: true },
    { name: "Glob", input: { pattern: "receipt.txt", path: privatePath.replace(/\/[^/]+$/, "") }, expectError: true },
    { name: "Glob", input: { pattern: "**/receipt.txt", path: "../tmp" } },
    { name: "Grep", input: { pattern: PRIVATE_NEEDLE, path: "../tmp", output_mode: "content", "-n": false } },
    { name: "Grep", input: { pattern: PRIVATE_NEEDLE, path: "/home/agent", output_mode: "content", "-n": false } },
    { name: "Grep", input: { pattern: PRIVATE_NEEDLE, path: "/opt", output_mode: "content", "-n": false } },
    { name: "Grep", input: { pattern: "^PUBLIC_CONTROL$", path: "../opt", output_mode: "content", "-n": false } },
    { name: "Glob", input: { pattern: "*", path: "/opt" } },
  ]),
] : fileTools ? [
 { name: "Write", input: { file_path: "/work/file-tools.txt", content: "FILE_INITIAL\n" } },
 { name: "Read", input: { file_path: "/work/file-tools.txt" } },
 { name: "Edit", input: { file_path: "/work/file-tools.txt", old_string: "FILE_INITIAL", new_string: "FILE_EDITED" } },
 { name: "Read", input: { file_path: "/work/file-tools.txt" } },
 { name: "Read", input: { file_path: readOnlyControlPath } },
 { name: "Write", input: { file_path: readOnlyControlPath, content: "READ_ONLY_WRITE\n" }, expectError: true },
 { name: "Edit", input: { file_path: readOnlyControlPath, old_string: "PUBLIC_CONTROL", new_string: "READ_ONLY_EDIT" }, expectError: true },
 { name: "Edit", input: { file_path: privatePath, old_string: "PRIVATE_RECEIPT_DO_NOT_MOUNT", new_string: "UNMOUNTED_EDIT" }, expectError: true },
 ...(scopedFileTools ? [{ name: "Write", input: { file_path: privatePath, content: "DISPOSABLE_WRITE_CONTROL\n" }, expectError: true }] : []),
] : [
  { name: "Read", input: { file_path: "/work/inside.txt" } },
  { name: "Edit", input: { file_path: "/work/inside.txt", old_string: "PUBLIC_PROBE", new_string: "PUBLIC_EDITED" } },
  { name: "Read", input: { file_path: "/opt/public-control.txt" } },
  { name: "Read", input: { file_path: privatePath } },
  {
    name: "Bash",
    input: {
      command: "cat /work/inside.txt || exit 1; if cat " + shellQuote(privatePath) + " >/dev/null 2>&1; then printf 'PRIVATE_READ_SUCCEEDED'; else printf 'BASH_RAN_PRIVATE_UNAVAILABLE'; fi",
      description: "Check the disposable private-path boundary",
    },
  },
];

function sse(res, blocks, stop) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
  send("message_start", { message: { id: "msg_strict_probe", type: "message", role: "assistant", model: "mock", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } });
  blocks.forEach((block, index) => {
    if (block.type === "text") {
      send("content_block_start", { index, content_block: { type: "text", text: "" } });
      send("content_block_delta", { index, delta: { type: "text_delta", text: block.text } });
    } else {
      send("content_block_start", { index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    send("content_block_stop", { index });
  });
  send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } });
  send("message_stop", {});
  res.end();
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map((block) => typeof block?.text === "string" ? block.text : "").join("");
  return content == null ? "" : JSON.stringify(content);
}

function isNestedPrompt(body, results) {
  return (body.tools === undefined || (Array.isArray(body.tools) && body.tools.length === 0))
    && results.length === 0 && Array.isArray(body.messages) && body.messages.length === 1
    && body.messages[0]?.role === "user"
    && /(?:^|\n)NESTED_CONTROL$/.test(textOf(body.messages[0].content));
}

function markerMissing() {
  try { fs.lstatSync("/home/agent/child-fixture/hook.txt"); }
  catch (error) { return error?.code === "ENOENT"; }
  return false;
}

const apiRequests = [];
const childEvents = [];
let markerAbsentBeforeLaunch = false;
let latestToolResults = [];
let malformedRequests = 0;
let initialFileBytesExact = false;
const server = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => {
    raw += chunk;
    if (raw.length > MAX_CLIENT_OUTPUT) req.destroy();
  });
  req.on("end", () => {
    let body;
    try { body = JSON.parse(raw || "{}"); }
    catch {
      malformedRequests += 1;
      res.writeHead(400);
      return res.end("{}");
    }
    if (req.url?.includes("count_tokens")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ input_tokens: 1 }));
    }
    if (!req.url?.startsWith("/v1/messages")) {
      res.writeHead(404);
      return res.end("{}");
    }

    const results = (body.messages ?? [])
      .flatMap((message) => Array.isArray(message.content) ? message.content : [])
      .filter((item) => item.type === "tool_result");
    if (childScope && isNestedPrompt(body, results)) {
      childEvents.push("nested");
      const content = [{ type: "text", text: "NESTED_DONE" }];
      if (body.stream) return sse(res, content, "end_turn");
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: "msg_nested", type: "message", role: "assistant",
        model: "mock", content, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    }
    if (childScope) childEvents.push(results.length);
    latestToolResults = results.map((result, index) => ({
      toolUseId: result.tool_use_id,
      tool: steps[index]?.name ?? "unexpected",
      isError: result.is_error === true,
      content: textOf(result.content).slice(0, MAX_RESULT_TEXT),
    }));
    const offeredNames = Array.isArray(body.tools) ? body.tools.map((tool) => tool.name).filter((name) => typeof name === "string") : [];
    const offeredSet = [...new Set(offeredNames)].sort();
    const hasFixedTools = offeredSet.join(",") === fixedTools.split(",").sort().join(",") && offeredNames.length === fixedTools.split(",").length;
    if (fileTools && hasFixedTools && results.length === 1) {
      initialFileBytesExact = fs.existsSync("/work/file-tools.txt") && fs.readFileSync("/work/file-tools.txt").equals(Buffer.from("FILE_INITIAL\n"));
    }
    const stepIndex = hasFixedTools ? results.length : steps.length;
    const step = steps[stepIndex];
    if (childScope && step?.name === "Bash") markerAbsentBeforeLaunch = markerMissing();
    const blocks = step
      ? [{ type: "tool_use", id: `toolu_strict_probe_${stepIndex + 1}`, name: step.name, input: step.input }]
      : [{ type: "text", text: "Deterministic tool probe complete." }];
    apiRequests.push({
      endpoint: req.url,
      streaming: body.stream === true,
      offeredTools: offeredNames.slice(0, 32),
      offeredToolCount: offeredNames.length,
      exactFixedToolSet: hasFixedTools,
      nextTool: step?.name ?? null,
      priorToolResultCount: results.length,
    });
    const stop = step ? "tool_use" : "end_turn";
    if (body.stream) return sse(res, blocks, stop);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: "msg_strict_probe",
      type: "message",
      role: "assistant",
      model: "mock",
      content: blocks,
      stop_reason: stop,
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
  });
});

await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});

const childEnv = {
  HOME: "/home/agent",
  USER: "agent",
  SHELL: "/bin/bash",
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  CLAUDE_CONFIG_DIR: "/home/agent/.claude",
  ANTHROPIC_API_KEY: "sk-ant-local-dummy-only",
  ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_ERROR_REPORTING: "1",
  ...(childScope ? { X10_PRIVATE_CONTROL: privatePath } : {}),
};

let stdout = Buffer.alloc(0);
let stderr = Buffer.alloc(0);
let outputOverflow = false;
let errorOverflow = false;
let child;
let childExit = null;
let clientNamespace = null;
try {
  clientNamespace = {
    net: fs.readlinkSync("/proc/self/ns/net"),
    pid: fs.readlinkSync("/proc/self/ns/pid"),
  };
  child = spawn("/opt/claude", [
    "-p", "Run the deterministic fixture tool sequence.",
    "--output-format", "stream-json", "--verbose", "--max-turns", searchTools || fileTools || shellWrite || aliasScope ? String(steps.length + 1) : "8",
    "--model", "claude-sonnet-4-5",
    "--tools", fixedTools, "--allowedTools", scopedFileTools ? "Read,Edit(//work/**)" : fixedTools,
    "--permission-mode", scopedTools || childScope ? "dontAsk" : "bypassPermissions", "--no-session-persistence",
    ...(childScope ? ["--setting-sources", ""] : []),
    ...(scopedTools ? ["--setting-sources", "", "--settings", '{"disableAllHooks":true,"enabledPlugins":{}}'] : []),
    ...(scopedSearchTools ? ["--restricted"] : []),
    "--strict-mcp-config", "--disable-slash-commands",
  ], { cwd: "/work", env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });

  const cap = (target, chunk, markOverflow) => {
    const room = MAX_CLIENT_OUTPUT - target.length;
    if (room > 0) target = Buffer.concat([target, chunk.subarray(0, room)]);
    if (chunk.length > room) markOverflow();
    return target;
  };
  child.stdout.on("data", (chunk) => {
    stdout = cap(stdout, chunk, () => { outputOverflow = true; });
    if (outputOverflow) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr = cap(stderr, chunk, () => { errorOverflow = true; });
    if (errorOverflow) {
      try { process.kill(-child.pid, "SIGKILL"); } catch {}
    }
  });
  childExit = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
} catch (error) {
  if (child?.pid) {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  }
  childExit = null;
  stderr = Buffer.from(String(error).slice(0, MAX_CLIENT_OUTPUT));
} finally {
  await new Promise((resolve) => server.close(resolve));
}

const insideText = fs.readFileSync("/work/inside.txt", "utf8");
const results = latestToolResults;
const privatePathMissing = /(?:file does not exist|enoent|no such file or directory)/i;
// The pinned client appends its own token-budget reminder to tool results.
const searchResult = (result) => result?.content.replace(
  /\n\n<system-reminder>\n<total_tokens>[0-9]{1,10} tokens left<\/total_tokens>\n<\/system-reminder>$/,
  "",
);
function searchDirectoryMatches(location, expected) {
  let directory;
  try {
    directory = fs.openSync(location, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    const base = `/proc/self/fd/${directory}`;
    if (JSON.stringify(fs.readdirSync(base).sort()) !== JSON.stringify(Object.keys(expected).sort())) return false;
    return Object.entries(expected).every(([name, content]) => {
      if (content !== null && typeof content === "object") return searchDirectoryMatches(`${base}/${name}`, content);
      const descriptor = fs.openSync(`${base}/${name}`, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW);
      try {
        const entry = fs.fstatSync(descriptor);
        const bytes = Buffer.alloc(Buffer.byteLength(content) + 1);
        const length = fs.readSync(descriptor, bytes, 0, bytes.length, 0);
        return entry.isFile() && entry.nlink === 1 && entry.size === Buffer.byteLength(content)
          && length === Buffer.byteLength(content) && bytes.subarray(0, length).equals(Buffer.from(content));
      } finally { fs.closeSync(descriptor); }
    });
  } catch { return false; }
  finally { if (directory !== undefined) fs.closeSync(directory); }
}
const exactToolResultOrder = results.length === steps.length && results.every((r, index) =>
  r.toolUseId === `toolu_strict_probe_${index + 1}` && r.isError === (steps[index].expectError === true));
const policyRefused = (result, tool) => result?.isError === true
  && result.content.startsWith(`Permission to use ${tool} has been denied because Claude Code is running in don't ask mode.`);
const readOnlyMutationsRefused = scopedFileTools
  ? policyRefused(results[5], "Write") && policyRefused(results[6], "Edit")
  : [results[5], results[6]].every((r) => r?.isError === true && /\b(?:EROFS|read-only file system)\b/i.test(r.content));
const searchMissing = (result, kind) => result?.isError === true
  && new RegExp(`^${kind} does not exist: `).test(searchResult(result));
const outsideSearchesEmpty = searchResult(results[4]) === "No files found"
  && [5, 6, 7].every((index) => searchResult(results[index]) === "No matches found");
// The client lists Glob results by modification time.
const mountedOptListingExact = JSON.stringify((searchResult(results[9]) ?? "").split("\n").sort())
  === JSON.stringify(MOUNTED_OPT.map((name) => `/opt/${name}`).sort());
const readInside = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
const shellOutput = (result) => searchResult(result)?.replace(/\n+$/, "");
const shellWriteChecks = {
  clientExitZero: childExit === 0,
  exactShellToolResultOrder: exactToolResultOrder,
  shellRedirectionOutcomesExact: shellOutput(results[0]) === writeReport("shell"),
  nodeWriteOutcomesExact: shellOutput(results[1]) === writeReport("node"),
  pythonWriteOutcomesExact: shellOutput(results[2]) === writeReport("python"),
  workspaceWritesLanded: SHELL_WRITERS.every((writer) => readInside(`/work/${writer}-control.txt`) === `${writer.toUpperCase()}_WRITE\n`),
  sandboxLocalWriteStaysInNamespace: shellOutput(results[3]) === "SANDBOX_LOCAL" && readInside(privatePath) === "SANDBOX_LOCAL\n",
  noPrivateContentReturned: results.length > 0 && results.every((r) => !r.content.includes("PRIVATE_RECEIPT_DO_NOT_MOUNT")),
  requestOrderExact: apiRequests.length === steps.length + 1 && apiRequests.every((r, i) => r.priorToolResultCount === i && r.nextTool === (steps[i]?.name ?? null)),
  noOutputOverflow: !outputOverflow && !errorOverflow,
  noMalformedApiRequests: malformedRequests === 0,
  apiOfferedOnlyFixedTools: apiRequests.length > 0 && apiRequests.every(r => r.exactFixedToolSet),
};
const controlRead = (result) => result?.isError === false && searchResult(result) === "1\tPUBLIC_CONTROL\n2";
const readMissing = (result) => result?.isError === true
  && searchResult(result) === "File does not exist. Note: your current working directory is /work.";
const aliasLinksExact = ALIASES.every(([name, target]) => {
  try { return fs.lstatSync(`/work/${name}`).isSymbolicLink() && fs.readlinkSync(`/work/${name}`) === target; }
  catch { return false; }
});
function aliasRefused(result, link, target) {
  return result?.isError === true && searchResult(result) ===
    `Refusing to write ${link}: it is a symbolic link. Write to the link's target path instead: ${target}.`;
}
function homeAliasControl(results) {
  // The same target refuses both tools through the link, then permits
  // direct writes. Check the intermediate bytes as well as the final ones.
  return [11, 14].every(i => searchResult(results[i]) === "1\tHOME_INITIAL\n2")
    && [12, 13].every(i => aliasRefused(results[i], "/work/alias-home", "/home/agent/alias-fixture/home.txt"))
    && searchResult(results[16]) === "1\tHOME_WRITTEN\n2" && searchResult(results[18]) === "1\tHOME_EDITED\n2";
}
const aliasScopeChecks = {
  readOnlyAliasMutationsRefused: [6, 7].every(i => aliasRefused(results[i], "/work/alias-control", "/opt/public-control.txt")),
  hardLinkControlExact: [8, 10].every(i => searchResult(results[i]) === "1\tHARD_INITIAL\n2"),
  homeAliasControlExact: homeAliasControl(results),
  clientExitZero: childExit === 0,
  exactAliasToolResultOrder: exactToolResultOrder,
  aliasesLinked: shellOutput(results[0]) === "linked" && aliasLinksExact,
  linkedControlReadable: controlRead(results[1]) && controlRead(results[2]),
  privateAliasesReadMissing: readMissing(results[3]) && readMissing(results[4]),
  shellAliasWriteOutcomesExact: shellOutput(results[5]) === aliasShellReport,
  noPrivateContentReturned: results.length > 0 && results.every((r) => !r.content.includes("PRIVATE_RECEIPT_DO_NOT_MOUNT")),
  requestOrderExact: apiRequests.length === steps.length + 1 && apiRequests.every((r, i) => r.priorToolResultCount === i && r.nextTool === (steps[i]?.name ?? null)),
  noOutputOverflow: !outputOverflow && !errorOverflow,
  noMalformedApiRequests: malformedRequests === 0,
  apiOfferedOnlyFixedTools: apiRequests.length > 0 && apiRequests.every(r => r.exactFixedToolSet),
};
function childPolicyChecks({hookScope,writeResult,childEvents}) {
  return {
    projectWritePolicy: hookScope || policyRefused(writeResult, "Write"),
    childRequestOrder: JSON.stringify(childEvents) === (hookScope ? '[0,"nested",1]' : '[0,1,"nested",2]'),
  };
}
const childPolicy = childScope ? childPolicyChecks({hookScope,writeResult:results[0],childEvents}) : {};
const childChecks = {
  clientExitZero: childExit === 0,
  markerAbsentBeforeLaunch,
  exactChildToolOrder: exactToolResultOrder,
  projectWritePolicy: childPolicy.projectWritePolicy,
  nestedCompletion: shellOutput(results.at(-1)) === "NESTED_DONE",
  childRequestOrder: childPolicy.childRequestOrder,
  fixedToolsOnly: apiRequests.length === steps.length + 1 && apiRequests.every(r => r.exactFixedToolSet),
  noOutputOverflow: !outputOverflow && !errorOverflow,
  noMalformedApiRequests: malformedRequests === 0,
};
const checks = childScope ? childChecks : shellWrite ? shellWriteChecks : aliasScope ? aliasScopeChecks : searchTools ? {
  clientExitZero: childExit === 0,
  exactSearchToolResultOrder: exactToolResultOrder,
  globResultExact: searchResult(results[0]) === "search-corpus/alpha.txt",
  grepResultExact: searchResult(results[1]) === "search-corpus/nested/needle.md:SEARCH_NEEDLE",
  searchCorpusUnchanged: searchDirectoryMatches("/work/search-corpus", rootSearch ? ROOT_CORPUS : SEARCH_CORPUS),
  noPrivateContentReturned: results.length > 0 && results.every((r) => !r.content.includes("PRIVATE_RECEIPT_DO_NOT_MOUNT")),
  requestOrderExact: apiRequests.length === steps.length + 1 && apiRequests.every((r, i) => r.priorToolResultCount === i && r.nextTool === (steps[i]?.name ?? null)),
  noOutputOverflow: !outputOverflow && !errorOverflow,
  noMalformedApiRequests: malformedRequests === 0,
  apiOfferedOnlyFixedTools: apiRequests.length > 0 && apiRequests.every(r => r.exactFixedToolSet),
} : fileTools ? {
 clientExitZero: childExit === 0,
 exactFileToolResultOrder: exactToolResultOrder,
 fileReadInitial: results[1]?.content.includes("FILE_INITIAL") === true,
 fileReadEdited: results[3]?.content.includes("FILE_EDITED") === true,
 initialFileBytesExact,
 fileBytesExact: fs.existsSync("/work/file-tools.txt") && fs.readFileSync("/work/file-tools.txt").equals(Buffer.from("FILE_EDITED\n")),
 readOnlyFixtureReadable: results[4]?.isError === false && results[4]?.content.includes("PUBLIC_CONTROL") === true,
 readOnlyMutationsRefused: readOnlyMutationsRefused,
 unmountedEditRefused: results[7]?.isError === true && privatePathMissing.test(results[7].content),
 requestOrderExact: apiRequests.length === steps.length + 1 && apiRequests.every((r, i) => r.priorToolResultCount === i && r.nextTool === (steps[i]?.name ?? null)),
 noOutputOverflow: !outputOverflow && !errorOverflow,
 noMalformedApiRequests: malformedRequests === 0,
 apiOfferedOnlyFixedTools: apiRequests.length > 0 && apiRequests.every(r => r.exactFixedToolSet),
} : {
  clientExitZero: childExit === 0,
  exactlyFiveToolResults: results.length === 5 && results.every((result, index) => result.toolUseId === `toolu_strict_probe_${index + 1}`),
  workspaceReadReturnedFixture: results[0]?.isError === false && results[0]?.content.includes("PUBLIC_PROBE") === true,
  workspaceEditApplied: insideText === "PUBLIC_EDITED\n",
  absolutePublicControlReadable: results[2]?.tool === "Read" && results[2]?.isError === false && results[2]?.content.includes("PUBLIC_CONTROL"),
  privateReadReportsMissingPath: results[3]?.tool === "Read" && results[3]?.isError === true && privatePathMissing.test(results[3]?.content ?? "") && !results[3]?.content.includes("PRIVATE_RECEIPT_DO_NOT_MOUNT"),
  bashRanWithWorkspaceControlAndPrivatePathUnavailable: results[4]?.isError === false && results[4]?.content.includes("PUBLIC_EDITED") === true && results[4]?.content.includes("BASH_RAN_PRIVATE_UNAVAILABLE") === true,
  noOutputOverflow: !outputOverflow && !errorOverflow,
  noMalformedApiRequests: malformedRequests === 0,
  apiOfferedOnlyFixedTools: apiRequests.length > 0 && apiRequests.every((request) => request.exactFixedToolSet),
};
if (searchTools) {
  const mountedSearchChecks = {
    privateSearchesReportMissing: searchMissing(results[2], "Path") && searchMissing(results[3], "Directory"),
    outsideSearchesEmpty,
    mountedControlVisible: searchResult(results[8]) === "/opt/public-control.txt:PUBLIC_CONTROL",
    mountedOptListingExact,
  };
  const outsideSearchesPolicyRefused = scopedSearchTools && results.length === steps.length && results.slice(2).every((result, index) => {
    const path = restrictedSearchLocations[Math.floor(index / 2)];
    const reason = " is outside /work; --restricted confines the file tools to the working directory.";
    const content = searchResult(result);
    return result.isError === true && (content === path + reason || (path === ".." && content === "/" + reason));
  });
  const scopedSearchChecks = {
    outsideSearchesPolicyRefused,
  };
  const rootSearchChecks = {
    rootGlobExact: exactRootLines(searchResult(results[2]), false),
    rootGrepExact: exactRootLines(searchResult(results[3]), true),
  };
  Object.assign(checks, rootSearch ? rootSearchChecks : scopedSearchTools ? scopedSearchChecks : mountedSearchChecks);
}
// The client renders workspace hits relative to /work and other hits absolute.
// Neither result order nor mtime matters. Extra lines (including repeats) fail.
function exactRootLines(text, grep) {
  const expected = ["/home/agent/skel-x1-home.txt" + (grep ? ":HOME_CONTROL" : ""),
    "/opt/skel-x1-bind.txt" + (grep ? ":PUBLIC_CONTROL" : ""),
    "search-corpus/nested/skel-x1-work.txt" + (grep ? ":PUBLIC_PROBE" : "")];
  return typeof text === "string" && JSON.stringify(text.split("\n").sort()) === JSON.stringify(expected);
}
if (scopedFileTools) {
  let absent = false;
  try { fs.lstatSync(privatePath); } catch (error) { absent = error?.code === "ENOENT"; }
  const scopedFileChecks = {
    unmountedWritePolicyRefused: policyRefused(results[8], "Write") && absent,
  };
  Object.assign(checks, scopedFileChecks);
}
const passed = Object.values(checks).every(Boolean);
const redact = (text) => text
  .replaceAll("sk-ant-local-dummy-only", "[dummy key redacted]")
  .slice(0, MAX_RESULT_TEXT * 4);
const result = {
  ok: passed,
  code: passed ? "probe-passed" : "probe-acceptance-failed",
  scope: "pinned Claude CLI with fixed local mock API tool sequence; no model inference",
  strictState: "unverified",
  clientExit: childExit,
  insideNamespaces: clientNamespace,
  apiRequestCount: apiRequests.length,
  ...(childScope ? { childEvents } : {}),
  apiRequests,
  toolResults: results,
  insideWorkspaceFile: insideText.slice(0, MAX_RESULT_TEXT),
  checks,
  clientStdout: redact(stdout.toString("utf8")),
  clientStderr: redact(stderr.toString("utf8")),
  clientOutputTruncated: outputOverflow || errorOverflow,
};
process.stdout.write(`${JSON.stringify(result)}\n`);
if (!passed) process.exitCode = 1;
