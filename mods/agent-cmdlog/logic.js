// Pure logic for the agent-cmdlog mod: parsing agent shell-tool records from local
// transcripts/SQLite rows, filtering, terminal matching and display formatting.
// No herdr/fs imports here, so everything is unit-testable under plain Node.

export const SOURCE_LABELS = { opencode: "OpenCode", claude: "Claude Code", codex: "Codex", hermes: "Hermes", antigravity: "Antigravity" };
export const SOURCE_ORDER = ["opencode", "claude", "codex", "hermes", "antigravity"];

// ------------------------------------------------------------------ text utils

const OSC_RE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const CSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const ESC_RE = /\u001b[@-Z\\-_]/g;

export function stripAnsi(text) {
  return String(text ?? "").replace(OSC_RE, "").replace(CSI_RE, "").replace(ESC_RE, "");
}

export function normalizeTs(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return 0;
    return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  }
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (!trimmed) return 0;
    const n = Number(trimmed);
    if (Number.isFinite(n)) return normalizeTs(n);
    const p = Date.parse(trimmed);
    return Number.isFinite(p) ? p : 0;
  }
  return 0;
}

export function cleanOutput(raw, max = 1600) {
  if (raw == null) return null;
  const s = stripAnsi(String(raw)).replace(/\r\n/g, "\n").replace(/\s+$/, "");
  if (!s) return null;
  return s.length > max ? "…" + s.slice(s.length - (max - 1)) : s;
}

export function clipTail(text, max = 1600) {
  const s = String(text ?? "");
  if (s.length <= max) return s;
  return "…" + s.slice(s.length - (max - 1));
}

export function shortHash(str) {
  let h = 5381;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// ------------------------------------------------------------- source parsers

function exitNumber(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

function sourceLabel(source) {
  return SOURCE_LABELS[source] ?? source;
}

function openCodeStatus(statusRaw, metaRaw, exit) {
  const st = String(statusRaw ?? "").toLowerCase();
  const meta = String(metaRaw ?? "").toLowerCase();
  if (st === "running" || st === "pending" || st === "starting") return "running";
  if (meta === "error" || meta === "failed" || meta === "timeout" || st === "error" || st === "failed") return "error";
  if (exit != null) return exit === 0 ? "ok" : "error";
  if (st === "completed") return "ok";
  return "unknown";
}

/** Rows from the OpenCode `session_part` query (see main.js openCodeSql). */
export function parseOpenCodeRows(rows) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== "object") continue;
    const command = typeof r.cmd === "string" ? r.cmd.replace(/\s+$/, "") : "";
    if (!command.trim()) continue;
    const ran = normalizeTs(r.ran);
    const done = normalizeTs(r.done);
    const ts = normalizeTs(r.ts) || ran || done;
    if (!ts) continue;
    const exit = exitNumber(r.exit);
    const sid = r.sid == null ? null : String(r.sid);
    const uid = r.pid != null ? String(r.pid) : `${sid ?? "s"}:${ts}`;
    out.push({
      id: `opencode:${uid}`,
      uid,
      source: "opencode",
      sid,
      ts,
      command,
      title: typeof r.title === "string" && r.title ? r.title : null,
      desc: null,
      dir: typeof r.dir === "string" && r.dir ? r.dir : null,
      status: openCodeStatus(r.status, r.meta, exit),
      exit,
      durationMs: ran && done && done >= ran ? done - ran : null,
      output: cleanOutput(r.out),
    });
  }
  return out;
}

/** Hermes `messages` rows: `calls` rows (assistant tool_calls) + `results` rows (tool results). */
export function parseHermesRows(callRows, resultRows, now = Date.now()) {
  const results = new Map();
  for (const r of Array.isArray(resultRows) ? resultRows : []) {
    if (!r || !r.cid) continue;
    results.set(String(r.cid), r);
  }
  const out = [];
  for (const row of Array.isArray(callRows) ? callRows : []) {
    if (!row || typeof row !== "object") continue;
    let calls;
    try { calls = JSON.parse(typeof row.calls === "string" ? row.calls : "[]"); } catch { continue; }
    if (!Array.isArray(calls)) continue;
    const ts = normalizeTs(row.ts);
    for (const c of calls) {
      if (!c || typeof c !== "object") continue;
      const fn = c.function && typeof c.function === "object" ? c.function : c;
      if (fn.name !== "terminal") continue;
      let args = fn.arguments ?? fn.input ?? {};
      if (typeof args === "string") {
        try { args = JSON.parse(args); } catch { continue; }
      }
      const command = args && typeof args.command === "string" ? args.command.replace(/\s+$/, "") : "";
      if (!command.trim()) continue;
      const callId = c.call_id != null ? String(c.call_id) : c.id != null ? String(c.id) : null;
      if (!callId) continue;
      const res = results.get(callId) ?? (c.id != null ? results.get(String(c.id)) : null);
      const exit = res ? exitNumber(res.exit) : null;
      let status;
      if (res) status = exit != null ? (exit === 0 ? "ok" : "error") : "ok";
      else status = ts && now - ts < 15 * 60 * 1000 && now - ts >= -60 * 1000 ? "running" : "unknown";
      const doneTs = res ? normalizeTs(res.ts) : 0;
      const sid = row.sid == null ? null : String(row.sid);
      out.push({
        id: `hermes:${callId}`,
        uid: callId,
        source: "hermes",
        sid,
        ts: ts || doneTs,
        command,
        title: typeof row.name === "string" && row.name ? row.name : null,
        desc: null,
        dir: typeof row.dir === "string" && row.dir ? row.dir : null,
        status,
        exit,
        durationMs: doneTs && ts && doneTs >= ts ? doneTs - ts : null,
        output: res ? cleanOutput(res.out) : null,
      });
    }
  }
  return out;
}

/** Claude Code transcript JSONL text (one session file) -> commands. */
export function parseClaudeTranscript(text, meta = {}) {
  const now = meta.now ?? Date.now();
  const calls = [];
  const results = new Map();
  let sid = meta.sid || null;
  let dir = meta.dir || null;
  let title = meta.title || null;
  let lastTs = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== "object") continue;
    if (o.sessionId && !sid) sid = String(o.sessionId);
    if (typeof o.cwd === "string" && o.cwd) dir = o.cwd;
    if (o.type === "custom-title" && typeof o.customTitle === "string" && o.customTitle) title = o.customTitle;
    else if (o.type === "agent-name" && typeof o.agentName === "string" && o.agentName && !title) title = o.agentName;
    const msg = o.message;
    const content = Array.isArray(msg?.content) ? msg.content : Array.isArray(o.content) ? o.content : null;
    if (!content) continue;
    const ts = normalizeTs(o.timestamp);
    if (ts > lastTs) lastTs = ts;
    for (const b of content) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "tool_use") {
        const name = String(b.name ?? "");
        if (name !== "Bash" && name !== "bash") continue;
        const command = typeof b.input?.command === "string" ? b.input.command.replace(/\s+$/, "") : "";
        if (!command.trim()) continue;
        calls.push({
          toolId: b.id != null ? String(b.id) : null,
          command,
          ts,
          desc: typeof b.input?.description === "string" && b.input.description ? b.input.description : null,
        });
      } else if (b.type === "tool_result") {
        if (b.tool_use_id == null) continue;
        let out = b.content;
        if (Array.isArray(out)) {
          out = out.map((x) => (typeof x === "string" ? x : x && typeof x.text === "string" ? x.text : "")).filter(Boolean).join("\n");
        } else if (out == null) out = "";
        else if (typeof out !== "string") out = String(out);
        results.set(String(b.tool_use_id), { isError: Boolean(b.is_error), output: out, ts });
      }
    }
  }
  const out = [];
  calls.forEach((c, i) => {
    const res = c.toolId ? results.get(c.toolId) : null;
    let status;
    let exit = null;
    if (res) {
      status = res.isError ? "error" : "ok";
      const m = /(?:^|\n)Exit code:?\s*(\d+)/.exec(res.output);
      if (m) exit = Number(m[1]);
      else if (!res.isError) exit = 0;
    } else {
      status = c.ts && now - c.ts < 15 * 60 * 1000 && now - c.ts >= -60 * 1000 ? "running" : "unknown";
    }
    const uid = c.toolId || `${sid ?? "claude"}:${c.ts}:${i}`;
    out.push({
      id: `claude:${uid}`,
      uid,
      source: "claude",
      sid,
      ts: c.ts || lastTs || 0,
      command: c.command,
      title: title || null,
      desc: c.desc || null,
      dir: dir || null,
      status,
      exit,
      durationMs: res && res.ts && c.ts && res.ts >= c.ts ? res.ts - c.ts : null,
      output: res ? cleanOutput(res.output) : null,
    });
  });
  return out;
}

// --------------------------------------------------------------- Codex (codex)

function codexArgsText(name, args) {
  if (!args || typeof args !== "object") return "";
  if (name === "shell_command" || name === "exec_command") {
    const cmd = typeof args.command === "string" ? args.command
      : typeof args.cmd === "string" ? args.cmd
      : Array.isArray(args.command) ? args.command.filter((x) => typeof x === "string").join(" ")
      : "";
    return cmd.trim();
  }
  if (typeof args.input === "string") {
    const first = args.input.split("\n").find((l) => l.trim());
    return first ? oneLine(first.trim()) : "";
  }
  if (typeof args.path === "string") return args.path;
  if (typeof args.file_path === "string") return args.file_path;
  try { return oneLine(JSON.stringify(args), 120); } catch { return ""; }
}

/**
 * Codex rollout JSONL (`~/.codex/sessions/.../rollout-*.jsonl`) -> tool calls.
 * `response_item` function_call entries are paired with their
 * `function_call_output` by call_id. `shell_command`/`exec_command` become
 * commands verbatim; every other function call (apply_patch, view_image, …)
 * is shown as `name <summary>` so non-shell tools are visible too. Exit codes
 * come from the "Exit code: N" header of the output when present.
 */
export function parseCodexTranscript(text, meta = {}) {
  const now = meta.now ?? Date.now();
  const calls = [];
  const results = new Map();
  let sid = meta.sid || null;
  let dir = meta.dir || null;
  let lastTs = 0;
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== "object") continue;
    const ts = normalizeTs(o.timestamp);
    if (ts > lastTs) lastTs = ts;
    const payload = o.payload && typeof o.payload === "object" ? o.payload : null;
    if (o.type === "session_meta" && payload) {
      if (typeof payload.id === "string" && payload.id) sid = payload.id;
      if (typeof payload.cwd === "string" && payload.cwd) dir = payload.cwd;
      continue;
    }
    if (o.type !== "response_item" || !payload) continue;
    if (payload.type === "function_call") {
      const name = typeof payload.name === "string" ? payload.name : "";
      if (!name) continue;
      let args = null;
      if (typeof payload.arguments === "string") { try { args = JSON.parse(payload.arguments); } catch { args = null; } }
      else if (payload.arguments && typeof payload.arguments === "object") args = payload.arguments;
      const command = name === "shell_command" || name === "exec_command"
        ? codexArgsText(name, args)
        : `${name}${codexArgsText(name, args) ? ` ${codexArgsText(name, args)}` : ""}`;
      if (!command.trim()) continue;
      calls.push({ callId: payload.call_id ?? payload.id ?? null, name, command, ts });
    } else if (payload.type === "function_call_output") {
      const id = payload.call_id ?? payload.id ?? null;
      if (id == null) continue;
      const output = typeof payload.output === "string" ? payload.output : "";
      results.set(String(id), { output, ts });
    }
  }
  const out = [];
  calls.forEach((c, i) => {
    const res = c.callId ? results.get(String(c.callId)) : null;
    let status, exit = null;
    if (res) {
      const m = /^Exit code:\s*(-?\d+)/m.exec(res.output);
      if (m) exit = Number(m[1]);
      status = exit != null ? (exit === 0 ? "ok" : "error") : "ok";
    } else {
      status = pendingAgeStatus(c.ts, now);
    }
    const uid = c.callId || `${sid ?? "codex"}:${c.ts}:${i}`;
    out.push({
      id: `codex:${uid}`, uid, source: "codex", sid, ts: c.ts || lastTs || 0,
      command: c.command, title: null, desc: null, dir: dir || null,
      status, exit,
      durationMs: res && res.ts && c.ts && res.ts >= c.ts ? res.ts - c.ts : null,
      output: res ? cleanOutput(res.output) : null,
    });
  });
  return out;
}

// ------------------------------------------------------- Antigravity (agy)

function pendingAgeStatus(ts, now) {
  return ts && now - ts < 15 * 60 * 1000 && now - ts >= -60 * 1000 ? "running" : "unknown";
}

/** "file:///Users/me/My%20Repo" -> "/Users/me/My Repo"; anything else -> null. */
export function fileUriToPath(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
  let p = uri.slice("file://".length);
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  return p || null;
}

function agyOutput(content, background) {
  const marker = "Command output:\n";
  const i = content.indexOf(marker);
  if (i >= 0) return content.slice(i + marker.length);
  if (background) {
    const j = content.indexOf("Log output:\n");
    if (j >= 0) return content.slice(j + "Log output:\n".length);
  }
  return null;
}

/**
 * Antigravity CLI (agy) `transcript_full.jsonl` text -> commands.
 * A PLANNER_RESPONSE step carries `tool_calls`; the consecutive GENERIC steps
 * that follow are their results, one per call in the same order. Only
 * `run_command` calls count as commands, but every call consumes a result so
 * positions stay aligned. Exit codes come from `exit_code` or the
 * "Command exited with code N." line in the result text.
 */
export function parseAgyTranscript(text, meta = {}) {
  const now = meta.now ?? Date.now();
  const sid = meta.sid ?? null;
  const title = meta.title ?? null;
  const dir = meta.dir ?? null;
  const pending = [];
  const out = [];

  const makeItem = (e, res) => {
    let status;
    let exit = null;
    let durationMs = null;
    let output = null;
    if (res) {
      const content = typeof res.content === "string" ? res.content : "";
      const m = /Command exited with code\s+(-?\d+)/i.exec(content);
      if (res.exit_code != null && Number.isFinite(Number(res.exit_code))) exit = Math.trunc(Number(res.exit_code));
      else if (m) exit = Number(m[1]);
      const background = exit == null && /background task/i.test(content);
      const canceled = exit == null && /Step was canceled/i.test(content);
      if (exit != null) status = exit === 0 ? "ok" : "error";
      else if (canceled) status = "error";
      else status = pendingAgeStatus(e.ts, now); // still running or dangling
      if (exit != null || canceled) {
        const c = /Created At:\s*([^\n]+)/.exec(content);
        const d = /Completed At:\s*([^\n]+)/.exec(content);
        const cts = c ? normalizeTs(c[1].trim()) : 0;
        const dts = d ? normalizeTs(d[1].trim()) : 0;
        if (cts && dts && dts >= cts) durationMs = dts - cts;
        else {
          const rts = normalizeTs(res.created_at);
          if (rts && e.ts && rts >= e.ts) durationMs = rts - e.ts;
        }
      }
      output = cleanOutput(agyOutput(content, background));
    } else {
      status = pendingAgeStatus(e.ts, now);
    }
    const uid = `${sid ?? "agy"}:${e.step}:${e.idx}`;
    return {
      id: `antigravity:${uid}`, uid, source: "antigravity", sid, ts: e.ts,
      command: e.command, title, desc: e.desc, dir, status, exit, durationMs, output,
    };
  };

  const flushPending = () => {
    while (pending.length) {
      const e = pending.shift();
      if (e.isRun) out.push(makeItem(e, null));
    }
  };

  const lines = String(text ?? "").split("\n");
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== "object") continue;
    if (o.type === "PLANNER_RESPONSE" && Array.isArray(o.tool_calls) && o.tool_calls.length > 0) {
      flushPending();
      const ts = normalizeTs(o.created_at);
      const step = o.step_index != null ? o.step_index : li;
      o.tool_calls.forEach((tc, idx) => {
        const name = tc && typeof tc.name === "string" ? tc.name : "";
        const args = tc && tc.args && typeof tc.args === "object" ? tc.args : {};
        const rawCmd = args.CommandLine ?? args.command;
        const command = typeof rawCmd === "string" ? rawCmd.replace(/\s+$/, "") : "";
        if (name !== "run_command" || !command.trim() || !ts) { pending.push({ isRun: false }); return; }
        pending.push({
          isRun: true, command, ts, step, idx,
          desc: typeof args.toolSummary === "string" && args.toolSummary ? args.toolSummary : null,
        });
      });
      continue;
    }
    if (o.type === "GENERIC" && pending.length > 0) {
      const e = pending.shift();
      if (!e || !e.isRun) continue;
      // A non-result GENERIC step (no "Created At" header) leaves the call unresolved.
      out.push(makeItem(e, typeof o.content === "string" && o.content.includes("Created At:") ? o : null));
    }
  }
  flushPending();
  out.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  return out;
}

// -------------------------------------------------------------- list handling

/** A call that never got a result cannot stay "running" forever. Called for
 *  cached transcripts, whose parsed status was frozen at first read. */
export function ageOutRunning(items, now = Date.now(), maxAgeMs = 15 * 60 * 1000) {
  return (Array.isArray(items) ? items : []).map((it) => {
    if (!it || it.status !== "running" || it.exit != null) return it;
    if (it.ts && now - it.ts >= maxAgeMs) return { ...it, status: "unknown" };
    return it;
  });
}

export function mergeCommands(lists, limit = 300) {
  const seen = new Set();
  const all = [];
  for (const list of Array.isArray(lists) ? lists : []) {
    for (const it of Array.isArray(list) ? list : []) {
      if (!it || !it.id || seen.has(it.id)) continue;
      seen.add(it.id);
      all.push(it);
    }
  }
  all.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return typeof limit === "number" && limit >= 0 && all.length > limit ? all.slice(0, limit) : all;
}

export function filterCommands(items, { query = "", source = "all" } = {}) {
  const tokens = String(query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return (Array.isArray(items) ? items : []).filter((it) => {
    if (!it) return false;
    if (source && source !== "all" && it.source !== source) return false;
    if (!tokens.length) return true;
    const hay = [
      it.command ?? "",
      it.dir ?? "",
      it.title ?? "",
      it.desc ?? "",
      it.source ?? "",
      sourceLabel(it.source),
    ].join("\n").toLowerCase();
    return tokens.every((tok) => hay.includes(tok));
  });
}

export function summarize(items) {
  const out = { total: 0, running: 0, failed: 0, ok: 0 };
  for (const it of Array.isArray(items) ? items : []) {
    if (!it) continue;
    out.total++;
    if (it.status === "running") out.running++;
    else if (it.status === "error") out.failed++;
    else if (it.status === "ok") out.ok++;
  }
  return out;
}

// --------------------------------------------------------- terminal matching

function isLive(t) {
  return Boolean(t) && (t.state == null || t.state === "live");
}

function recordSid(key, rec) {
  const r = rec && typeof rec === "object" ? rec : {};
  const explicit = r.session ?? r.sessionId ?? r.session_id;
  if (typeof explicit === "string" && explicit) return explicit;
  if (/^ses_/.test(key) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i.test(key)) return key;
  return null;
}

function terminalSids(t) {
  const sids = [];
  const recs = t && t.records && typeof t.records === "object" ? t.records : {};
  for (const key of Object.keys(recs)) {
    const sid = recordSid(key, recs[key]);
    if (sid && !sids.includes(sid)) sids.push(sid);
  }
  return sids;
}

/** Session titles a terminal exposes: the agent report's title plus the terminal's
 *  own title (agents prefix it, e.g. OpenCode's "OC | <session title>"). OpenCode
 *  terminals that report no OSC records still carry their session in `title`. */
function reportedTitles(t) {
  const out = [];
  const rt = t && t.report && t.report.title;
  if (typeof rt === "string" && rt) out.push(rt);
  const tt = t && t.title;
  if (typeof tt === "string" && tt) {
    out.push(tt);
    const i = tt.lastIndexOf("| ");
    if (i >= 0) out.push(tt.slice(i + 2).trim());
  }
  return out;
}

function appOf(t) {
  if (!t) return null;
  if (t.program && (t.program.shell || t.program.agent === false)) return null;
  const app = (t.report && t.report.app) || (t.program && t.program.agent ? t.program.key : null);
  if (!app) return null;
  const low = String(app).toLowerCase();
  if (low === "zsh" || low === "bash" || low === "sh" || low === "fish") return null;
  return low;
}

/** Does a Herdr-reported agent app (OSC 7501, e.g. "claude-code", "antigravity", "agy")
 *  belong to a agent-cmdlog source key ("opencode" | "claude" | "hermes" | "antigravity")? */
export function appMatchesSource(app, source) {
  if (!app || !source) return false;
  const a = String(app).toLowerCase();
  if (source === "claude") return a === "claude" || a === "claude-code" || a === "claude code";
  if (source === "antigravity") return a === "antigravity" || a === "agy" || a === "antigravity-cli";
  return a === String(source).toLowerCase();
}

/** Addresses of live terminals running the item's agent in the item's folder. */
function sameFolderTerminals(item, list) {
  if (!item || !item.dir) return [];
  const out = [];
  for (const t of list) {
    if (!isLive(t)) continue;
    if (!appMatchesSource(appOf(t), item.source)) continue;
    if (t.cwd === item.dir) out.push(t.address);
  }
  return out;
}

/** Address of the live terminal running the agent session this command came from, or null.
 *  OpenCode records its session id (or at least its title + folder) in Herdr. Hermes,
 *  Antigravity and Claude Code terminals report neither, so they fall back to the agent's
 *  folder — only when exactly one live terminal of that agent works there. */
export function matchTerminalForItem(item, terminalsList) {
  if (!item) return null;
  const list = Array.isArray(terminalsList) ? terminalsList : [];
  for (const t of list) {
    if (!isLive(t)) continue;
    if (terminalSids(t).includes(item.sid)) return t.address;
  }
  if (item.source === "opencode" && item.title) {
    for (const t of list) {
      if (!isLive(t)) continue;
      if (appOf(t) !== "opencode") continue;
      if (!reportedTitles(t).includes(item.title)) continue;
      if (!t.cwd || !item.dir || t.cwd === item.dir) return t.address;
    }
  }
  if (item.source !== "opencode") {
    const same = sameFolderTerminals(item, list);
    if (same.length === 1) return same[0];
  }
  return null;
}

/** Matcher for "This terminal" filtering on the focused terminal, or null if it is not an agent. */
export function terminalMatcher(address, terminalsList) {
  if (!address) return null;
  const list = Array.isArray(terminalsList) ? terminalsList : [];
  const t = list.find((x) => x && x.address === address);
  if (!t || !isLive(t)) return null;
  const app = appOf(t);
  if (!app) return null;
  return {
    address: t.address,
    app,
    sids: terminalSids(t),
    titles: reportedTitles(t),
    cwd: typeof t.cwd === "string" ? t.cwd : null,
  };
}

export function matchesTerminal(item, matcher) {
  if (!item || !matcher) return false;
  if (Array.isArray(matcher.sids) && matcher.sids.includes(item.sid)) return true;
  if (item.source === "opencode" && matcher.app === "opencode") {
    const titles = Array.isArray(matcher.titles) ? matcher.titles : [];
    if (item.title && titles.includes(item.title)) {
      return !matcher.cwd || !item.dir || matcher.cwd === item.dir;
    }
  }
  if (item.source !== "opencode" && appMatchesSource(matcher.app, item.source)) {
    // Hermes, Antigravity and Claude Code don't report a transcript id to Herdr; fall back to the folder.
    if (matcher.cwd && item.dir && matcher.cwd === item.dir) return true;
  }
  return false;
}

// ---------------------------------------------------------------- formatting

export function formatAgo(ts, now = Date.now()) {
  if (!ts) return "";
  const d = Math.max(0, now - ts);
  if (d < 5000) return "now";
  if (d < 60000) return `${Math.floor(d / 1000)}s`;
  if (d < 3600000) return `${Math.floor(d / 60000)}m`;
  if (d < 86400000) return `${Math.floor(d / 3600000)}h`;
  return `${Math.floor(d / 86400000)}d`;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/** Full local execution time: "2026-12-18 20:50:12" ("" for a missing/invalid timestamp). */
export function formatDateTime(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** Compact local start time for row meta lines: "20:50:12" today, "12-16 23:28" this
 *  year, "2025-12-16 23:28" for older rows (seconds are dropped past today). */
export function formatWhen(ts, now = Date.now()) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return "";
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return "";
  const cur = new Date(now);
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  if (d.getFullYear() === cur.getFullYear() && d.getMonth() === cur.getMonth() && d.getDate() === cur.getDate()) return clock;
  const day = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.getFullYear() === cur.getFullYear()) return day;
  return `${d.getFullYear()}-${day}`;
}

/** Tail of captured output for the expanded detail box: keep the last `maxLines`
 *  lines and at most `maxChars` characters so the action buttons stay on screen.
 *  The full captured tail (up to 1,600 chars) is what "Copy output" copies. */
export function clipDetail(text, maxLines = 7, maxChars = 600) {
  const lines = String(text ?? "").split("\n");
  let cut = false;
  let kept = lines;
  if (lines.length > maxLines) {
    kept = lines.slice(-maxLines);
    cut = true;
  }
  let out = kept.join("\n");
  if (out.length > maxChars) {
    out = out.slice(-maxChars);
    cut = true;
  }
  return cut ? `… ${out}` : out;
}

export function formatDuration(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 10000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60000) return `${Math.round(ms / 1000)}s`;
  const m = Math.floor(ms / 60000);
  const s = Math.round((ms % 60000) / 1000);
  if (m < 60) return `${m}m ${String(s).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/** Single-line preview of a (possibly multi-line) command. */
export function oneLine(cmd, max = 140) {
  const lines = String(cmd ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\t/g, " ").replace(/ {2,}/g, " ").trim())
    .filter(Boolean);
  let flat = lines.join(" ⏎ ");
  if (flat.length > max) flat = flat.slice(0, Math.max(0, max - 1)) + "…";
  return flat;
}

export function baseName(path) {
  const parts = String(path ?? "").split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

/**
 * Parses `stat` output into {mtime, size}. The callers run
 * `stat -c "%Y %s" || stat -f "%m %z"` (GNU first, BSD fallback), so on both
 * dialects stdout is exactly "<epoch seconds> <size>" — but anything else
 * (stray filesystem-block lines from a mis-probed dialect, empty output)
 * yields null instead of NaN numbers.
 */
export function parseStatOut(stdout) {
  const p = String(stdout ?? "").trim().split(/\s+/);
  if (p.length < 2) return null;
  const mtime = Number(p[0]);
  const size = Number(p[1]);
  return Number.isFinite(mtime) && Number.isFinite(size) ? { mtime, size } : null;
}

/**
 * Is a layout block for `mod` currently shown? A block inside a `stack`
 * (e.g. the Files/Changes/Commands panel stack) is shown only when the stack's
 * `active` names it; a plain block is shown unless it or any ancestor is
 * `hidden`. Returns true when the mod is not found at all — overlay copies
 * and layout-less mounts must keep polling (fail open).
 */
export function isModVisibleInLayout(root, mod) {
  let found = null;
  const walk = (node, ancestorHidden) => {
    if (!node || typeof node !== "object" || found !== null) return;
    const hidden = Boolean(ancestorHidden || node.hidden);
    if (node.type === "stack" && Array.isArray(node.children)) {
      const child = node.children.find(
        (c) => c?.type === "block" && c.content?.mod === mod,
      );
      if (child) {
        found = !hidden && !child.hidden && (typeof node.active !== "string" || node.active === child.id);
        return;
      }
    }
    if (node.type === "block" && node.content?.mod === mod) {
      found = !hidden;
      return;
    }
    for (const child of node.children ?? []) walk(child, hidden);
  };
  walk(root, false);
  return found ?? true;
}

/**
 * Path of nodes from the layout root down to the first block for `mod`
 * (root … parent, block), or `null` when the mod is not mounted.
 */
export function findModBlockPath(root, mod) {
  let found = null;
  const walk = (node, path) => {
    if (!node || typeof node !== "object" || found) return;
    const here = [...path, node];
    if (node.type === "block" && node.content?.mod === mod) {
      found = here;
      return;
    }
    for (const child of node.children ?? []) walk(child, here);
  };
  walk(root, []);
  return found;
}

/**
 * Commands to toggle the `mod` block found at `path` (see
 * `findModBlockPath`), as `{command, args}` pairs to run in order, or `null`
 * when there is no path or the block has no id to address. A block inside a
 * `stack` toggles through its container (the stack's parent, e.g. the
 * `panel` column): hide it when shown, otherwise select the child and show
 * the container. A plain block is hidden/shown directly. Visibility uses the
 * same rule as `isModVisibleInLayout`.
 */
export function planPanelToggle(path) {
  if (!Array.isArray(path) || path.length === 0) return null;
  const block = path[path.length - 1];
  if (!block || typeof block.id !== "string" || !block.id) return null;
  const parent = path.length > 1 ? path[path.length - 2] : null;
  const hidden = path.some((n) => Boolean(n?.hidden));
  const inStack = parent?.type === "stack" && Array.isArray(parent.children);
  const visible = !hidden && (!inStack || typeof parent.active !== "string" || parent.active === block.id);
  if (inStack) {
    const containerId = path.length > 2 && typeof path[path.length - 3]?.id === "string" ? path[path.length - 3].id : parent.id;
    return visible
      ? [{ command: "layout.hide", args: { id: containerId } }]
      : [
          { command: "layout.select", args: { stack: parent.id, child: block.id } },
          { command: "layout.show", args: { id: containerId } },
        ];
  }
  return visible
    ? [{ command: "layout.hide", args: { id: block.id } }]
    : [{ command: "layout.show", args: { id: block.id } }];
}
