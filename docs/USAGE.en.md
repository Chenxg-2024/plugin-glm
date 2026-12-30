# Usage

Applies to `plugin-glm 0.12.0`. Chinese: [USAGE.md](USAGE.md).

> 0.12.0: provider decoupling and Qwen integration. GLM priority 1, Qwen priority 2; degrade within a provider model chain and switch provider only after all candidates fail/block; image+text server blocking switches provider first and asks the delegator for SVG when all block (`RENDER_SVG_REDELEGATE`); `memoryPolicy` defaults to `fresh` for new tasks (legacy tasks `sticky`); MCP tools accept optional `provider/model/thinking/workMode/memoryPolicy/imageBlockPolicy`; Qwen supports `qwen-3.8-flash` / `qwen-快速`, 思考研究, 对话/千问go (real-page test: Qwen3.8-Flash does not support 思考研究; default thinking=off); see README and `RELEASE-NOTES.md`.
>
> 0.11.6-fixed-r2 (history): installer now pauses after menu completion, shows `[OK]`/`[ERROR]`, and no longer refuses standalone install in an elevated session; normal and elevated sessions share the same target path and install behaviour. Keeps the 0.11.6-fixed-r1 deleted-session rebuild-and-resume, 24h suspend/resume, 24h result cache, blank-tab sweep, rename-modal cleanup, plus 0.11.5 installer F1–F9 and rename refresh-verify R1–R4; `-Uninstall` removes the plugin and restores host entries; see README and `RELEASE-NOTES.en.md`.
>
> 0.11.4: Scheduler drift auditing / browser state visibility / upload total deadline / stale-task TTL & delivery hardening (no focus steal by default; uploadTimeoutSec=600s configurable 30–1800).

> 0.11.3-fixed-r1: Upload-card / SVG image-card and model auto-degradation hotfix (residual stale cards isolated by baseline, `clearAll` waits per round, image cards use `img[alt]`; stale same-agent `self-held` write reservation is taken over after 30s; model tiers GLM-5.4 Deep → GLM-5.3 Extreme → GLM-5.3-Flash Extreme degrade after 3 consecutive busy/error responses per tier, and the third tier pauses 5 minutes with a delegator notice; `/health.activeTaskPages` exposes task/page/tier/pause state); all other capabilities as 0.11.3.

> 0.11.3: Stale review-session hotfix (auto-detect an empty/invalid canonical `plugin-review-*` session before sending and rotate to a fresh chat, archiving the old binding; wait for existing history to render; dedupe `retry-scheduled` logs); all other capabilities as 0.11.2.

> 0.11.2: Window-control P0 hotfix (protect session pages of agents/cids with queued/running tasks; never unregister a live page without closing it; external user pages stay read-only and uncounted; plugin foreign-domain pages are reclaimed normally after a visibility/focus check; creation cap uses the larger of target-window live managed/orphan chatglm pages and registry; recovery reuses only same-cid plugin-reclaimable pages and rewrites ownership; `reconcileTaskDelivery` skips `running+retrying` backoff tasks, fixing the page-lost loop; hardTimeoutSec>0 falls to timeout; task-expiry sweep: running/queued 60min, recover-wait 30min, blocked 24h -> timeout+audit; same-agent non-terminal review requests attach/reuse instead of duplicating; plugin single-window consolidation without touching user windows; lock files reuse in-place released marker); 11 tools, v0.5 protocol, `schemaVersion:2`, ALM v1.4 manifest unchanged.

> 0.11.1: Done/rename reliability fix (Done applied once and bound to the target cid; rename verifies selection/initial title/saved result, closes the modal on failure and retries automatically, avoids title collisions, never overwrites user-changed titles or moved sessions); all other capabilities remain from 0.11.0: ALM v1.4 `native`/`B` lifecycle (`node` direct start/stop/pause/resume, `identity.mode:"nonce"`, full queue snapshot in `output/queue.json` and `output/lifecycle-state.json`); port comes from `mcp-plugin.json` (config conflicts fail closed with exit 2); isolated sandbox has zero side effects (no Chrome/background loops/child processes/external HTTP, `tools/call` returns `-32000 isolated-mode`); `/health` adds `plugin/version/pid/port/root/mode/state/paused` and `nonceHash`; install/upgrade/rollback remain ALM/user-owned.
> 0.10.1: may be managed by `agent-local-memory` (ALM) or preseeded when ALM is absent; `install.ps1 -Managed/-DryRun/-DataDir/-SelfCheckOnly`, 8-item read-only pre-write self-check (exit codes 7/8/43 by path), `/health` new metrics and `logBytes.diagnostics`, `MANIFEST.sha256`, recoverable task states and duplicate-task decisions. **Existing Chrome profile settings are never cleared on upgrade** (`config.json`/`output/profile.json` reused unchanged).
> 0.9.0: may be managed by `agent-local-memory` (ALM) or preseeded to `%USERPROFILE%\.agent-memory\mcp-plugins\plugin-glm` when ALM is absent; `install.ps1 -Managed/-DryRun/-DataDir`, `/health` identity/scheduler fields, non-interactive idempotent `stop.bat`.

## 0. Delegator boundary and failure rectification (since 0.10.2, mandatory)

- **Call/delegate only, no debugging rights**: use plugin MCP business tools only; do not read or modify plugin source/config/logs/`tasks.json`/caches; do not run any plugin script (`scheduler.mjs`, `run-tests.mjs`, `ensure-page.mjs`, `start.bat`/`stop.bat`, etc.); do not operate Chrome/CDP; do not split a failed task into many probe requests to debug the plugin.
- **Check the `rectification` KB and follow `nextSteps` to close the loop**: failures return structured `rectification` (`kbId`/`errorCode`/`compliantRewrites`/`nextSteps`/cause/standards/verification; self-contained) or `nextAction`; e.g. `invalid-files` with `reasonCode:"platform-waf-blocked"` and detail `platform-waf-blocked: …` means attachment content hits GLM upload pre-WAF (`upload-waf-chr-concat`: two chr calls joined directly by a half-width plus sign return HTTP 405). Apply `compliantRewrites` (direct character literals/constants such as `s.strip("\"'")`, or descriptive text), recompute sha256, and re-delegate; do not bypass via empty-string insertion/split chr/encoding obfuscation, and do not rename/resize/split batches/retry blindly. The upload adapter detects `chat_upload` HTTP 405 and blocks the task as `platform-waf-blocked` without auto-retry; unknown signatures return `platform-waf-generic` manual-review guidance. Delegators relay `errorCode + compliantRewrites + nextSteps` to the material provider/user; `docs/知识库-失败整改.md` is maintainer/user readable (WAF-safe), delegators need not read the plugin directory.
- **Plugin-owned lifecycle**: Chrome/pages/upload/scheduler/retry/self-healing, log rotation (≤20MiB), diagnostics (≤5 per task / ≤20MiB dir), temp/cache cleanup are owned by the plugin; delegators only call `glm_wait`/`glm_status`.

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

- Install success = self-check passed + deployed to the ALM location + file/version/config-preservation verification passed + service start test passed (start temporarily → `/health` → standard stop → port released; nothing left running). Failure exits 8; results lead with `[OK]` / `[ERROR]` / `[DEFERRED]` / `[DRY-RUN]`, and interactive terminals end with `Press any key` unless `-NoPause` / `-NonInteractive` is passed.
- Registers 6 hosts (OpenCode / Codex / WorkBuddy / Pi / Loomy / Hermes); failures never block the install and keep a warning log. `-Uninstall` cleans up per host while keeping `config.json` and `output/`.

## 1.1 Single-instance launcher and takeover

- Double-clicking `start.bat` with no arguments always opens the menu; it also opens while only the background `mcp-bg` service is running, with a hint that choosing 1/2 takes it over.
- When a plugin-glm instance is already running, `start.ps1` (`-visible` / `-hidden` / `-mcp` / `-mcp-bg`) shows a 10-second takeover prompt: press `1` to take over (identity check, standard stop of the old instance, start in the requested mode and verify `/health`, including background `mcp-bg` → foreground `visible`), or press `0` / no input / timeout to keep the existing instance and exit 0.
- Non-interactive terminals and `-NoPrompt` keep the existing instance by default (exit 0); use `-takeover` to replace it directly (e.g. `start.bat -visible -takeover`, `start.bat -mcp-bg -takeover`).
- Takeover failure exits non-zero (exit 7) and writes `output\start.log`; non-plugin processes are never killed. `install.bat` is refused while active (exit 2); `start-mcp.bat` client entry is exempt.
- Installer with a running instance: interactive terminals offer `[1] keep the existing process and install later` (default, exit 44) / `[2] stop it and install now`; non-interactive scripts use `-RunningProcess keep|kill`.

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
