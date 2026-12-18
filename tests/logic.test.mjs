// Pure-logic tests for cmdlog parsing, filtering, terminal matching and formatting.
// Run: node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import {
  stripAnsi, normalizeTs, cleanOutput, clipTail, shortHash,
  parseOpenCodeRows, parseHermesRows, parseClaudeTranscript,
  ageOutRunning, mergeCommands, filterCommands, summarize,
  matchTerminalForItem, terminalMatcher, matchesTerminal,
  formatAgo, formatDuration, oneLine, baseName,
} from "../mods/cmdlog/logic.js";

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
  assert.equal(baseName("/Users/me/jesomi/herdr-cmdlog"), "herdr-cmdlog");
  assert.equal(baseName("C:\\Users\\me\\repo\\"), "repo");
  assert.equal(baseName("/"), "");
  assert.equal(baseName(""), "");
});
