# plugin-glm

A local MCP server that turns the web version of **GLM-5.4 Deep Thinking** on chatglm.cn into a review and second-opinion assistant for MCP clients such as OpenCode, Codex, WorkBuddy and Claude.

Current version: `0.10.0` · [中文](README.md)

> 0.10.0: collaboration protocol v0.5 signed (plugin-glm 0.10.0 integration contract) - scheduler/task-lifecycle P0: `answer-stopped`/`reply-timeout`/queue and page timeouts no longer fail tasks; `glm_cancel`/`glm_decide_duplicate`; duplicate requests by default only reuse same-key done results (`reused:true,reusedTaskId,candidates[]`) or attach to active tasks; priority aging/starvation guard and lease takeover; diagnostic snapshots in `output/diagnostics` (redacted; <=20MiB dir, <=5 per task, <=256KiB per file), extra `/health.scheduler` metrics and `logBytes.diagnostics`; installer 8-item read-only pre-write self-check fail-closed (new exit codes 7/8; 43 distinguishes `legacy-plugin-running/port-occupied/instance-running`; port from target config `mcpHost/mcpPort`), `-SelfCheckOnly`, interactive six-item menu, bundled `MANIFEST.sha256`; **Chrome profile settings are never cleared on upgrade and are fully reused** (existing `config.json` `chromeProfileDir/chromePath/cdpPort/chromeLauncher/openChromeScript` and `output/profile.json` preserved byte-for-byte; legacy field aliases and launcher-state fallback supported). See [CHANGELOG.md](CHANGELOG.md).

> 0.9.0: collaboration protocol v0.4 with `agent-local-memory` (ALM; plugin-glm side implemented, ALM 1.5.13 integration acceptance pending): managed/preseed installation via `install.ps1 -Managed/-DataDir` (standalone delegates to ALM only when ALM >= 1.5.13 and `mcp capabilities` pass; otherwise preseed with `.preseed.json`), bundled `mcp-plugin.json`, `/health` with `plugin/ready/scheduler/logBytes`, non-interactive `stop.bat`, `AGENT_MEMORY_NODE` injection, `output` log rotation/redaction, and host-managed runtime under ALM (OpenCode calls the `mcp["plugin-glm"]` remote entry written by ALM). See [CHANGELOG.md](CHANGELOG.md).

> Unofficial open-source project. Not affiliated with Zhipu AI, GLM or chatglm.cn. Use must comply with chatglm.cn's terms of service.

## Features

- 9 MCP tools: `glm_status`, `glm_wait`, `glm_ask`, `glm_review`, `glm_new_chat`, `glm_sessions`, `glm_bind_session`, `glm_mark_done`, `glm_self_review`
- One local service: MCP `http://127.0.0.1:9030/mcp`
- Dedicated Chrome instance: CDP 9024, reusing your signed-in chatglm.cn session
- Session reuse: per-agent sessions for `glm_ask`; fixed project/version sessions for `glm_review` and `glm_self_review`
- File review: uploads local files as attachments into your signed-in chatglm.cn conversation; nothing is sent to any additional server
- Runs locally; does not store your account password

## Requirements

- Windows 10/11
- Node.js 18+
- Chrome (user-level installation is fine)
- A chatglm.cn account you can sign in to
- PowerShell 5.1+ or PowerShell 7

## Install

```bat
git clone <repository-url> plugin-glm
cd plugin-glm
install.bat
```

Or:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

The installer creates `config.json` from `config.example.json` (if missing) and guides you through sign-in / MCP configuration.

## Start (user/maintainer only; agents only call MCP tools)

```bat
scripts\start.bat -visible    :: first-time sign-in / page status
scripts\start.bat -mcp-bg     :: start the MCP service in background
scripts\start.bat -hidden     :: start hidden host
scripts\start.bat -stop       :: stop service and reclaim tabs as implemented
```

MCP endpoint: `http://127.0.0.1:9030/mcp`

## Single-instance launcher and takeover

- Double-clicking `start.bat` with no arguments always opens the menu; it also opens while only the background `mcp-bg` service is running, with a hint that choosing 1/2 will take it over.
- When a visible/hidden host already exists, repeated launch commands do not open extra menu/status/hidden windows: they exit 0.
- When only the background `scripts\start.bat -mcp-bg` service is running, menu choices 1/2 or manual `-mcp` / `-visible` / `-hidden` **forcibly take over**: the old background MCP is stopped and the new manual host owns the MCP (in-flight tasks are interrupted with a warning).
- If a host already exists, further launches are blocked; use explicit `-takeover` to replace it. `install.bat` refuses to run while active (stop first).
- MCP client entries `scripts/start-mcp.bat` / `scripts/glm-mcp.mjs` bypass the guard and are not interrupted.

## Delegated tasks and page state (0.10.0)

- Agents only call MCP tools to submit/query/wait; the plugin launches Chrome, creates/recovers/activates pages, monitors and delivers. Agents must not run `ensure-page.mjs` / `start.bat` or manipulate Chrome.
- After idle reclaim, `glm_status` returns `pageReady:false`, `pageState:idle-reclaimed|no-page`, `loginState:no-page`, `nextAction:submit-task` without creating a page; submit `glm_ask` / `glm_review` directly.
- When the page is missing, the user/maintainer can still run `start.bat -visible`/menu; agents only submit MCP tasks. Task pages are protected while in flight (idle watchdog skips `isInFlight` pages); if a page is lost or drifts during wait, the plugin reopens the original conversation, resumes wait with the original baseline (up to 2 recoveries), and never resends the message.
- For async tasks use `glm_wait(taskId)` (marks delivered on retrieval, including cache fallback); `glm_status(taskId)` is read-only and falls back to the cache without changing delivery state.

## Chrome Profile

- Default for new installations: `%USERPROFILE%\chrome-profile`
- Persist a custom profile:

```bat
scripts\start.bat -profile "<profile-dir>"
```

- Later starts use the saved profile; only internal `--cli` / `-ProfileOverride` are temporary overrides.
- Do not commit `config.json`, `output/` or your Chrome profile.

## MCP client example

```json
{
  "mcpServers": {
    "plugin-glm": {
      "type": "remote",
      "url": "http://127.0.0.1:9030/mcp"
    }
  }
}
```

`install.bat` can write the OpenCode MCP configuration; other clients should use their own MCP config format.

## Tools

| Tool | Purpose |
|---|---|
| `glm_status` | Login / model / session status |
| `glm_ask` | Text question / second opinion |
| `glm_review` | Upload files and review per `instruction` |
| `glm_self_review` | Plugin self-review (fixed isolated session) |
| `glm_new_chat` | Explicitly start a new topic |
| `glm_sessions` | List session bindings |
| `glm_bind_session` | Bind an existing session |
| `glm_mark_done` | Mark a session Done |
| `glm_wait` | Wait for an async task |

See [docs/USAGE.en.md](docs/USAGE.en.md) for details.

## Tests

```bat
npm test
```

## Security & Privacy

- The tool operates chatglm.cn through your locally signed-in Chrome; file content is uploaded only to that conversation.
- Never commit `config.json`, `output/`, your Chrome profile, passwords or access tokens.
- Make sure your organization/scenario allows sending the relevant content to chatglm.cn.

## Disclaimer

This is an unofficial open-source project and is not affiliated with Zhipu AI, GLM or chatglm.cn. Web automation may break when the site changes. Use at your own risk and comply with chatglm.cn's terms of service.

## License

MIT, see [LICENSE](LICENSE).
