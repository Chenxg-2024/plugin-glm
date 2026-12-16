# Usage

Applies to `plugin-glm 0.8.10-fixed-v6`. Chinese: [USAGE.md](USAGE.md).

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
4. First run: `scripts\start.bat -visible`, then sign in to chatglm.cn in the opened Chrome profile.
5. Start MCP:

```bat
scripts\start.bat -mcp-bg
```

The MCP endpoint is fixed at `http://127.0.0.1:9030/mcp`.

## 1.1 Single-instance launcher and takeover

- Repeated launch commands exit 0 without opening new windows when a host or MCP is active.
- When only a background `mcp-bg` service is running, manual `-mcp` / `-visible` / `-hidden` forcibly take over (old background MCP stops, new owned MCP starts, in-flight tasks are interrupted with a warning).
- Use `-takeover` to replace an existing host. `install.bat` is refused while active (exit 2). `start-mcp.bat` client entry is exempt.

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

- **Chrome/CDP not running**: run `scripts\start.bat -visible`; keep port 9024 free.
- **Not signed in**: sign in to chatglm.cn in the dedicated profile Chrome opened by `scripts\start.bat -visible`.
- **Wrong profile**: run `scripts\start.bat -profile status`; save again with `scripts\start.bat -profile "<dir>"`.
- **MCP port busy**: MCP uses fixed port 9030; stop the previous service first.

## 8. Security & Privacy

- Never commit `config.json`, `output/`, Chrome profiles, passwords or access tokens.
- The tool operates chatglm.cn through your local Chrome; uploaded file content goes to your signed-in chatglm.cn conversation.
- Comply with chatglm.cn's terms of service and your organization's policies.
