# herdr-agent-cmdlog

**Agent Commands** for [Herdr](https://herdr.dev): a live history of the tool calls your coding agents ran — OpenCode, Claude Code, Codex, Hermes and Antigravity (`agy`) — in a side panel beside the panes or in one searchable window, without touching their databases or transcripts.

![Agent Commands intro card](preview.png)

*The image above is the intro card — headline, feature pills and a sample-data mock — and the preview the Herdr gallery shows. The figures in the preview are sample data, not real usage.*

## Quick Install (via Herdr Agent)

Ask your agent inside Herdr:

> Read `~/.config/herdr-app/AGENTS.md`, then install this mod: copy `mods/agent-cmdlog/` from `https://github.com/JeongSoonMin/herdr-agent-cmdlog` into `~/.config/herdr-app/mods/`, mount it as a side panel block in your layout (the Files/Changes panel style), and verify with `herdr-app check`. If the current layout has no panel stack or its tab bar has no panel button of its own, add a `props: { "button": true }` block at the top (a `Commands` toggle pill) plus a `props: { "panel": true }` block in a panel stack beside the panes — clone shipped layouts first (`layout.clone`), never edit them in place.

## Manual Installation

1. Copy `mods/agent-cmdlog/` → `~/.config/herdr-app/mods/`
2. The mod is `place: "none"` — it only appears where a layout mounts it. Mount it as a side panel next to the panes, the way Herdr's Files and Changes panels work — put the block in your layout's panel stack (the one the tab bar's panel buttons switch between):

   ```json
   {
     "id": "commands",
     "type": "block",
     "content": { "mod": "agent-cmdlog", "props": { "panel": true } }
   }
   ```

   `props: { "panel": true }` renders the full history UI (search, terminal and source tabs, list, expandable rows) inside the panel, without the overlay window's chrome: no `×`/Esc close (the tab bar button toggles the panel), no floating background, no focus capture. *Show terminal* hides the panel first, then focuses the pane. Terminal-scope tabs, search and scrolling behave exactly as in the window. A block mounted without `panel` renders the same chrome-free UI; the prop only adds the `layout.hide` step to *Show terminal*.

   Without a layout block, the command palette entry (*Open agent command history*) still opens the same UI as a 760×640 window.

   **Any layout — a `Commands` button that opens and closes it.** Tab bars are each layout's own mod, so no mod can inject a button into one it doesn't ship. Instead, mount the mod twice: once as a `button` block at the top, once as the `panel` block above. The button finds its panel block by `content.mod` (any block id, any container) and toggles it with `layout.select`/`layout.show`/`layout.hide`; with no panel block mounted it falls back to opening the window.

   ```json
   { "id": "commands-button", "type": "block", "content": { "mod": "agent-cmdlog", "props": { "button": true } }, "size": { "px": 32 } }
   { "id": "commands", "type": "block", "content": { "mod": "agent-cmdlog", "props": { "panel": true } } }
   ```

   Put the `button` block in the same column as the tab-bar block, immediately above it (or as the first child of the root). Put the `panel` block in the layout's existing panel stack (`panel-body`, the Files/Changes stack) when there is one; otherwise create a column beside the panes holding a `stack` with the block as its only child, starting `hidden`. Shipped layouts (`main`, `terminals`, `win98`, …) are read-only — `layout.clone` them first and edit the clone. Layouts with `jesomi-tabs` need no button block: that tab bar already shows a `Commands` pill for any mounted `agent-cmdlog` block.
3. Merge the repo's `keys.json` into `~/.config/herdr-app/keys.json` so `Cmd+Shift+C` (`Ctrl+Shift+C` on Windows) toggles the window open and closed without a tab-bar button. The palette entry covers keyboard access without it.
4. Verify: `herdr-app check ~/.config/herdr-app/mods/agent-cmdlog`

## Features

- **Four agent sources, one timeline.** Every command tool call — command, exit code, duration, captured output tail, project folder, session title and source — merged newest first (by the time the command was issued) and refreshed every 3 s.
- **Side panel or full window (760×640).** Search box (matches command, folder, session title, description and source; space-separated tokens are AND-ed), then two single-select tab rows: **Terminal** (`All terminals` / `This terminal (t51)` when an agent terminal is focused) and **Source** (`All sources N`, `OpenCode N`, `Claude Code N`, `Hermes N`, `Antigravity N`). The selected tab is a solid accent pill; counts follow the active terminal scope and search, and only sources with matching rows are offered. Each row's meta line ends with the local **start time** (`21:07:14` today, `12-16 23:57` earlier this year, `2025-12-16 23:57` older; hover for the full date-time and relative age). Click a row to expand: `Started 2026-12-18 21:07:14` (local time), full command in monospace, captured output tail, **Copy command**, **Copy output**, **Show terminal (t5p)** and the session id.
- **Jump back to the terminal.** Rows whose session maps to a live Herdr terminal get a `Show terminal` button that closes the window — or hides the panel — and focuses that pane (`pane.focus`). Matching uses Herdr's terminal records (session id), then the OpenCode session title — from the agent report or the terminal's own title (`OC | <session title>`) — plus folder, then — for Hermes, Antigravity and Claude Code, which don't report a session id to Herdr — the agent's folder when exactly one live terminal of that agent works there. Rows whose terminal was closed in Herdr, or whose session ran outside a Herdr-tracked terminal, simply omit the button.
- **Status at a glance.** Green dot + `exit 0`, red dot + `exit 2` (or `error` when no code was reported), pulsing amber dot + `running`, grey for stale calls with no result. A failed command's one-line text is tinted red.
- **Strictly read-only.** OpenCode and Hermes SQLite files are opened with `sqlite3 -readonly`; Claude Code and Antigravity transcripts/metadata are only read. Nothing is written anywhere, and a missing source is silently skipped.

## Sources

| Source | Where it reads | Tool calls matched | Notes |
|---|---|---|---|
| OpenCode | `~/.local/share/opencode/opencode.db` (`session_part` + `session_v2`) | `shell`, `bash` | 150 most recent calls; exit code, duration and output tail come from the tool state JSON. |
| Claude Code | `~/.claude/projects/*/*.jsonl` | `Bash` | Files modified in the last 14 days, 12 most recently modified; `tool_use` blocks paired with `tool_result` by id. Title from `custom-title` / `agent-name` lines. |
| Codex | `~/.codex/sessions/**/*.jsonl` (rollouts) | all function calls | Files modified in the last 14 days, 12 most recently modified; `function_call` paired with `function_call_output` by `call_id`. `shell_command`/`exec_command` show their command; other tools (`apply_patch`, `view_image`, …) show as `name <summary>`. Exit code from the output's `Exit code: N` header. |
| Hermes | `~/.hermes/state.db` (`messages` + `sessions`) | `terminal` | 80 most recent assistant messages containing terminal calls; results joined by `tool_call_id`. Hermes stores no per-call start time, so duration is result time minus assistant message time. |
| Antigravity (`agy`) | `~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl` + `cache/conversation_metadata.json` | `run_command` | 12 most recently modified transcripts from the last 14 days. The `GENERIC` steps after each `PLANNER_RESPONSE` tool batch carry exit code, duration and `Command output:`; session title and workspace folder come from `conversation_metadata.json`. |

OpenCode and Hermes read SQLite databases with the `sqlite3` command-line tool on `PATH` (it ships with macOS; on Linux install your distro's `sqlite3` package). If the CLI is missing — on Windows it is not included by default — the mod falls back to Python's stdlib `sqlite3` module (`py` / `python` / `python3`, read-only, same JSON shape), so a Python install alone is enough. Only when neither is available does the window show a red `Sources: …` line in the footer; the other sources keep working either way.

**Platforms:** macOS, Linux and Windows. All data paths are the same under the home folder on every OS (OpenCode uses XDG-style paths without a platform branch, Claude Code uses `%USERPROFILE%\.claude` on Windows). Transcript scanning runs `sh` + `stat` where a POSIX shell exists and a single PowerShell sweep on native Windows, so no shell is assumed; only the two SQLite sources need the `sqlite3` CLI or a Python install above. Hermes/Antigravity simply show as absent where those CLIs are not installed.

## Notes & Limitations

- **Read-only, local only.** Works for agent sessions stored on this computer under the current user's home folder. Remote-machine sessions are not fetched until Herdr mirrors their files locally.
- **Claude Code coverage varies by version.** Current Claude Code keeps `Bash` calls in its JSONL transcripts; this was verified with unit-test fixtures because this machine's transcripts predate shell tool calls. Other Claude tools (`Read`, `Edit`, `Write`, …) are ignored.
- **Mostly shell tools.** Codex lists every function call (shell commands verbatim, other tools as `name <summary>`). The other sources are shell-only: Hermes `execute_code`, Antigravity's file tools (`read_file`, `write_file`, …), Claude background tasks and OpenCode non-shell tools are not listed. Hidden reasoning, prompts and messages are never read into the UI.
- **`running` is a heuristic for Hermes, Claude and Antigravity.** A tool call with no result yet shows as `running` for 15 minutes after it was issued, then flips to `unknown` — the transcript formats do not record completion of dangling calls. Antigravity background tasks that are launched with "Tool is running as a background task" stay `running` while fresh and then become `unknown` even if the task finishes later in the conversation.
- **History depth is capped.** Per refresh the window loads the newest 150 OpenCode calls, 80 Hermes assistant messages, and up to 12 Claude files (≤ 200 calls) + up to 12 Antigravity transcripts (≤ 250 calls) from the last 14 days, merges them and keeps the newest **300 commands**. The panel and the window list every row of that 300 (filtered). Older commands are still in the databases/transcripts if you need them.
- **Output is a tail.** Up to 1,600 characters of stripped output are kept per call (ANSI escapes removed); the expanded detail shows the last 7 lines / 600 characters so the action buttons stay on screen, and **Copy output** copies the whole captured tail. The command box caps display at 1,000 characters; **Copy command** copies all of it. Use the terminal itself for full logs.
- **Times are local wall-clock times** from each agent's own transcript/database (the time the command was started, not finished); rows are sorted newest first by that start time.
- **Polls only while shown.** Every mounted view (the panel block and every open window) polls every 3 s; a hidden window pauses, and a panel block that is not the selected child of its panel stack pauses too — resuming with a full rescan as soon as it is shown again. The SQLite and transcript scans run every 15 s (every 5th tick) instead of every poll, reusing cached results in between. There is no background daemon and no data is stored by the mod.
- **`This terminal` needs a focused agent terminal.** When the focused pane is a plain shell, the Terminal tabs stay hidden and the list shows all terminals. If the selected source has no rows left under the current terminal scope or search, the Source tabs fall back to `All sources` instead of showing an empty list. For Hermes, Antigravity and Claude Code, `This terminal` matches by the terminal's folder against the command's project folder.

## Development

`mods/agent-cmdlog/logic.js` is pure ES module logic (no Herdr or fs imports) — source parsers, merge/filter, terminal matching and formatting are unit-testable with plain Node:

```sh
node --test tests/
```

`main.js` holds the gpui-kit View (panel + window), the loaders (`sqlite3` via `exec`, the platform-probed `sh`/PowerShell transcript scan + `fs.readFile` for Claude and Antigravity transcripts) and the `cx.spawn` refresh loop. After any edit, run `herdr-app check mods/agent-cmdlog` — saving a broken file keeps the previous version running but flags it in `herdr-app status`.
