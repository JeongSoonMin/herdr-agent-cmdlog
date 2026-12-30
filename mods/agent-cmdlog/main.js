// Agent Commands (agent-cmdlog): shell command history for coding agents.
// Mount it as a layout panel beside the panes (props.panel) or as the palette
// window overlay (props.overlay); the panel form drops the window chrome.
// A third form, props.button, renders only a "Commands" toggle pill — for
// layouts whose tab bar has no panel button of its own (see RECIPE.md).
// Sources: OpenCode (opencode.db), Claude Code (projects/*.jsonl), Codex
// (sessions/**/*.jsonl), Hermes (state.db) and Antigravity transcripts. Read-only: nothing is modified.
import * as fs from "fs/promises";
import { View, div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { agents, checking, closeOverlay, exec, focused, home, layout, props, run, settings, terminals, theme, window } from "herdr";
import * as L from "./logic.js";

const POLL_MS = 3000;
const MAX_OPENCODE = 150;
const MAX_HERMES = 80;
const TRANSCRIPT_FILES = 12;
const TRANSCRIPT_DAYS = 14;
const OUTPUT_CHARS = 1600;
const DISPLAY_LIMIT = 300;
// Transcript scans (a find/stat subprocess per source) and the SQLite reads
// (one `sqlite3` subprocess per database) run every 5th poll tick — 15 s —
// instead of every 3 s tick. New rows appear within one scan interval;
// per-file content caching still skips unchanged transcripts. The first
// refresh always scans. Polling also pauses while the panel is not the
// selected panel-stack child (see panelVisible).
const TRANSCRIPT_SCAN_EVERY = 5;
const SQLITE_SCAN_EVERY = 5;

// ------------------------------------------------------------------ loaders

function firstLine(s) {
  return String(s ?? "").trim().split("\n")[0];
}

function openCodeSql() {
  return `SELECT p.message_id || ':' || p.ordinal AS pid, p.session_id AS sid, p.time_created AS ts,
  json_extract(p.data,'$.state.status') AS status,
  json_extract(p.data,'$.state.metadata.status') AS meta,
  json_extract(p.data,'$.state.input.command') AS cmd,
  json_extract(p.data,'$.state.metadata.exit') AS exit,
  json_extract(p.data,'$.time.ran') AS ran,
  json_extract(p.data,'$.time.completed') AS done,
  substr(COALESCE(json_extract(p.data,'$.state.content[0].text'), json_extract(p.data,'$.state.output')), -${OUTPUT_CHARS}) AS out,
  s.title AS title, s.directory AS dir
FROM session_part p JOIN session_v2 s ON s.id = p.session_id
WHERE json_extract(p.data,'$.type') = 'tool'
  AND json_extract(p.data,'$.name') IN ('shell','bash')
ORDER BY p.time_created DESC LIMIT ${MAX_OPENCODE}`;
}

function hermesCallsSql() {
  return `SELECT m.session_id AS sid, m.timestamp AS ts, m.tool_calls AS calls, s.cwd AS dir, s.display_name AS name
FROM messages m LEFT JOIN sessions s ON s.id = m.session_id
WHERE m.role = 'assistant' AND m.tool_calls LIKE '%terminal%'
ORDER BY m.id DESC LIMIT ${MAX_HERMES}`;
}

function hermesResultsSql() {
  return `SELECT m.tool_call_id AS cid, m.timestamp AS ts,
  CASE WHEN json_valid(m.content) THEN json_extract(m.content, '$.exit_code') ELSE NULL END AS exit,
  CASE WHEN json_valid(m.content) THEN substr(json_extract(m.content, '$.output'), -${OUTPUT_CHARS}) ELSE substr(m.content, -${OUTPUT_CHARS}) END AS out
FROM messages m WHERE m.role = 'tool' AND m.tool_name = 'terminal'
ORDER BY m.id DESC LIMIT ${MAX_HERMES * 2}`;
}

// The runtime `fs` surface has no stat (and Dirent has no isFile), so recency and
// cache keys come from one subprocess per refresh: `sh` + find/stat where a POSIX
// shell exists, a single PowerShell Get-Item sweep on native Windows. Probed once.
// Git for Windows/MSYS2 puts `sh` on PATH but its POSIX tools cannot be trusted
// with Windows paths, so the app's platform decides first — the probe only
// separates real POSIX hosts from the rest.
let shAvailable = null;
async function posixSh() {
  if (window()?.platform === "windows") return false;
  if (shAvailable === null) {
    try {
      const r = await exec("sh", ["-c", "exit 0"], { timeout: 5000 });
      shAvailable = r.code === 0;
    } catch {
      shAvailable = false;
    }
  }
  return shAvailable;
}

/** "<epoch seconds> <size>\t<path>" lines for the newest `limit` files under `root`
 *  whose basename matches the shell glob `pattern`, modified within `days` days.
 *  Empty when the root is missing. Separators in paths are whatever the platform
 *  reports; callers split on /[\\/]/. */
async function scanTranscripts(root, pattern, days, limit) {
  let stdout = "";
  if (await posixSh()) {
    try {
      const r = await exec(
        "sh",
        ["-c", `d="$1"; [ -d "$d" ] || exit 0
find "$d" -type f -name "$2" -mtime -"$3" 2>/dev/null | while IFS= read -r f; do
  s=$(stat -c '%Y %s' "$f" 2>/dev/null || stat -f '%m %z' "$f" 2>/dev/null) || continue
  printf '%s\\t%s\\n' "$s" "$f"
done | sort -rn | head -"$4"`, "agent-cmdlog-scan", root, pattern, String(days), String(limit)],
        { timeout: 15000 }
      );
      if (r.code !== 0) return [];
      stdout = r.stdout ?? "";
    } catch {
      return [];
    }
  } else {
    try {
      const r = await exec(
        "powershell",
        ["-NoProfile", "-Command", `[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference='SilentlyContinue'
$cut=(Get-Date).AddDays(-${days})
Get-ChildItem -LiteralPath '${root.replace(/'/g, "''")}' -Recurse -Depth 4 -File |
  Where-Object { $_.Name -like '${pattern.replace(/'/g, "''")}' -and $_.LastWriteTime -ge $cut } |
  Sort-Object LastWriteTime -Descending | Select-Object -First ${limit} |
  ForEach-Object { '{0} {1}\t{2}' -f [Math]::Floor(($_.LastWriteTimeUtc - [datetime]'1970-01-01').TotalSeconds), $_.Length, $_.FullName }`],
        { timeout: 15000 }
      );
      if (!r || r.code !== 0) return [];
      stdout = r.stdout ?? "";
    } catch {
      return [];
    }
  }
  const found = [];
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const parts = line.slice(0, tab).trim().split(/\s+/);
    const path = line.slice(tab + 1);
    if (!path || parts.length < 2) continue;
    const epoch = Number(parts[0]);
    const size = Number(parts[1]);
    if (!Number.isFinite(epoch) || !Number.isFinite(size)) continue;
    found.push({ path, mtimeMs: epoch * 1000, key: `${epoch * 1000}:${size}` });
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found;
}

/** {mtime (seconds), size} for one path, or null. Same two-platform strategy. */
async function statInfo(path) {
  if (await posixSh()) {
    try {
      // GNU stat first: on BSD `-c` is an illegal option and the fallback runs,
      // and on GNU the BSD form would print a filesystem block before it. Only
      // one of the two ever succeeds, so stdout is exactly "<epoch> <size>".
      const r = await exec("sh", ["-c", 'stat -c "%Y %s" "$1" 2>/dev/null || stat -f "%m %z" "$1" 2>/dev/null', "agent-cmdlog-stat", path], { timeout: 5000 });
      if (r.code !== 0) return null;
      return L.parseStatOut(r.stdout);
    } catch {
      return null;
    }
  }
  try {
    const r = await exec(
      "powershell",
      ["-NoProfile", "-Command", `$ErrorActionPreference='Stop'; try { $i = Get-Item -LiteralPath '${path.replace(/'/g, "''")}' -Force; Write-Output ([Math]::Floor(($i.LastWriteTimeUtc - [datetime]'1970-01-01').TotalSeconds) + ' ' + $i.Length) } catch { exit 5 }`],
      { timeout: 10000 }
    );
    if (!r || r.code !== 0) return null;
    const p = (r.stdout ?? "").trim().split(/\s+/);
    return p.length >= 2 && Number.isFinite(Number(p[0])) ? { mtime: Number(p[0]), size: Number(p[1]) } : null;
  } catch {
    return null;
  }
}

// Python fallback for machines without the sqlite3 CLI (Windows ships none):
// the stdlib sqlite3 module reads the same databases read-only and prints the
// same JSON array shape. db/sql travel as argv, never through a shell, so
// Windows paths and $-heavy SQL need no quoting gymnastics.
const SQLITE_PYTHON_SCRIPT = `
import sqlite3, json, sys
db, sql = sys.argv[1], sys.argv[2]
c = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=1.5)
c.row_factory = sqlite3.Row
c.execute("PRAGMA busy_timeout=1500")
print(json.dumps([dict(r) for r in c.execute(sql)]))
`.trim();

async function sqliteJsonViaPython(db, sql) {
  let lastMissing = null;
  for (const [bin, prefix] of [["py", ["-c"]], ["python", ["-c"]], ["python3", ["-c"]]]) {
    let r;
    try {
      r = await exec(bin, [...prefix, SQLITE_PYTHON_SCRIPT, db, sql], { timeout: 15000 });
    } catch (e) {
      lastMissing = e;
      continue;
    }
    if (r.code !== 0) {
      const msg = firstLine(r.stderr) || firstLine(r.stdout) || `${bin} exited ${r.code}`;
      // Store stub / no interpreter: try the next candidate. Anything else is
      // a real query failure — surface it instead of masking it as "missing".
      if (/not found|was not found|is not recognized|not installed|ENOENT/i.test(msg)) { lastMissing = new Error(msg); continue; }
      throw new Error(msg);
    }
    const text = (r.stdout ?? "").trim();
    if (!text) return [];
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Python sqlite3 returned unreadable JSON");
    }
  }
  throw new Error("sqlite3 CLI is not available");
}

async function sqliteJson(db, sql) {
  let r;
  try {
    r = await exec("sqlite3", ["-readonly", "-json", "-cmd", ".timeout 1500", db, sql], { timeout: 15000 });
  } catch (e) {
    const msg = String(e?.message ?? e ?? "sqlite3 failed");
    if (/sqlite3|ENOENT|not found|no such file/i.test(msg)) return sqliteJsonViaPython(db, sql);
    throw new Error(firstLine(msg));
  }
  if (r.code !== 0) {
    const msg = firstLine(r.stderr) || firstLine(r.stdout) || `sqlite3 exited ${r.code}`;
    if (/unable to open database file/i.test(msg)) return null; // store absent on this machine
    if (/not recognized|not found|ENOENT|command not found/i.test(msg)) return sqliteJsonViaPython(db, sql);
    throw new Error(msg.replace(/^Error:\s*/i, ""));
  }
  const text = (r.stdout ?? "").trim();
  if (!text) return [];
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("sqlite3 returned unreadable JSON");
  }
}

async function loadOpenCode() {
  const db = `${home()}/.local/share/opencode/opencode.db`;
  const rows = await sqliteJson(db, openCodeSql());
  if (!rows) return { items: [], absent: true };
  return { items: L.parseOpenCodeRows(rows), absent: false };
}

async function loadHermes(now) {
  const db = `${home()}/.hermes/state.db`;
  const [calls, results] = await Promise.all([
    sqliteJson(db, hermesCallsSql()),
    sqliteJson(db, hermesResultsSql()),
  ]);
  if (!calls) return { items: [], absent: true };
  return { items: L.parseHermesRows(calls, results ?? [], now), absent: false };
}

async function loadClaude(cache, doScan = true) {
  const dir = `${home()}/.claude/projects`;
  // Skipped ticks reuse the previous scan's file list; per-file caching below
  // still avoids re-reading unchanged transcripts.
  const files = doScan || !cache.lastFiles
    ? await scanTranscripts(dir, "*.jsonl", TRANSCRIPT_DAYS, TRANSCRIPT_FILES)
    : cache.lastFiles;
  cache.lastFiles = files;
  const items = [];
  const seen = new Set();
  for (const { key, path } of files) {
    let entry = cache.get(path);
    if (!entry || entry.key !== key) {
      try {
        const text = await fs.readFile(path, "utf8");
        const seg = path.split(/[\\/]/);
        const base = (seg[seg.length - 1] || "").replace(/\.jsonl$/, "");
        entry = { key, items: L.parseClaudeTranscript(text, { sid: base }) };
      } catch {
        continue;
      }
      cache.set(path, entry);
    }
    seen.add(path);
    items.push(...L.ageOutRunning(entry.items));
  }
  for (const p of Array.from(cache.keys())) if (!seen.has(p)) cache.delete(p);
  return { items: L.mergeCommands([items], 200), absent: files.length === 0 };
}

async function loadCodex(cache, doScan = true) {
  const dir = `${home()}/.codex/sessions`;
  const files = doScan || !cache.lastFiles
    ? await scanTranscripts(dir, "*.jsonl", TRANSCRIPT_DAYS, TRANSCRIPT_FILES)
    : cache.lastFiles;
  cache.lastFiles = files;
  const items = [];
  const seen = new Set();
  for (const { key, path } of files) {
    let entry = cache.get(path);
    if (!entry || entry.key !== key) {
      try {
        const text = await fs.readFile(path, "utf8");
        entry = { key, items: L.parseCodexTranscript(text) };
      } catch {
        continue;
      }
      cache.set(path, entry);
    }
    seen.add(path);
    items.push(...L.ageOutRunning(entry.items));
  }
  for (const p of Array.from(cache.keys())) if (!seen.has(p)) cache.delete(p);
  return { items: L.mergeCommands([items], 200), absent: files.length === 0 };
}

/** Titles and workspace folders from agy's conversation_metadata.json, cached by file stat. */
async function agyMetadata(base, key, cache) {
  if (!key) return cache.meta ?? new Map();
  if (cache.metaKey === key && cache.meta) return cache.meta;
  try {
    const raw = await fs.readFile(`${base}/cache/conversation_metadata.json`, "utf8");
    const convs = JSON.parse(raw)?.conversations ?? {};
    const map = new Map();
    for (const [sid, v] of Object.entries(convs)) {
      const s = v && typeof v === "object" && v.summary && typeof v.summary === "object" ? v.summary : {};
      const title = (typeof s.Title === "string" && s.Title) || (typeof s.Preview === "string" && s.Preview) || null;
      const uri = Array.isArray(s.WorkspaceURIs) ? s.WorkspaceURIs[0] : null;
      map.set(sid, { title, dir: L.fileUriToPath(uri) });
    }
    cache.meta = map;
    cache.metaKey = key;
    return map;
  } catch {
    return cache.meta ?? new Map();
  }
}

async function loadAntigravity(cache, doScan = true) {
  const base = `${home()}/.gemini/antigravity-cli`;
  const root = `${base}/brain`;
  const files = doScan || !cache.lastFiles
    ? await scanTranscripts(root, "transcript_full.jsonl", TRANSCRIPT_DAYS, TRANSCRIPT_FILES)
    : cache.lastFiles;
  cache.lastFiles = files;
  if (files.length === 0) return { items: [], absent: true };
  const metaStat = await statInfo(`${base}/cache/conversation_metadata.json`);
  const meta = await agyMetadata(base, metaStat ? `${metaStat.mtime}:${metaStat.size}` : "", cache);
  const items = [];
  const seen = new Set();
  for (const { key, path } of files) {
    const seg = path.split(/[\\/]/);
    const sid = seg.length >= 4 ? seg[seg.length - 4] : null;
    if (!sid) continue;
    let entry = cache.files.get(path);
    if (!entry || entry.key !== key) {
      try {
        const text = await fs.readFile(path, "utf8");
        entry = { key, items: L.parseAgyTranscript(text, { sid }) };
      } catch {
        continue;
      }
      cache.files.set(path, entry);
    }
    seen.add(path);
    const m = meta.get(sid) ?? null;
    const title = m?.title ?? null;
    const dir = m?.dir ?? null;
    for (const it of L.ageOutRunning(entry.items)) {
      items.push(it.title === title && it.dir === dir ? it : { ...it, title, dir });
    }
  }
  for (const p of Array.from(cache.files.keys())) if (!seen.has(p)) cache.files.delete(p);
  return { items: L.mergeCommands([items], 250), absent: false };
}

async function loadAll(claudeCache, codexCache, agyCache, doScan = true, cachedSqlite = {}) {
  const now = Date.now();
  const keys = ["opencode", "hermes", "claude", "codex", "antigravity"];
  // Skipped ticks reuse the previous SQLite results (`cachedSqlite`, keyed by
  // source) instead of spawning `sqlite3` again; only a fresh scan tick runs
  // the loaders. A cached value is a previous `{ items, absent }` result.
  const results = await Promise.allSettled([
    cachedSqlite.opencode ? Promise.resolve(cachedSqlite.opencode) : loadOpenCode(),
    cachedSqlite.hermes ? Promise.resolve(cachedSqlite.hermes) : loadHermes(now),
    loadClaude(claudeCache, doScan),
    loadCodex(codexCache, doScan),
    loadAntigravity(agyCache, doScan),
  ]);
  const items = [];
  const stats = {};
  const errors = [];
  results.forEach((res, i) => {
    const key = keys[i];
    if (res.status === "fulfilled") {
      stats[key] = { count: res.value.items.length, absent: Boolean(res.value.absent) };
      items.push(...res.value.items);
    } else {
      stats[key] = { count: 0, absent: false };
      errors.push(`${L.SOURCE_LABELS[key]}: ${firstLine(res.reason?.message ?? res.reason)}`);
    }
  });
  // Fresh SQLite results, for the caller to cache when this was a scan tick;
  // null for a source that failed this tick (retry on the next scan tick).
  const sqliteResults = {
    opencode: results[0].status === "fulfilled" ? results[0].value : null,
    hermes: results[1].status === "fulfilled" ? results[1].value : null,
  };
  return { items: L.mergeCommands([items], DISPLAY_LIMIT), stats, errors, now, sqliteResults };
}

// ------------------------------------------------------------------ styling

function sourceColor(t, source) {
  if (source === "opencode") return t.ansi6 ?? t.accent ?? t.foreground;
  if (source === "claude") return t.ansi3 ?? t.accent ?? t.foreground;
  if (source === "codex") return t.ansi2 ?? t.accent ?? t.foreground;
  if (source === "hermes") return t.ansi5 ?? t.accent ?? t.foreground;
  if (source === "antigravity") return t.ansi4 ?? t.accent ?? t.foreground;
  return t.accent ?? t.foreground;
}

function statusColor(t, status) {
  if (status === "running") return t.working ?? t.ansi3 ?? t.accent;
  if (status === "ok") return t.done ?? t.ansi2 ?? t.accent;
  if (status === "error") return t.blocked ?? t.ansi1 ?? t.accent;
  return t.dim ?? t.muted;
}

function exitBadge(it) {
  if (it.status === "running") return "running";
  if (it.exit != null) return `exit ${it.exit}`;
  if (it.status === "error") return "error";
  if (it.status === "unknown") return "unknown";
  return "";
}

function projectName(dir) {
  if (!dir) return "";
  try {
    if (dir === home()) return "~";
  } catch { /* home unavailable */ }
  return L.baseName(dir);
}

function windowSummary(stats) {
  const bits = [`${stats.total} recent`];
  if (stats.running) bits.push(`${stats.running} running`);
  if (stats.failed) bits.push(`${stats.failed} failed`);
  return bits.join(" · ");
}

// ------------------------------------------------------------------ the mod

export default class CmdLog extends View {
  init(_props, cx) {
    this.p = props() ?? {};
    this.isWindow = Boolean(this.p.overlay);
    this.isButton = Boolean(this.p.button);
    this.items = [];
    this.stats = {};
    this.errors = [];
    this.loaded = false;
    this.loading = false;
    this.updatedAt = 0;
    this.query = "";
    this.source = "all";
    this.scope = "all";
    this.expandedId = typeof this.p.focus === "string" ? this.p.focus : null;
    this.copied = null;
    this.claudeCache = new Map();
    this.codexCache = new Map();
    this.agyCache = { files: new Map(), meta: null, metaKey: null };
    this.sqliteCache = { opencode: null, hermes: null };
    this.wasHidden = false;
    this.scroll = ScrollHandle.new();
    this.pendingFocusScroll = Boolean(this.expandedId);
    this.search = InputState.new({ placeholder: "Search commands, projects, sessions…" });
    this.search.on("change", (_e, cx) => {
      this.query = this.search.value();
      cx.notify();
    });
    this.handle = cx.focus_handle();
    if (checking()) return;
    // The button form is a single pill: no polling, no search state.
    if (this.isButton) return;
    if (this.isWindow) {
      cx.timer.after(120, () => {
        try { this.search?.focus(); } catch { /* window already closed */ }
      });
    }
    this.refresh(cx);
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      // A panel-stack child that is not selected is mounted but unseen: skip
      // the sqlite3/transcript work entirely until it is shown again.
      if (!this.isWindow && !this.panelVisible()) {
        this.wasHidden = true;
        return;
      }
      this.refresh(cx);
    });
  }

  /** Whether this mod's own layout block is currently shown (see
   *  `isModVisibleInLayout`): stack `active` match and no `hidden` ancestor.
   *  Fails open when the layout cannot be read. */
  panelVisible() {
    try {
      return L.isModVisibleInLayout(layout(), "agent-cmdlog");
    } catch {
      return true;
    }
  }

  async close() {
    try { this.search?.release(); } catch { /* already released */ }
    this.search = null;
    try { this.scroll?.release(); } catch { /* already released */ }
    this.scroll = null;
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    if (this.wasHidden) {
      // First poll after the panel came back: rescan everything immediately
      // instead of waiting out the remaining cadence.
      this.wasHidden = false;
      this.scanTick = 0;
      this.sqliteTick = 0;
    }
    // Transcript scans and SQLite reads run every TRANSCRIPT_SCAN_EVERY-th /
    // SQLITE_SCAN_EVERY-th tick (1 = first poll); skipped ticks reuse caches.
    this.scanTick = (this.scanTick ?? 0) + 1;
    this.sqliteTick = (this.sqliteTick ?? 0) + 1;
    const doScan = this.scanTick % TRANSCRIPT_SCAN_EVERY === 1;
    const doSqlite = this.sqliteTick % SQLITE_SCAN_EVERY === 1;
    cx.spawn(async (acx) => {
      let result;
      try {
        result = await loadAll(this.claudeCache, this.codexCache, this.agyCache, doScan, doSqlite ? {} : this.sqliteCache);
        if (doSqlite) {
          if (result.sqliteResults?.opencode) this.sqliteCache.opencode = result.sqliteResults.opencode;
          if (result.sqliteResults?.hermes) this.sqliteCache.hermes = result.sqliteResults.hermes;
        }
      } catch (e) {
        result = { items: this.items, stats: this.stats, errors: [`agent-cmdlog: ${firstLine(e?.message ?? e)}`], now: Date.now() };
      }
      this.loading = false;
      this.items = result.items;
      this.stats = result.stats;
      this.errors = result.errors;
      this.updatedAt = result.now;
      this.loaded = true;
      if (this.pendingFocusScroll) {
        this.pendingFocusScroll = false;
        const view = this.computeView();
        const idx = view.list.findIndex((it) => it.id === this.expandedId);
        if (idx >= 0) {
          try { this.scroll?.scroll_to_item(idx); } catch { /* no scroll handle */ }
        }
      }
      acx.notify();
    });
  }

  focusedTerminalAddress() {
    const f = focused();
    if (f?.terminal) return f.terminal;
    const fa = agents().find((a) => a.focused);
    return fa?.address ?? null;
  }

  computeView() {
    const ts = terminals();
    const matcher = L.terminalMatcher(this.focusedTerminalAddress(), ts);
    // Terminal scope first, then search, then source tab: the source tab counts
    // always describe exactly the set "All sources" would show right now.
    const activeScope = this.scope === "terminal" && matcher ? "terminal" : "all";
    if (this.scope !== activeScope) this.scope = activeScope;
    const termScope = activeScope === "terminal";
    let scoped = L.filterCommands(this.items, { query: this.query, source: "all" });
    if (termScope) scoped = scoped.filter((it) => L.matchesTerminal(it, matcher));
    const counts = {};
    for (const it of scoped) counts[it.source] = (counts[it.source] ?? 0) + 1;
    // A tab that has no rows under the current scope/search falls back to "All sources"
    // so a filter change can never leave an empty, unexplained list behind. Only do
    // this once data has loaded — during the very first refresh every count is 0 and
    // the user's (or a restore payload's) tab choice must survive until rows arrive.
    const haveData = this.loaded && this.items.length > 0;
    const source = this.source !== "all" && haveData && !(counts[this.source] > 0) ? "all" : this.source;
    if (this.source !== source) this.source = source;
    const list = source === "all" ? scoped : scoped.filter((it) => it.source === source);
    return { ts, matcher, termScope, scoped, counts, source, list };
  }

  copy(cx, item, field) {
    const text = field === "output" ? (item.output ?? "") : item.command;
    if (!text) return;
    try { cx.write_to_clipboard(text); } catch { /* clipboard unavailable */ }
    this.copied = { id: item.id, field };
    cx.notify();
    cx.timer.after(1500, (tcx) => {
      if (this.copied && this.copied.id === item.id && this.copied.field === field) {
        this.copied = null;
        tcx.notify();
      }
    });
  }

  isCopied(item, field) {
    return Boolean(this.copied && this.copied.id === item.id && this.copied.field === field);
  }

  openTerminal(address) {
    if (this.p.overlay) {
      try { closeOverlay(this.p.overlay); } catch { /* already closed */ }
    } else if (this.p.panel) {
      // Hide this mod's own block — its id is whatever the layout gave it
      // ("panel", "commands", …), so find it in the live tree instead of
      // assuming one. Falling back to the old hard-coded id would leave the
      // panel open under a differently named block.
      let blockId = null;
      try {
        const walk = (node) => {
          if (!node || typeof node !== "object" || blockId) return;
          if (node.type === "block" && node.content?.mod === "agent-cmdlog" && node.id) {
            blockId = node.id;
            return;
          }
          for (const child of node.children ?? []) walk(child);
        };
        walk(layout());
      } catch { /* layout unavailable */ }
      try { run("layout.hide", { id: blockId ?? "panel" }); } catch { /* panel already hidden */ }
    }
    try { run("pane.focus", { terminal: address }); } catch { /* terminal vanished */ }
  }

  /**
   * Toggle this mod's panel mount from the `button` form: find the panel
   * block (any id, any container) in the live layout tree and run the
   * layout commands `planPanelToggle` derives for it — select+show its
   * stack container when hidden, hide the container when shown. With no
   * panel block mounted at all, fall back to the overlay window.
   */
  togglePanel() {
    let plan = null;
    try {
      plan = L.planPanelToggle(L.findModBlockPath(layout(), "agent-cmdlog"));
    } catch { /* layout unavailable */ }
    if (plan) {
      for (const step of plan) {
        try { run(step.command, step.args); } catch { /* already in that state */ }
      }
      return;
    }
    try { run("mod.open", { name: "agent-cmdlog" }); } catch { /* overlay unavailable */ }
  }

  /** Whether the panel block is currently shown (button form's active state). */
  panelShown() {
    try {
      const tree = layout();
      return Boolean(L.findModBlockPath(tree, "agent-cmdlog")) && L.isModVisibleInLayout(tree, "agent-cmdlog");
    } catch {
      return false;
    }
  }

  renderButton(t) {
    return h_flex().id("agent-cmdlog-button-strip").size_full().min_w(0).items_center().px(8)
      .child(this.renderChip(t, "agent-cmdlog-button", "Commands", this.panelShown(), () => this.togglePanel(), "Toggle the Agent Commands panel"));
  }

  iconButton(t, id, label, tip, onClick) {
    return h_flex().id(id).h(20).px(6).flex_none().items_center().justify_center().rounded(5).text_size(11)
      .text_color(t.dim).hover((s) => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
      .tooltip(tip).on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stopPropagation?.(); onClick(_e, cx); }).child(label);
  }

  textButton(t, id, label, primary, tip, onClick) {
    return h_flex().id(id).h(25).px(9).flex_none().items_center().justify_center().rounded(6).border_1()
      .border_color(primary ? t.accent : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(11).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stopPropagation?.(); onClick(_e, cx); }).child(label);
  }

  // ----------------------------------------------------------------- window

  renderChip(t, id, label, active, onClick, tip) {
    // Selected tabs are solid accent pills; unselected ones are quiet outlined
    // pills, so the active tab is unmistakable in every theme (selected/hover
    // theme tokens alone are nearly identical in several custom themes).
    return h_flex().id(id).h(24).px(9).gap(5).flex_none().items_center().rounded(6).border_1()
      .when(active, (el) => el.bg(t.accent).border_color(t.accent).text_color(t.solid_foreground).font_semibold())
      .when(!active, (el) => el.bg(t.raised).border_color(t.border).text_color(t.muted).font_medium()
        .hover((s) => s.bg(t.hover).border_color(t.input).text_color(t.foreground)))
      .text_size(11).cursor_pointer()
      .when(Boolean(tip), (el) => el.tooltip(tip))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stopPropagation?.(); onClick(_e, cx); })
      .child(label);
  }

  renderDetail(t, it, mono, terminalAddr) {
    const cmdCap = 1000;
    const commandText = it.command.length > cmdCap ? it.command.slice(0, cmdCap) + "\n… (truncated — Copy command copies all of it)" : it.command;
    // Keep the expanded box short enough that the action row (Copy command,
    // Show terminal) stays inside the 640 px window even with a noisy output.
    const outputText = it.output ? L.clipDetail(it.output) : null;
    const started = L.formatDateTime(it.ts);
    let buttons = h_flex().gap(6).items_center().flex_wrap()
      .child(this.textButton(t, `agent-cmdlog-copy-${L.shortHash(it.id)}`, this.isCopied(it, "command") ? "Copied ✓" : "Copy command", true, "Copy the full command", (_e, cx) => this.copy(cx, it, "command")))
      .when(Boolean(outputText), (el) => el.child(
        this.textButton(t, `agent-cmdlog-copyout-${L.shortHash(it.id)}`, this.isCopied(it, "output") ? "Copied ✓" : "Copy output", false, "Copy the captured output", (_e, cx) => this.copy(cx, it, "output"))))
      .when(Boolean(terminalAddr), (el) => el.child(
        this.textButton(t, `agent-cmdlog-goto-${L.shortHash(it.id)}`, `Show terminal (${terminalAddr})`, false, `Focus the live ${L.SOURCE_LABELS[it.source] ?? it.source} terminal (${terminalAddr}) for this session`, () => this.openTerminal(terminalAddr))));
    if (it.sid) {
      buttons = buttons.child(div().flex_1().min_w(0));
      buttons = buttons.child(div().text_size(10).text_color(t.dim).truncate().tooltip(it.sid).child(`session ${it.sid}`));
    }
    return v_flex().pl(15).pt(2).gap(8)
      .child(v_flex().rounded(8).bg(t.background).border_1().border_color(t.border).p(9).gap(6)
        .child(h_flex().items_center().justify_between().gap(8)
          .child(div().text_size(10).font_medium().text_color(t.dim).child("COMMAND"))
          .when(Boolean(started), (el) => el.child(div().flex_none().text_size(10).text_color(t.dim)
            .tooltip(`Started at ${started} (local time) · ${L.formatAgo(it.ts, Date.now())} ago`)
            .child(`Started ${started}`))))
        .child(div().font_family(mono).text_size(11.5).line_height(1.45).text_color(t.foreground).child(commandText))
        .when(Boolean(outputText), (el) => el
          .child(div().h(1).w_full().bg(t.border))
          .child(div().text_size(10).font_medium().text_color(t.dim)
            .tooltip("Last few lines — Copy output copies the full captured tail")
            .child(`OUTPUT (tail · ${it.output.length} chars captured)`))
          .child(div().font_family(mono).text_size(10.5).line_height(1.4).text_color(t.muted ?? t.foreground).child(outputText))))
      .child(buttons);
  }

  renderRow(t, it, ts, mono, now) {
    const expanded = this.expandedId === it.id;
    const c = statusColor(t, it.status);
    const sc = sourceColor(t, it.source);
    const terminalAddr = L.matchTerminalForItem(it, ts);
    const badge = exitBadge(it);
    const metaTitle = [it.title, it.desc && it.desc !== it.title ? it.desc : null].filter(Boolean).join(" · ");
    const hash = L.shortHash(it.id);

    const topLine = h_flex().gap(8).items_center()
      .child(div().w(7).h(7).flex_none().rounded(4).bg(c)
        .when(it.status === "running", (el) => el.loop("opacity", { from: 0.35, to: 1, period: 900 })))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(12)
        .text_color(it.status === "error" ? (t.ansi1 ?? t.foreground) : t.foreground)
        .child(L.oneLine(it.command, 400)))
      .child(div().flex_none().text_size(10).text_color(t.dim).child(expanded ? "▾" : "▸"));

    const metaLine = h_flex().pl(15).gap(6).items_center().text_size(10.5)
      .child(div().flex_none().font_medium().text_color(sc).child(L.SOURCE_LABELS[it.source] ?? it.source))
      .when(Boolean(it.dir), (el) => el.child(div().flex_none().text_color(t.muted).tooltip(it.dir).child(projectName(it.dir))))
      .when(Boolean(badge), (el) => el.child(div().flex_none().font_medium().text_color(c).child(badge)))
      .when(Boolean(it.durationMs != null), (el) => el.child(div().flex_none().text_color(t.dim).child(L.formatDuration(it.durationMs))))
      .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(metaTitle))
      .child(div().flex_none().text_color(t.dim)
        .when(Boolean(it.ts), (el) => el.tooltip(`Started at ${L.formatDateTime(it.ts)} (local time) · ${L.formatAgo(it.ts, now)} ago`))
        .child(L.formatWhen(it.ts, now) || L.formatAgo(it.ts, now)));

    return v_flex().id(`agent-cmdlog-item-${hash}`).flex_none().rounded(8).p(8).gap(5).cursor_pointer()
      .when(expanded, (el) => el.bg(t.surface ?? t.raised).border_1().border_color(t.border))
      .hover((s) => s.bg(expanded ? (t.surface ?? t.raised) : (t.hover ?? t.raised)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stopPropagation?.();
        this.expandedId = expanded ? null : it.id;
        cx.notify();
      })
      .child(topLine)
      .child(metaLine)
      .when(expanded, (el) => el.child(this.renderDetail(t, it, mono, terminalAddr)));
  }

  renderWindow(t) {
    const mono = settings().font_family ?? "JetBrains Mono";
    const now = Date.now();
    const { ts, matcher, termScope, scoped, counts, source, list } = this.computeView();
    const stats = L.summarize(this.items);
    const overlayId = this.p.overlay;
    const close = () => { try { closeOverlay(overlayId); } catch { /* already closed */ } };

    const header = h_flex().items_center().gap(8)
      .child(div().text_size(15).font_semibold().child("Agent Commands"))
      .child(div().text_size(11).text_color(t.muted).truncate()
        .child(!this.loaded ? "loading…" : stats.total === 0 ? "nothing yet" : windowSummary(stats)))
      .child(div().flex_1())
      .child(this.iconButton(t, "agent-cmdlog-win-refresh", this.loading ? "·" : "↻", "Refresh now", (_e, cx) => this.refresh(cx)))
      .when(this.isWindow, (el) => el.child(this.iconButton(t, "agent-cmdlog-win-close", "×", "Close (Esc)", () => close())));

    const searchRow = h_flex().gap(6).items_center()
      .on_mouse_down("left", (_e, cx) => {
        cx.stop_propagation();
        try { this.search?.focus(); } catch { /* window closing */ }
      })
      .child(Input.new(this.search).h(34).flex_1().min_w(0).px(10).rounded(9).border_1().border_color(t.input)
        .bg(t.background).text_size(12.5).text_color(t.foreground))
      .when(Boolean(this.query) || this.source !== "all" || this.scope !== "all", (el) => el.child(
        this.textButton(t, "agent-cmdlog-clear-filters", "Clear", false, "Clear search and filters", (_e, cx) => {
          this.query = "";
          this.source = "all";
          this.scope = "all";
          try { this.search?.set_value(""); } catch { /* window closing */ }
          cx.notify();
        })));

    // Two single-select tab rows: which terminal, then which agent source.
    // Counts (and the tabs on offer) follow the active terminal scope + search.
    const scopeChips = matcher ? [
      this.renderChip(t, "agent-cmdlog-scope-all", "All terminals", !termScope, (_e, cx) => { this.scope = "all"; cx.notify(); }, "Show commands from every terminal"),
      this.renderChip(t, "agent-cmdlog-scope-term", `This terminal (${matcher.address})`, termScope, (_e, cx) => { this.scope = "terminal"; cx.notify(); },
        `Only commands from the focused ${L.SOURCE_LABELS[matcher.app] ?? matcher.app} terminal`),
    ] : [];
    const sourceChips = [
      this.renderChip(t, "agent-cmdlog-src-all", `All sources ${scoped.length}`, source === "all", (_e, cx) => { this.source = "all"; cx.notify(); }, "Show commands from every agent"),
      ...L.SOURCE_ORDER.filter((s) => (counts[s] ?? 0) > 0 || source === s).map((src) =>
        this.renderChip(t, `agent-cmdlog-src-${src}`, `${L.SOURCE_LABELS[src] ?? src} ${counts[src]}`, source === src,
          (_e, cx) => { this.source = src; cx.notify(); }, `Show only ${L.SOURCE_LABELS[src] ?? src} commands`)),
    ];
    const chipRows = [];
    if (scopeChips.length > 0) {
      chipRows.push(h_flex().gap(6).items_center().flex_wrap()
        .child(div().w(48).flex_none().text_size(10.5).text_color(t.dim).child("Terminal"))
        .children(scopeChips));
    }
    chipRows.push(h_flex().gap(6).items_center().flex_wrap()
      .child(div().w(48).flex_none().text_size(10.5).text_color(t.dim).child("Source"))
      .children(sourceChips));

    let body;
    if (!this.loaded) {
      body = v_flex().flex_1().min_h(0).items_center().justify_center()
        .child(div().text_size(12).text_color(t.dim).child("Loading agent commands…"));
    } else if (this.items.length === 0) {
      body = v_flex().flex_1().min_h(0).items_center().justify_center().gap(6).px(24)
        .child(div().text_size(13).font_medium().child("No agent shell commands found yet"))
        .child(div().text_size(11.5).text_color(t.dim).child("OpenCode, Claude Code, Hermes and Antigravity sessions on this computer are scanned read-only."))
        .when(this.errors.length > 0, (el) => el
          .child(div().h(6))
          .children(this.errors.map((err) => div().text_size(11).text_color(t.ansi1 ?? t.blocked).child(err))));
    } else if (list.length === 0) {
      body = v_flex().flex_1().min_h(0).items_center().justify_center().gap(8)
        .child(div().text_size(12).text_color(t.dim).child("No commands match these filters."))
        .child(this.textButton(t, "agent-cmdlog-clear-empty", "Clear filters", false, "Reset search and filters", (_e, cx) => {
          this.query = "";
          this.source = "all";
          this.scope = "all";
          try { this.search?.set_value(""); } catch { /* window closing */ }
          cx.notify();
        }));
    } else {
      body = v_flex().id("agent-cmdlog-list").flex_1().min_h(0).gap(2).overflow_y_scrollbar().mode("hover")
        .track_scroll(this.scroll)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .children(list.map((it) => this.renderRow(t, it, ts, mono, now)));
    }

    const upd = L.formatAgo(this.updatedAt, now);
    const footerLeft = this.errors.length > 0
      ? `Sources: ${this.errors.join(" · ")}`
      : !this.loaded ? "Loading sources…" : upd === "now" ? "Updated just now" : `Updated ${upd} ago${this.loading ? " · refreshing…" : ""}`;
    const footer = h_flex().flex_none().gap(8).items_center().justify_between().text_size(10.5).text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate()
        .when(this.errors.length > 0, (el) => el.text_color(t.ansi1 ?? t.blocked))
        .tooltip(this.errors.length > 0 ? this.errors.join("\n") : "Sources: OpenCode, Claude Code, Hermes, Antigravity")
        .child(footerLeft))
      .child(div().flex_none().child(`${list.length} shown · click a command to expand${this.isWindow ? " · Esc to close" : ""}`));

    return v_flex().id(this.isWindow ? "agent-cmdlog-window" : "agent-cmdlog-panel").size_full().min_h(0).p(14).gap(10)
      .when(this.isWindow, (el) => el.track_focus(this.handle).bg(t.popover))
      .text_color(t.foreground).text_size(12.5)
      .when(this.isWindow, (el) => el.on_key_down((e, cx) => {
        if (e.key === "escape") {
          cx.stop_propagation();
          close();
        }
      }))
      .child(header)
      .child(searchRow)
      .children(chipRows)
      .child(body)
      .child(footer);
  }

  render(cx) {
    const t = theme();
    if (this.isButton) return this.renderButton(t);
    return this.renderWindow(t);
  }
}
