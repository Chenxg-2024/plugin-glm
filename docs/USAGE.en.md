# Usage

Applies to `plugin-glm 0.10.0`. Chinese: [USAGE.md](USAGE.md).

> 0.10.0: may be managed by `agent-local-memory` (ALM) or preseeded when ALM is absent; `install.ps1 -Managed/-DryRun/-DataDir/-SelfCheckOnly`, 8-item read-only pre-write self-check (exit codes 7/8/43 by path), `/health` new metrics and `logBytes.diagnostics`, `MANIFEST.sha256`, recoverable task states and duplicate-task decisions. **Existing Chrome profile settings are never cleared on upgrade** (`config.json`/`output/profile.json` reused unchanged).
> 0.9.0: may be managed by `agent-local-memory` (ALM) or preseeded to `%USERPROFILE%\.agent-memory\mcp-plugins\plugin-glm` when ALM is absent; `install.ps1 -Managed/-DryRun/-DataDir`, `/health` identity/scheduler fields, non-interactive idempotent `stop.bat`.

## 1. Install

1. Install Node.js 18+, Chrome, and sign in to chatglm.cn.
2. Clone/download this repository and run from the repository root:

```bat
install.bat
```

Or:

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

3. Follow the prompts for installing the OpenCode skill, writing MCP configuration, and changing the Chrome profile.
4. First run (performed by the user): `scripts\start.bat -visible`, then sign in to chatglm.cn in the opened Chrome profile.
5. Start MCP:

```bat
scripts\start.bat -mcp-bg
```

The MCP endpoint is fixed at `http://127.0.0.1:9030/mcp`.

## 1.1 Single-instance launcher and takeover

- Double-clicking `start.bat` with no arguments always opens the menu; it also opens while only the background `mcp-bg` service is running, with a hint that choosing 1/2 takes it over.
- Repeated launch commands exit 0 without opening new windows when a visible/hidden host is active.
- When only a background `mcp-bg` service is running, menu choices 1/2 or manual `-mcp` / `-visible` / `-hidden` forcibly take over (old background MCP stops, new owned MCP starts, in-flight tasks are interrupted with a warning).
- Use `-takeover` to replace an existing host. `install.bat` is refused while active (exit 2). `start-mcp.bat` client entry is exempt.

## 1.2 Delegated tasks and page state (v8)

- Agents only call MCP tools; the plugin launches Chrome, creates/recovers/activates pages, monitors, recovers and delivers. Do not run `ensure-page.mjs` or `start.bat` to manipulate pages.
- With no page, `glm_status` returns `pageReady:false`, `pageState:idle-reclaimed|no-page`, `loginState:no-page`, `nextAction:submit-task` (read-only, no new page); submit `glm_ask` / `glm_review` directly.
- For async tasks use `glm_wait(taskId)` (marks delivered on done) or `glm_status(taskId)`; both fall back to the result cache if the task record is missing. In-flight pages are never idle-closed; lost/drifted pages are reopened and awaited with the original baseline without resending.

## 2. Chrome Profile

- Default: `%USERPROFILE%\chrome-profile`.
- Persist a custom profile:

```bat
scripts\start.bat -profile "<profile-dir>"
```

The command writes `output/profile.json`; later starts use that directory. `--cli` / `-ProfileOverride` are internal temporary overrides only. Use `scripts\start.bat -profile status` to inspect the resolved source.

## 3. MCP Client

Add this server to any MCP client supporting HTTP/remote MCP:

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

Adjust field names for your client. `install.bat` can write the OpenCode MCP configuration.

## 4. Tools

| Tool | Description |
|---|---|
| `glm_status` | Read-only login, model and session/task status |
| `glm_ask` | Ask in the current agent session; reused per agent |
| `glm_review` | Upload local files for review; fixed `plugin-review-<project>-<version>` session |
| `glm_self_review` | Plugin self-review; fixed `plugin-self-review-*` session |
| `glm_new_chat` | Explicitly start a new topic; requires `reason` and `task` |
| `glm_sessions` | List session bindings |
| `glm_bind_session` | Bind an existing session |
| `glm_mark_done` | Mark the current session Done |
| `glm_wait` | Wait for an async task |

Example:

```json
{
  "name": "glm_review",
  "arguments": {
    "agentId": "reviewer",
    "version": "0.8.10",
    "files": ["README.md"],
    "instruction": "Check whether the install steps are complete.",
    "async": true
  }
}
```

## 5. Sessions and Titles

- `glm_ask` reuses sessions per `agentId`, project, version and batch.
- `glm_review` uses a fixed `plugin-review-<projectHash6>-<versionHash4>` session; caller `agentId` is recorded as `requestedAgentId`.
- `glm_self_review` uses a fixed `plugin-self-review-*` session.
- New sessions are renamed after the first message to `M-xxxx <version> <summary> <MMDD>` (<=30 chars); Done sessions start with `Done-`.
- Do not create a new session every round by changing `agentId`.

## 6. Tests

```bat
npm test
```

Optional offline regressions:

```bat
node scripts\test-0.8.9-core.mjs
node scripts\test-0.8.10-startup.mjs
```

`test-0.8.10-security-http.mjs` requires the local MCP service at `http://127.0.0.1:9030`.

## 7. Troubleshooting

- **Chrome/CDP not running** (handled by the user/maintainer; agents must not run it; call `glm_ask` and the plugin launches it): run `scripts\start.bat -visible`; keep port 9024 free.
- **Not signed in** (performed by the user): sign in to chatglm.cn in the dedicated profile Chrome opened by `scripts\start.bat -visible`.
- **Wrong profile**: run `scripts\start.bat -profile status`; save again with `scripts\start.bat -profile "<dir>"`.
- **MCP port busy**: MCP uses fixed port 9030; stop the previous service first.

## 8. Security & Privacy

- Never commit `config.json`, `output/`, Chrome profiles, passwords or access tokens.
- The tool operates chatglm.cn through your local Chrome; uploaded file content goes to your signed-in chatglm.cn conversation.
- Comply with chatglm.cn's terms of service and your organization's policies.
