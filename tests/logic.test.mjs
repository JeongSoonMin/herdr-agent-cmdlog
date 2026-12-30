// Pure-logic tests for agent-cmdlog parsing, filtering, terminal matching and formatting.
// Run: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import {
  stripAnsi, normalizeTs, cleanOutput, clipTail, shortHash,
  parseOpenCodeRows, parseHermesRows, parseClaudeTranscript, parseCodexTranscript, parseAgyTranscript, fileUriToPath,
  ageOutRunning, mergeCommands, filterCommands, summarize,
  matchTerminalForItem, terminalMatcher, matchesTerminal, appMatchesSource,
  formatAgo, formatDateTime, formatWhen, formatDuration, clipDetail, oneLine, baseName, parseStatOut, isModVisibleInLayout,
  findModBlockPath, planPanelToggle,
} from "../mods/agent-cmdlog/logic.js";

// ------------------------------------------------------------------ utilities

test("stripAnsi removes CSI colors, OSC titles and stray escapes", () => {
  assert.equal(stripAnsi("\u001b[31mred\u001b[0m plain"), "red plain");
  assert.equal(stripAnsi("\u001b]0;title\u0007after"), "after");
  assert.equal(stripAnsi("\u001b]8;;https://x\u001b\\link\u001b]8;;\u001b\\"), "link");
  assert.equal(stripAnsi(null), "");
});

test("normalizeTs treats small numbers as seconds and strings flexibly", () => {
  assert.equal(normalizeTs(1797593377534), 1797593377534);
  assert.equal(normalizeTs(1797441774.25), 1797441774250);
  assert.equal(normalizeTs("1797593377534"), 1797593377534);
  assert.equal(normalizeTs("2026-12-18T10:00:00.000Z"), Date.parse("2026-12-18T10:00:00.000Z"));
  assert.equal(normalizeTs(""), 0);
  assert.equal(normalizeTs(null), 0);
  assert.equal(normalizeTs("not a date"), 0);
  assert.equal(normalizeTs(-5), 0);
});

test("cleanOutput trims trailing space, strips ANSI and clips long tails", () => {
  assert.equal(cleanOutput("\u001b[32mok\u001b[0m\n\n"), "ok");
  assert.equal(cleanOutput("   \n"), null);
  assert.equal(cleanOutput(null), null);
  const long = "a".repeat(50) + "TAIL";
  const clipped = cleanOutput(long, 10);
  assert.equal(clipped, "…" + "a".repeat(5) + "TAIL");
  assert.equal(clipTail("x".repeat(20), 8), "…" + "x".repeat(7));
  assert.equal(clipTail("short", 8), "short");
});

test("shortHash is stable and URL/attribute safe", () => {
  const h = shortHash("opencode:msg_1:0");
  assert.match(h, /^[0-9a-z]+$/);
  assert.equal(h, shortHash("opencode:msg_1:0"));
  assert.notEqual(h, shortHash("opencode:msg_1:1"));
});

// ---------------------------------------------------------------- OpenCode

test("parseOpenCodeRows maps running/completed/error states and exit codes", () => {
  const T = 1_797_593_377_000;
  const rows = [
    { pid: "m1:0", sid: "ses_a", ts: T + 4000, status: "running", meta: null, cmd: "npm test", exit: null, ran: T + 4100, done: null, out: null, title: "Fix tests", dir: "/repo" },
    { pid: "m1:1", sid: "ses_a", ts: T + 3000, status: "completed", meta: "completed", cmd: "git status", exit: 0, ran: T + 3100, done: T + 3250, out: "\u001b[32mclean\u001b[0m\n", title: "Fix tests", dir: "/repo" },
    { pid: "m1:2", sid: "ses_b", ts: T + 2000, status: "completed", meta: "completed", cmd: "make", exit: 2, ran: T + 2100, done: T + 2600, out: "boom", title: "Build", dir: "/other" },
    { pid: "m1:3", sid: "ses_b", ts: T + 1000, status: "error", meta: null, cmd: "bad", exit: null, ran: null, done: null, out: null, title: null, dir: null },
    { pid: "m1:4", sid: "ses_b", ts: T, status: "completed", meta: "timeout", cmd: "sleep 99", exit: 0, ran: null, done: null, out: null, title: null, dir: null },
    { pid: "m1:5", sid: "ses_b", ts: T - 1000, status: "completed", meta: "completed", cmd: "   ", exit: 0, ran: null, done: null, out: null, title: null, dir: null },
  ];
  const items = parseOpenCodeRows(rows);
  assert.equal(items.length, 5);
  const byUid = Object.fromEntries(items.map((i) => [i.uid, i]));
  assert.equal(byUid["m1:0"].status, "running");
  assert.equal(byUid["m1:0"].id, "opencode:m1:0");
  assert.equal(byUid["m1:0"].source, "opencode");
  assert.equal(byUid["m1:0"].durationMs, null);
  assert.equal(byUid["m1:0"].output, null);
  assert.equal(byUid["m1:1"].status, "ok");
  assert.equal(byUid["m1:1"].exit, 0);
  assert.equal(byUid["m1:1"].durationMs, 150);
  assert.equal(byUid["m1:1"].output, "clean");
  assert.equal(byUid["m1:2"].status, "error");
  assert.equal(byUid["m1:2"].exit, 2);
  assert.equal(byUid["m1:2"].durationMs, 500);
  assert.equal(byUid["m1:3"].status, "error");
  assert.equal(byUid["m1:3"].exit, null);
  assert.equal(byUid["m1:4"].status, "error"); // metadata timeout wins over exit 0
  assert.equal(byUid["m1:5"], undefined); // blank commands skipped
});

test("parseOpenCodeRows copes with junk input", () => {
  assert.deepEqual(parseOpenCodeRows(null), []);
  assert.deepEqual(parseOpenCodeRows([null, 42, {}, { cmd: "x" }]), []);
});

// ------------------------------------------------------------------ Hermes

test("parseHermesRows extracts terminal calls and joins results", () => {
  const calls = [
    {
      sid: "local-1", ts: 1797441774.25, dir: "/Users/me", name: null,
      calls: JSON.stringify([
        { id: "call_a", call_id: "call_a", type: "function", function: { name: "terminal", arguments: JSON.stringify({ command: "ls -la" }) } },
        { id: "call_b", call_id: "call_b", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "x" }) } },
        { id: "call_c", call_id: "call_c", type: "function", function: { name: "terminal", arguments: JSON.stringify({ command: "pwd" }) } },
      ]),
    },
    {
      sid: "local-2", ts: 1797441700, dir: "/tmp", name: "scratch",
      calls: JSON.stringify([
        { id: "call_d", call_id: "call_d", type: "function", function: { name: "terminal", arguments: JSON.stringify({ command: "sleep 5" }) } },
      ]),
    },
  ];
  const results = [
    { cid: "call_a", ts: 1797441775.0, exit: 0, out: "total 0\n" },
    { cid: "call_c", ts: 1797441776.0, exit: 1, out: "denied" },
  ];
  const now = 1797441800 * 1000;
  const items = parseHermesRows(calls, results, now);
  assert.equal(items.length, 3);
  const a = items.find((i) => i.uid === "call_a");
  assert.equal(a.command, "ls -la");
  assert.equal(a.status, "ok");
  assert.equal(a.exit, 0);
  assert.equal(a.output, "total 0");
  assert.equal(a.durationMs, 750);
  assert.equal(a.id, "hermes:call_a");
  const c = items.find((i) => i.uid === "call_c");
  assert.equal(c.status, "error");
  assert.equal(c.exit, 1);
  // call_d has no result yet but is recent -> running
  const d = items.find((i) => i.uid === "call_d");
  assert.equal(d.status, "running");
  assert.equal(d.title, "scratch");
  // old call with no result -> unknown
  const old = parseHermesRows(
    [{ sid: "s", ts: 1000, dir: null, calls: JSON.stringify([{ call_id: "call_old", function: { name: "terminal", arguments: "{\"command\":\"echo\"}" } }]) }],
    [], 10_000_000
  );
  assert.equal(old[0].status, "unknown");
});

test("parseHermesRows survives malformed tool_calls and arguments", () => {
  assert.deepEqual(parseHermesRows(null, null), []);
  assert.equal(parseHermesRows([{ sid: "s", ts: 1, calls: "not json" }], []).length, 0);
  assert.equal(parseHermesRows([{ sid: "s", ts: 1, calls: JSON.stringify([{ call_id: "c", function: { name: "terminal", arguments: "{" } }]) }], []).length, 0);
});

// ------------------------------------------------------------- Claude Code

function claudeLine(obj) { return JSON.stringify(obj) + "\n"; }

test("parseClaudeTranscript pulls Bash tool_use blocks and joins tool_result", () => {
  const t0 = "2026-12-18T10:00:00.000Z";
  const t1 = "2026-12-18T10:00:02.500Z";
  const text = [
    claudeLine({ type: "custom-title", customTitle: "Fix login" }),
    claudeLine({ type: "assistant", sessionId: "sess-uuid", cwd: "/repo", timestamp: t0,
      message: { role: "assistant", content: [
        { type: "text", text: "Let me check." },
        { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/repo/a" } },
        { type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "git status\n", description: "Status" } },
      ] } }),
    claudeLine({ type: "user", sessionId: "sess-uuid", cwd: "/repo", timestamp: t1,
      message: { role: "user", content: [
        { type: "tool_result", tool_use_id: "toolu_1", is_error: false, content: "file body" },
        { type: "tool_result", tool_use_id: "toolu_2", is_error: false, content: [{ type: "text", text: "on branch main\n\u001b[33mnothing\u001b[0m to commit" }] },
      ] } }),
  ].join("");
  const items = parseClaudeTranscript(text, { sid: "sess-uuid", now: Date.parse("2026-12-18T10:10:00Z") });
  assert.equal(items.length, 1);
  const it = items[0];
  assert.equal(it.id, "claude:toolu_2");
  assert.equal(it.source, "claude");
  assert.equal(it.sid, "sess-uuid");
  assert.equal(it.title, "Fix login");
  assert.equal(it.dir, "/repo");
  assert.equal(it.command, "git status");
  assert.equal(it.status, "ok");
  assert.equal(it.exit, 0);
  assert.equal(it.durationMs, 2500);
  assert.equal(it.output, "on branch main\nnothing to commit");
  assert.equal(it.ts, Date.parse(t0));
});

test("parseClaudeTranscript reports errors and reads Exit code from result text", () => {
  const now = Date.parse("2026-12-18T10:10:00Z");
  const text = [
    claudeLine({ type: "agent-name", agentName: "Build" }),
    claudeLine({ type: "assistant", sessionId: "s1", cwd: "/repo", timestamp: "2026-12-18T10:00:00Z",
      message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_e", name: "Bash", input: { command: "make" } }] } }),
    claudeLine({ type: "user", timestamp: "2026-12-18T10:00:01Z",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_e", is_error: true, content: "Exit code 2\nmake: *** [all] Error 2" }] } }),
    claudeLine({ type: "assistant", timestamp: "2026-12-18T10:00:05Z",
      message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_r", name: "Bash", input: { command: "sleep 30", description: "Wait" } }] } }),
  ].join("");
  const items = parseClaudeTranscript(text, { now });
  assert.equal(items.length, 2);
  const err = items.find((i) => i.uid === "toolu_e");
  assert.equal(err.status, "error");
  assert.equal(err.exit, 2);
  assert.equal(err.title, "Build");
  const running = items.find((i) => i.uid === "toolu_r");
  assert.equal(running.status, "running");
  assert.equal(running.exit, null);
  assert.equal(running.desc, "Wait");
  // stale dangling call -> unknown
  const stale = parseClaudeTranscript(text, { now: now + 60 * 60 * 1000 });
  assert.equal(stale.find((i) => i.uid === "toolu_r").status, "unknown");
});

test("parseClaudeTranscript ignores malformed lines and non-Bash tools", () => {
  const text = "garbage\n" + claudeLine({ type: "assistant", message: { content: [{ type: "tool_use", id: "x", name: "Write", input: { command: "nope" } }] } });
  assert.deepEqual(parseClaudeTranscript(text, {}), []);
  assert.deepEqual(parseClaudeTranscript(null, {}), []);
});

// ------------------------------------------------------------- Codex

function codexLine(ts, type, payload) { return JSON.stringify({ timestamp: ts, type, payload }) + "\n"; }

test("parseCodexTranscript pairs shell_command calls with outputs", () => {
  const t0 = "2026-12-18T10:00:00.000Z";
  const t1 = "2026-12-18T10:00:03.000Z";
  const text = [
    codexLine(t0, "session_meta", { id: "codex-sess", cwd: "/repo" }),
    codexLine(t0, "response_item", { type: "function_call", name: "shell_command", call_id: "call_1", arguments: JSON.stringify({ command: "git status" }) }),
    codexLine(t1, "response_item", { type: "function_call_output", call_id: "call_1", output: "Exit code: 0\nWall time: 0.1 seconds\nOutput:\nOn branch main" }),
    codexLine(t1, "response_item", { type: "function_call", name: "shell_command", call_id: "call_2", arguments: JSON.stringify({ command: ["pnpm", "test"] }) }),
  ].join("");
  const items = parseCodexTranscript(text, { now: Date.parse("2026-12-18T10:10:00Z") });
  assert.equal(items.length, 2);
  assert.equal(items[0].source, "codex");
  assert.equal(items[0].sid, "codex-sess");
  assert.equal(items[0].dir, "/repo");
  assert.equal(items[0].status, "ok");
  assert.equal(items[0].exit, 0);
  assert.equal(items[0].durationMs, 3000);
  assert.equal(items[1].command, "pnpm test");
  assert.equal(items[1].status, "running");
});

test("parseCodexTranscript shows non-shell tools and failed exits", () => {
  const text = [
    codexLine("2026-12-18T10:00:00.000Z", "response_item", { type: "function_call", name: "apply_patch", call_id: "p1", arguments: JSON.stringify({ input: "*** Begin Patch\n*** Update File: a.js\n" }) }),
    codexLine("2026-12-18T10:00:01.000Z", "response_item", { type: "function_call_output", call_id: "p1", output: "Exit code: 0\nOutput:\nSuccess. Updated the following files:\nM a.js" }),
    codexLine("2026-12-18T10:00:02.000Z", "response_item", { type: "function_call", name: "shell_command", call_id: "c9", arguments: JSON.stringify({ command: "make" }) }),
    codexLine("2026-12-18T10:00:03.000Z", "response_item", { type: "function_call_output", call_id: "c9", output: "Exit code: 2\nOutput:\nboom" }),
  ].join("");
  const items = parseCodexTranscript(text, { now: Date.parse("2026-12-18T10:10:00Z") });
  assert.equal(items.length, 2);
  assert.equal(items[0].command, "apply_patch *** Begin Patch");
  assert.equal(items[0].status, "ok");
  assert.equal(items[1].status, "error");
  assert.equal(items[1].exit, 2);
});

// ------------------------------------------------------------- Antigravity

function agyLine(obj) { return JSON.stringify(obj); }

test("parseAgyTranscript pairs run_command calls with positional GENERIC results", () => {
  const now = Date.parse("2026-12-18T10:10:00Z");
  const text = [
    agyLine({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", source_x: 1, created_at: "2026-12-18T10:00:00Z", content: "fix it" }),
    agyLine({ step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", created_at: "2026-12-18T10:00:00Z", tool_calls: [
      { name: "run_command", args: { CommandLine: "ls -la\n", toolSummary: "List files" } },
      { name: "read_file", args: { Path: "/repo/a" } },
      { name: "run_command", args: { CommandLine: "make test" } },
    ] }),
    agyLine({ step_index: 2, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:00:01Z",
      content: "Created At: 2026-12-18T19:00:01+09:00\nCompleted At: 2026-12-18T19:00:02+09:00\nCommand exited with code 0.\n\nCommand output:\n\u001b[32mfile a\u001b[0m\n" }),
    agyLine({ step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:00:01Z",
      content: "Created At: 2026-12-18T19:00:01+09:00\nCompleted At: 2026-12-18T19:00:02+09:00\nShowing lines 1-2 of 2\n1: x" }),
    agyLine({ step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:00:03Z",
      content: "Created At: 2026-12-18T19:00:02+09:00\nCompleted At: 2026-12-18T19:00:03+09:00\nCommand exited with code 2.\n\nCommand output:\nboom" }),
    "not json at all",
  ].join("\n") + "\n";
  const items = parseAgyTranscript(text, { sid: "conv-1", title: "Fix build", dir: "/repo", now });
  assert.equal(items.length, 2);
  const [a, b] = items;
  assert.equal(a.id, "antigravity:conv-1:1:0");
  assert.equal(a.uid, "conv-1:1:0");
  assert.equal(a.source, "antigravity");
  assert.equal(a.sid, "conv-1");
  assert.equal(a.title, "Fix build");
  assert.equal(a.dir, "/repo");
  assert.equal(a.command, "ls -la");
  assert.equal(a.desc, "List files");
  assert.equal(a.ts, Date.parse("2026-12-18T10:00:00Z"));
  assert.equal(a.status, "ok");
  assert.equal(a.exit, 0);
  assert.equal(a.durationMs, 1000);
  assert.equal(a.output, "file a");
  assert.equal(b.id, "antigravity:conv-1:1:2");
  assert.equal(b.command, "make test");
  assert.equal(b.status, "error");
  assert.equal(b.exit, 2);
  assert.equal(b.durationMs, 1000);
  assert.equal(b.output, "boom");
});

test("parseAgyTranscript handles background tasks, cancellations, exit_code fields and dangling calls", () => {
  const now = Date.parse("2026-12-18T10:10:00Z");
  const text = [
    agyLine({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-18T10:05:00Z", tool_calls: [
      { name: "run_command", args: { CommandLine: "sleep 99" } },
      { name: "run_command", args: { CommandLine: "echo hi" } },
      { name: "read_file", args: {} },
      { name: "run_command", args: { CommandLine: "   " } },
    ] }),
    // background task: no exit code, status RUNNING, log output only
    agyLine({ step_index: 2, type: "GENERIC", status: "RUNNING", created_at: "2026-12-18T10:05:01Z",
      content: "Created At: 2026-12-18T19:05:01+09:00\nCompleted At: 2026-12-18T19:05:01+09:00\nTool is running as a background task with task id: conv-1/task-14\nTask Description: sleep 99\nTask logs are available at: file:///tmp/task-14.log\nLog output:\n<truncated 2 lines>\nline one\n" }),
    // exit_code field without "Command exited with code" text
    agyLine({ step_index: 3, type: "GENERIC", status: "DONE", exit_code: 7, created_at: "2026-12-18T10:05:04Z",
      content: "Created At: 2026-12-18T19:05:02+09:00\nCompleted At: 2026-12-18T19:05:04+09:00\nSomething broke\n\nCommand output:\nerr detail" }),
    agyLine({ step_index: 4, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:05:04Z",
      content: "Created At: 2026-12-18T19:05:02+09:00\nCompleted At: 2026-12-18T19:05:04+09:00\nShowing lines 1-1 of 1" }),
    // next step: canceled + exit_code 0 + no output
    agyLine({ step_index: 5, type: "PLANNER_RESPONSE", created_at: "2026-12-18T10:06:00Z", tool_calls: [
      { name: "run_command", args: { CommandLine: "sleep 5" } },
      { name: "run_command", args: { CommandLine: "true" } },
    ] }),
    agyLine({ step_index: 6, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:06:02Z",
      content: "Created At: 2026-12-18T19:06:00+09:00\nCompleted At: 2026-12-18T19:06:02+09:00\nStep was canceled" }),
    agyLine({ step_index: 7, type: "GENERIC", status: "DONE", exit_code: 0, created_at: "2026-12-18T10:06:02Z",
      content: "Created At: 2026-12-18T19:06:00+09:00\nCompleted At: 2026-12-18T19:06:01+09:00\nCommand exited with code 0.\n\nNo output from the command." }),
    // dangling call (transcript ends mid-run)
    agyLine({ step_index: 8, type: "PLANNER_RESPONSE", created_at: "2026-12-18T10:09:50Z", tool_calls: [
      { name: "run_command", args: { CommandLine: "npm test" } },
    ] }),
  ].join("\n");
  const items = parseAgyTranscript(text, { sid: "conv-2", now });
  assert.equal(items.length, 5);
  const [bg, echoHi, canceled, ran, dangling] = items;
  assert.equal(bg.command, "sleep 99");
  assert.equal(bg.status, "running");
  assert.equal(bg.exit, null);
  assert.equal(bg.durationMs, null);
  assert.equal(bg.output, "<truncated 2 lines>\nline one");
  assert.equal(echoHi.command, "echo hi");
  assert.equal(echoHi.status, "error");
  assert.equal(echoHi.exit, 7);
  assert.equal(echoHi.durationMs, 2000);
  assert.equal(echoHi.output, "err detail");
  assert.equal(canceled.command, "sleep 5");
  assert.equal(canceled.status, "error");
  assert.equal(canceled.exit, null);
  assert.equal(canceled.durationMs, 2000);
  assert.equal(canceled.output, null);
  assert.equal(ran.command, "true");
  assert.equal(ran.status, "ok");
  assert.equal(ran.exit, 0);
  assert.equal(ran.durationMs, 1000);
  assert.equal(ran.output, null); // "No output from the command."
  assert.equal(dangling.command, "npm test");
  assert.equal(dangling.status, "running");
  assert.equal(dangling.output, null);

  // 20 minutes later running calls with no exit are "unknown"
  const stale = parseAgyTranscript(text, { sid: "conv-2", now: now + 20 * 60 * 1000 });
  assert.equal(stale.find((i) => i.command === "npm test").status, "unknown");
  assert.equal(stale.find((i) => i.command === "sleep 99").status, "unknown");
  assert.equal(stale.find((i) => i.command === "echo hi").status, "error");
});

test("parseAgyTranscript handles empty or malformed input and blank metadata", () => {
  assert.deepEqual(parseAgyTranscript(null, {}), []);
  assert.deepEqual(parseAgyTranscript("", {}), []);
  assert.deepEqual(parseAgyTranscript("garbage\n[]\n", {}), []);
  const one = parseAgyTranscript(
    agyLine({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-18T10:00:00Z", tool_calls: [{ name: "run_command", args: { CommandLine: "pwd" } }] }) + "\n" +
    agyLine({ step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-18T10:00:00Z", content: "Created At: 2026-12-18T10:00:00Z\nCompleted At: 2026-12-18T10:00:00Z\nCommand exited with code 0.\n\nCommand output:\n/repo\n" }),
    { now: Date.parse("2026-12-18T10:00:05Z") }
  );
  assert.equal(one.length, 1);
  assert.equal(one[0].id, "antigravity:agy:1:0");
  assert.equal(one[0].title, null);
  assert.equal(one[0].dir, null);
  assert.equal(one[0].durationMs, 0);
  assert.equal(one[0].output, "/repo");
});

test("fileUriToPath decodes file URIs and ignores other strings", () => {
  assert.equal(fileUriToPath("file:///Users/smjeong/jesomi"), "/Users/smjeong/jesomi");
  assert.equal(fileUriToPath("file:///Users/me/My%20Repo"), "/Users/me/My Repo");
  assert.equal(fileUriToPath("https://example.com/x"), null);
  assert.equal(fileUriToPath(null), null);
  assert.equal(fileUriToPath(""), null);
});

// ------------------------------------------------------- merge / filter / stats

const sampleItems = [
  { id: "a", ts: 100, source: "opencode", command: "git status", dir: "/Users/me/jesomi", title: "Fix login", desc: null, status: "ok", sid: "ses_1" },
  { id: "b", ts: 300, source: "hermes", command: "python train.py --epochs 3", dir: "/Users/me/ml", title: "Training", desc: null, status: "error", sid: "local-1" },
  { id: "c", ts: 200, source: "claude", command: "npm test", dir: "/Users/me/web", title: null, desc: "Run tests", status: "running", sid: "sess-uuid" },
];

test("ageOutRunning flips stale lifetime-less running calls to unknown", () => {
  const now = 10_000_000;
  const items = [
    { id: "fresh", status: "running", exit: null, ts: now - 60_000 },
    { id: "stale", status: "running", exit: null, ts: now - 20 * 60_000 },
    { id: "done", status: "ok", exit: 0, ts: now - 60 * 60_000 },
    { id: "noresult", status: "unknown", exit: null, ts: now - 60 * 60_000 },
    null,
  ];
  const aged = ageOutRunning(items, now);
  assert.equal(aged[0].status, "running");
  assert.equal(aged[1].status, "unknown");
  assert.equal(aged[2].status, "ok");
  assert.equal(aged[3].status, "unknown");
  assert.equal(aged[4], null);
  // original list is not mutated
  assert.equal(items[1].status, "running");
  assert.deepEqual(ageOutRunning(null, now), []);
});

test("mergeCommands dedupes by id, sorts newest first and applies limit", () => {
  const merged = mergeCommands([[sampleItems[0], sampleItems[2]], [sampleItems[2], sampleItems[1]]]);
  assert.deepEqual(merged.map((i) => i.id), ["b", "c", "a"]);
  assert.deepEqual(mergeCommands([sampleItems], 2).map((i) => i.id), ["b", "c"]);
  assert.deepEqual(mergeCommands([null, "x", [null, { noId: true }]]), []);
});

test("filterCommands matches tokens across command, path, title, description and source", () => {
  assert.deepEqual(filterCommands(sampleItems, {}).map((i) => i.id), ["a", "b", "c"]);
  assert.deepEqual(filterCommands(sampleItems, { source: "hermes" }).map((i) => i.id), ["b"]);
  assert.deepEqual(filterCommands(sampleItems, { query: "git jesomi" }).map((i) => i.id), ["a"]);
  assert.deepEqual(filterCommands(sampleItems, { query: "run tests" }).map((i) => i.id), ["c"]);
  assert.deepEqual(filterCommands(sampleItems, { query: "claude code" }).map((i) => i.id), ["c"]);
  assert.deepEqual(filterCommands(sampleItems, { query: "nope" }), []);
});

test("summarize counts running, failed and ok", () => {
  assert.deepEqual(summarize(sampleItems), { total: 3, running: 1, failed: 1, ok: 1 });
  assert.deepEqual(summarize(null), { total: 0, running: 0, failed: 0, ok: 0 });
});

// ----------------------------------------------------------- terminal matching

const termList = [
  {
    address: "t51", state: "live", cwd: "/Users/me/jesomi",
    report: { app: "opencode", state: "working", title: "Fix login" },
    records: { "ses_1": { app: "opencode", state: "working", title: "Fix login" } },
  },
  {
    address: "t52", state: "live", cwd: "/Users/me/ml",
    report: { app: "opencode", state: "idle", title: "Training" },
    records: {},
  },
  {
    address: "t5m", state: "live", cwd: "/Users/me/hermes-cwd",
    report: { app: "hermes", state: "idle" },
    records: {},
  },
  { address: "t9", state: "live", cwd: "/Users/me/jesomi", report: { app: "zsh", state: "idle" } },
  { address: "t0", state: "finished", cwd: "/Users/me/jesomi", report: { app: "opencode", title: "Fix login" }, records: { "ses_1": {} } },
];

test("matchTerminalForItem prefers live records, falls back to OpenCode title+cwd", () => {
  assert.equal(matchTerminalForItem(sampleItems[0], termList), "t51");
  assert.equal(matchTerminalForItem({ ...sampleItems[0], sid: "ses_unknown", title: "Training", dir: "/Users/me/ml" }, termList), "t52");
  // same title but different folder does not match
  assert.equal(matchTerminalForItem({ ...sampleItems[0], sid: "ses_x", title: "Training", dir: "/elsewhere" }, termList), null);
  // finished terminal is not offered as "show terminal"
  assert.equal(matchTerminalForItem({ ...sampleItems[0], sid: "ses_1" }, [{ address: "t0", state: "finished", records: { ses_1: {} } }]), null);
});

test("matchTerminalForItem falls back to folder for Hermes, Antigravity and Claude terminals", () => {
  const list = [
    { address: "t5k", state: "live", cwd: "/Users/me/app", report: { app: "hermes", state: "idle" }, records: {} },
    { address: "t5p", state: "live", cwd: "/Users/me/app", report: { app: "antigravity", state: "done" }, records: {} },
    { address: "t5c", state: "live", cwd: "/Users/me/app", report: { app: "claude-code", state: "idle" }, records: {} },
    { address: "t9", state: "live", cwd: "/Users/me/app", report: { app: "zsh", state: "idle" } },
  ];
  assert.equal(matchTerminalForItem({ source: "hermes", sid: "s1", dir: "/Users/me/app" }, list), "t5k");
  assert.equal(matchTerminalForItem({ source: "antigravity", sid: "u1", dir: "/Users/me/app" }, list), "t5p");
  assert.equal(matchTerminalForItem({ source: "claude", sid: "u2", dir: "/Users/me/app" }, list), "t5c");
  // folder mismatch or missing folder -> no button
  assert.equal(matchTerminalForItem({ source: "hermes", sid: "s1", dir: "/Users/me/other" }, list), null);
  assert.equal(matchTerminalForItem({ source: "antigravity", sid: "u1", dir: null }, list), null);
  // two Hermes terminals in the same folder is ambiguous -> no button
  const dup = [...list, { address: "t5m", state: "live", cwd: "/Users/me/app", report: { app: "hermes", state: "idle" }, records: {} }];
  assert.equal(matchTerminalForItem({ source: "hermes", sid: "s1", dir: "/Users/me/app" }, dup), null);
  // OpenCode still never falls back to folder alone (an old session in the same folder must not jump to the live one)
  assert.equal(matchTerminalForItem(
    { source: "opencode", sid: "ses_old", title: "Old task", dir: "/Users/me/app" },
    [{ address: "t50", state: "live", cwd: "/Users/me/app", report: { app: "opencode", title: "New task" }, records: {} }]
  ), null);
  // app aliases
  assert.equal(appMatchesSource("claude-code", "claude"), true);
  assert.equal(appMatchesSource("agy", "antigravity"), true);
  assert.equal(appMatchesSource("antigravity-cli", "antigravity"), true);
  assert.equal(appMatchesSource("zsh", "hermes"), false);
  assert.equal(appMatchesSource(null, "hermes"), false);
});

test("terminalMatcher + matchesTerminal match Antigravity and Claude terminals by folder", () => {
  const list = [
    { address: "t5p", state: "live", cwd: "/Users/me/app", report: { app: "antigravity", state: "done" }, records: {} },
    { address: "t5c", state: "live", cwd: "/Users/me/repo", report: { app: "claude-code", state: "idle" }, records: {} },
  ];
  const ma = terminalMatcher("t5p", list);
  assert.equal(ma.app, "antigravity");
  assert.equal(matchesTerminal({ source: "antigravity", sid: "u1", dir: "/Users/me/app" }, ma), true);
  assert.equal(matchesTerminal({ source: "antigravity", sid: "u1", dir: "/Users/me/other" }, ma), false);
  assert.equal(matchesTerminal({ source: "hermes", sid: "s1", dir: "/Users/me/app" }, ma), false);
  const mc = terminalMatcher("t5c", list);
  assert.equal(mc.app, "claude-code");
  assert.equal(matchesTerminal({ source: "claude", sid: "u2", dir: "/Users/me/repo" }, mc), true);
  assert.equal(matchesTerminal({ source: "claude", sid: "u2", dir: "/Users/me/app" }, mc), false);
});

test("terminalMatcher + matchesTerminal implement 'This terminal' filtering", () => {
  const m51 = terminalMatcher("t51", termList);
  assert.equal(m51.address, "t51");
  assert.equal(m51.app, "opencode");
  assert.deepEqual(m51.sids, ["ses_1"]);
  assert.equal(matchesTerminal(sampleItems[0], m51), true);
  assert.equal(matchesTerminal({ ...sampleItems[0], sid: "ses_2", title: "Other" }, m51), false);

  // t52 has no records but reports the session title OpenCode set
  const m52 = terminalMatcher("t52", termList);
  assert.deepEqual(m52.sids, []);
  assert.equal(matchesTerminal({ ...sampleItems[0], sid: "ses_9", title: "Training", dir: "/Users/me/ml" }, m52), true);

  // Hermes falls back to cwd
  const mh = terminalMatcher("t5m", termList);
  assert.equal(matchesTerminal({ ...sampleItems[1], dir: "/Users/me/hermes-cwd" }, mh), true);
  assert.equal(matchesTerminal(sampleItems[0], mh), false);

  // plain shell / unknown terminal has no matcher
  assert.equal(terminalMatcher("t9", termList), null);
  assert.equal(terminalMatcher("nope", termList), null);
  assert.equal(matchesTerminal(sampleItems[0], null), false);
});

test("OpenCode terminals with no OSC records still match via their terminal title", () => {
  // OpenCode sometimes reports no session records at all; the session title then
  // only lives in the terminal's own title ("OC | <session title>").
  const list = [
    { address: "t52", state: "live", cwd: "/Users/me/ml", records: {}, report: { app: "opencode", state: "idle" }, title: "OC | Training" },
    { address: "t51", state: "live", cwd: "/Users/me/jesomi", report: { app: "opencode", state: "working", title: "Fix login" }, records: { "ses_1": {} } },
  ];
  assert.equal(matchTerminalForItem({ source: "opencode", sid: "ses_x", title: "Training", dir: "/Users/me/ml" }, list), "t52");
  // same session title in a different folder must not jump
  assert.equal(matchTerminalForItem({ source: "opencode", sid: "ses_x", title: "Training", dir: "/elsewhere" }, list), null);
  // a different title in the same folder must not jump either
  assert.equal(matchTerminalForItem({ source: "opencode", sid: "ses_x", title: "Other", dir: "/Users/me/ml" }, list), null);
  // finished terminals are ignored even when the title matches
  assert.equal(matchTerminalForItem(
    { source: "opencode", sid: "ses_x", title: "Training", dir: "/Users/me/ml" },
    [{ address: "t0", state: "finished", cwd: "/Users/me/ml", report: { app: "opencode" }, title: "OC | Training", records: {} }]
  ), null);
  const m52 = terminalMatcher("t52", list);
  assert.deepEqual(m52.titles, ["OC | Training", "Training"]);
  assert.equal(matchesTerminal({ source: "opencode", sid: "ses_x", title: "Training", dir: "/Users/me/ml" }, m52), true);
  assert.equal(matchesTerminal({ source: "opencode", sid: "ses_x", title: "Other", dir: "/Users/me/ml" }, m52), false);
});

// ---------------------------------------------------------------- formatting

test("formatAgo buckets seconds, minutes, hours and days", () => {
  const now = 1_000_000_000;
  assert.equal(formatAgo(now - 1000, now), "now");
  assert.equal(formatAgo(now - 34_000, now), "34s");
  assert.equal(formatAgo(now - 5 * 60_000, now), "5m");
  assert.equal(formatAgo(now - 3 * 3600_000, now), "3h");
  assert.equal(formatAgo(now - 2 * 86400_000, now), "2d");
  assert.equal(formatAgo(0, now), "");
});

test("formatDateTime and formatWhen render local wall-clock time", () => {
  const ts = new Date(2026, 11, 18, 20, 50, 7).getTime(); // local 2026-12-18 20:50:07
  assert.equal(formatDateTime(ts), "2026-12-18 20:50:07");
  assert.equal(formatDateTime(0), "");
  assert.equal(formatDateTime(null), "");
  assert.equal(formatDateTime("bad"), "");
  const today = new Date(2026, 11, 18, 23, 59, 0).getTime();
  assert.equal(formatWhen(ts, today), "20:50:07");
  const nextDay = new Date(2026, 11, 19, 0, 5, 0).getTime();
  assert.equal(formatWhen(ts, nextDay), "12-18 20:50");
  const nextYear = new Date(2027, 0, 2, 9, 0, 0).getTime();
  assert.equal(formatWhen(ts, nextYear), "2026-12-18 20:50");
  assert.equal(formatWhen(0, today), "");
  assert.equal(formatWhen(null, today), "");
});

test("clipDetail keeps the last lines and characters of output", () => {
  assert.equal(clipDetail("a\nb\nc"), "a\nb\nc");
  assert.equal(clipDetail("1\n2\n3\n4", 2), "… 3\n4");
  assert.equal(clipDetail("abcdefghij", 5, 4), "… ghij");
  assert.equal(clipDetail("a".repeat(30), 5, 10), "… " + "a".repeat(10));
  assert.equal(clipDetail(""), "");
  assert.equal(clipDetail(null), "");
});

test("formatDuration renders ms, seconds, minutes and hours", () => {
  assert.equal(formatDuration(420), "420ms");
  assert.equal(formatDuration(1500), "1.5s");
  assert.equal(formatDuration(12_300), "12s");
  assert.equal(formatDuration(65_000), "1m 05s");
  assert.equal(formatDuration(3_600_000 + 120_000), "1h 02m");
  assert.equal(formatDuration(null), "");
  assert.equal(formatDuration(-1), "");
});

test("oneLine flattens multiline commands and truncates", () => {
  assert.equal(oneLine("echo a\necho b\n\necho c"), "echo a ⏎ echo b ⏎ echo c");
  assert.equal(oneLine("  ls   -la\t."), "ls -la .");
  assert.equal(oneLine("x".repeat(20), 10), "xxxxxxxxx…");
  assert.equal(oneLine(null), "");
});

test("baseName returns the last path segment", () => {
  assert.equal(baseName("/Users/me/jesomi/herdr-agent-cmdlog"), "herdr-agent-cmdlog");
  assert.equal(baseName("C:\\Users\\me\\repo\\"), "repo");
  assert.equal(baseName("/"), "");
  assert.equal(baseName(""), "");
});

test("parseStatOut reads the one-line stat output and rejects anything else", () => {
  // GNU `stat -c '%Y %s'` and BSD `stat -f '%m %z'` both print "<epoch> <size>";
  // the callers try GNU first so a mis-probed dialect can still leak its
  // filesystem-block output, which must parse as null rather than NaN numbers.
  assert.deepEqual(parseStatOut("1766054342 20480\n"), { mtime: 1766054342, size: 20480 });
  assert.deepEqual(parseStatOut("  1766054342   20480  "), { mtime: 1766054342, size: 20480 });
  assert.equal(parseStatOut(""), null);
  assert.equal(parseStatOut(null), null);
  assert.equal(parseStatOut("File: \"/etc/hosts\"\n  ID: 8fc3862c4d3e73e4\n"), null);
  assert.equal(parseStatOut("1766054342"), null);
  assert.equal(parseStatOut("abc def"), null);
});

// ------------------------------------------------------------------ layout visibility

const panelLayout = (active, extra = {}) => ({
  type: "row",
  children: [
    {
      id: "panel", type: "column", ...extra,
      children: [
        {
          id: "panel-body", type: "stack", active,
          children: [
            { id: "files", type: "block", content: { mod: "files-editor" } },
            { id: "commands", type: "block", content: { mod: "agent-cmdlog", props: { panel: true } } },
          ],
        },
      ],
    },
  ],
});

test("isModVisibleInLayout: stack active match is visible, mismatch is not", () => {
  assert.equal(isModVisibleInLayout(panelLayout("commands"), "agent-cmdlog"), true);
  assert.equal(isModVisibleInLayout(panelLayout("files"), "agent-cmdlog"), false);
});

test("isModVisibleInLayout: hidden ancestor or hidden block is not visible", () => {
  assert.equal(isModVisibleInLayout(panelLayout("commands", { hidden: true }), "agent-cmdlog"), false);
  const hiddenBlock = panelLayout("commands");
  hiddenBlock.children[0].children[0].children[1].hidden = true;
  assert.equal(isModVisibleInLayout(hiddenBlock, "agent-cmdlog"), false);
});

test("isModVisibleInLayout: plain block, missing mod and missing active fail open", () => {
  assert.equal(isModVisibleInLayout(
    { type: "column", children: [{ id: "x", type: "block", content: { mod: "agent-cmdlog" } }] },
    "agent-cmdlog"), true);
  assert.equal(isModVisibleInLayout(
    { type: "column", children: [{ id: "x", type: "block", content: { mod: "agent-cmdlog" }, hidden: true }] },
    "agent-cmdlog"), false);
  assert.equal(isModVisibleInLayout(panelLayout("commands"), "other-mod"), true);
  const noActive = panelLayout("commands");
  delete noActive.children[0].children[0].active;
  assert.equal(isModVisibleInLayout(noActive, "agent-cmdlog"), true);
});

test("findModBlockPath returns root-to-block path, null when absent", () => {
  const path = findModBlockPath(panelLayout("commands"), "agent-cmdlog");
  assert.deepEqual(path.map((n) => n.id), [undefined, "panel", "panel-body", "commands"]);
  assert.equal(findModBlockPath(panelLayout("commands"), "nope"), null);
  assert.equal(findModBlockPath(null, "agent-cmdlog"), null);
});

test("planPanelToggle: shown stack child hides its container", () => {
  assert.deepEqual(planPanelToggle(findModBlockPath(panelLayout("commands"), "agent-cmdlog")), [
    { command: "layout.hide", args: { id: "panel" } },
  ]);
});

test("planPanelToggle: unselected or hidden stack child selects and shows", () => {
  assert.deepEqual(planPanelToggle(findModBlockPath(panelLayout("files"), "agent-cmdlog")), [
    { command: "layout.select", args: { stack: "panel-body", child: "commands" } },
    { command: "layout.show", args: { id: "panel" } },
  ]);
  const hidden = panelLayout("commands", { hidden: true });
  assert.deepEqual(planPanelToggle(findModBlockPath(hidden, "agent-cmdlog")), [
    { command: "layout.select", args: { stack: "panel-body", child: "commands" } },
    { command: "layout.show", args: { id: "panel" } },
  ]);
});

test("planPanelToggle: plain block hides/shows directly; missing or id-less is null", () => {
  const shown = { type: "column", children: [{ id: "x", type: "block", content: { mod: "agent-cmdlog" } }] };
  assert.deepEqual(planPanelToggle(findModBlockPath(shown, "agent-cmdlog")), [
    { command: "layout.hide", args: { id: "x" } },
  ]);
  const hidden = { type: "column", children: [{ id: "x", type: "block", content: { mod: "agent-cmdlog" }, hidden: true }] };
  assert.deepEqual(planPanelToggle(findModBlockPath(hidden, "agent-cmdlog")), [
    { command: "layout.show", args: { id: "x" } },
  ]);
  assert.equal(planPanelToggle(null), null);
  assert.equal(planPanelToggle([]), null);
  const noId = { type: "column", children: [{ type: "block", content: { mod: "agent-cmdlog" } }] };
  assert.equal(planPanelToggle(findModBlockPath(noId, "agent-cmdlog")), null);
});
