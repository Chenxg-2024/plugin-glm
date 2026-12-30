# plugin-glm

A local MCP server that turns the web version of **GLM-5.4 Deep Thinking** (chatglm.cn) and **Qwen** (qianwen.com) into a review and second-opinion assistant for MCP clients such as OpenCode, Codex, WorkBuddy and Claude.

Current version: `0.12.0` · [中文](README.md)

> **0.12.0 (highlights)**: provider decoupling + Qwen integration + unique provider priority with model-chain fallback. GLM priority 1, Qwen priority 2; degrade within a provider along its model chain, switch provider only after all candidates fail/block; image+text server blocking switches provider first and then asks the delegator for SVG; `memoryPolicy` defaults to `fresh` for new tasks/configs (legacy tasks/configs migrate to `sticky`); cache keys include the execution profile while keeping r2 compatibility; no prewarm by default and one page pool per provider; `glm_ask/glm_review/glm_self_review` accept optional `provider/model/thinking/workMode/memoryPolicy/imageBlockPolicy` parameters; real-page testing showed Qwen3.8-Flash does not support 思考研究 (default thinking=off; qwen-快速 supports on/off).
>
> **0.11.6-fixed-r2 (history)**: this plugin automates GLM web chat for you. This release fixes installer window-close and elevated-session refusal issues, unifies install path/behaviour, and keeps the 0.11.6 scheduling recovery, suspend/resume, 24h cache, blank-tab sweep and installer/takeover improvements:
> - **Install success + service start test**: self-check + deployment + file/version/config-preservation verification + start test (temp start → `/health` → standard stop → port released, nothing kept running); failure prints `[ERROR] 安装失败` and exits 8. Results lead with `[OK]` / `[ERROR]` / `[DEFERRED]` / `[DRY-RUN]`, failures include the log path, clean success keeps no install log, and interactive runs end with `Press any key` (`-NoPause` / `-NonInteractive` skip it).
> - **Running-process policy**: when a plugin-glm instance is running, install offers `[1] keep it and install later` (default, exit 44) / `[2] stop it and install now`; CLI `-RunningProcess keep|kill`; non-interactive without a policy exits 2; a non-plugin port conflict exits 43 and never kills other processes.
> - **Six host registrations**: OpenCode / Codex / WorkBuddy / Pi / Loomy / Hermes are detected and registered where present; failures or zero hosts never block installation, and `r/h`, failure reasons and warning log paths are listed. `-Uninstall` cleans up per host.
> - **10-second start/takeover prompt**: when an instance is running, `start.bat` / `start.ps1` shows a 10-second prompt: `1` takes over (identity check → standard stop → start in requested mode → `/health`), `0` / no input / timeout keeps the existing instance (exit 0); non-interactive and `-NoPrompt` default to keep; `-takeover` replaces directly; failure exits non-zero, writes `output\start.log`, and never kills non-plugin processes.
> - **Optional ALM delegation**: when ALM is capable and a host is detected, calls `memory mcp install --dir <pkg> --agents <hosts> --yes --force --json`; any failure is recorded and falls back to standalone deployment; zero hosts skip ALM.
> - **Version compare**: `-fixed-rN` sorts above the plain release and higher `rN` wins.
> - **Deleted session keeps running**: when a GLM session is deleted or its page is emptied, the plugin first confirms it with bounded sampling (3 × 700 ms, so a momentary blank page is not misread), then creates a new session and rebinds the same task (same task ID, attempt count unchanged, at most 2 rebuilds, then suspended).
> - **"Stop answer" no longer loops**: a confirmed user stop is saved as suspended (recoverable within 24 hours) instead of auto-regenerating; agent `glm_cancel` is still a terminal cancel.
> - **24-hour result cache**: the same request returns the cached result without rerunning; written on completion, expired automatically, corrupted files rebuilt.
> - **Blank tabs are swept**: on startup, task completion (0 s), every 15 s, and never creating them at the source; cleans `chrome://newtab` and empty chatglm pages (always keeps at least one page, protects busy/login/has-message pages).
> - Also includes 0.11.5 installer F1–F9 (bundled ALM node candidate, upgrade keeps old config, `-Uninstall`, host config written by default) and rename refresh-verify R1–R4; rename modal cleanup is more reliable (3.6 s window, only plugin-owned overlays, never user modals).
> - Compared with 0.11.5: deleted sessions no longer fail, user stops no longer trigger endless regeneration, cache lasts 24 hours instead of 15 minutes, and blank tabs are cleaned automatically.
> - Known limits: a rename modal appearing later than 3.6 s is treated as a user modal and not auto-cleaned (next version); a few blank spare pages may remain briefly within the 15 s grace period (by design). See `RELEASE-NOTES.en.md`.
>
> 0.11.4: Scheduler drift/browser-state/upload-deadline/delivery-loop hardening; task-page activation off by default (data visibility via activeTaskPages/glm_status); uploadTimeoutSec default 600s; stale-task TTL cleanup; pageDrift/Chrome flapping/idempotent delivery.

> 0.11.3-fixed-r1: Upload-card / SVG image-card and model auto-degradation hotfix — isolate residual stale cards via baseline (`markBaseline`/`readFreshCards`), wait for DOM convergence in `clearAll`, and use `img[alt]` for image cards; stale same-agent write reservation (`self-held`) is taken over after 30s; model tiers GLM-5.4 Deep → GLM-5.3 Extreme → GLM-5.3-Flash Extreme degrade after 3 consecutive busy/error responses per tier, and the third tier pauses 5 minutes (`blocked_model/model-paused`) with a delegator notice; `/health.activeTaskPages` exposes task/page/tier/pause state; upload 17/17, model-fallback 10/10, model-degrade-flow 9/9 pass; 11 tools, v0.5 protocol, `schemaVersion:2`, ALM v1.4 manifest unchanged.

> 0.11.3: Stale review-session hotfix — before sending, a canonical `plugin-review-*` session that is bound to a conversationId but renders no history is rotated automatically to a fresh blank chat (old binding archived, `review-session-auto-rotated` audit; rotation failure refuses to send to the old conversation); sessions with history wait for render before sending; `retry-scheduled` logs are deduplicated per state; review-reuse 22/22, scheduler 134/134, monitor suites, auto-recovery 16/16, window-control 36/36 pass; 11 tools, v0.5 protocol, `schemaVersion:2`, ALM v1.4 manifest unchanged.

> 0.11.2: Window-control P0 hotfix — session pages of agents/cids with queued/running tasks are protected (including `all` re-check; long replies waiting over 3 minutes are no longer idle-reclaimed); no "unregister while leaving the live page open" (draft/recover-old branches keep the registration; register failure after creation closes the page and is audited); external user pages (external/never/anchor) stay read-only and are not counted, plugin-created foreign-domain pages are reclaimed normally (visibility/focus check first in default mode); creation cap uses the larger of target-window live chatglm pages (managed + orphan, excluding registered never/anchor, caller `windowId` first) and registry, evicting idle spares before queueing; recovery reuses only a plugin-reclaimable page with the same cid (own agent first, then unowned) and rewrites ownership; `reconcileTaskDelivery` skips `running+retrying` backoff tasks, fixing the 5-second loop that reset `eligibleAt` and incremented `retryAttempts` (`hardTimeoutSec>0` falls to `timeout`). 36 tests (lock tests 28: released takeover via exclusive rename + wx, stale `.released-*` sweep); includes runtime scheduler-tick 60s-throttled task-expiry sweep (fresh-heartbeat running preserved), same-content review attach dedupe, pool-first window calibration and single plugin window consolidation; 11 tools, v0.5 protocol, `schemaVersion:2`, ALM v1.4 manifest unchanged.

> 0.11.1: Done/rename reliability fix — each task's Done is applied once (`doneAppliedAt/doneApplyResult`; old tasks, moved sessions and tasks without cid are skipped); `glm_mark_done`/`claimAndApplyDone` bind `expectedCid`, and `markAgentDone` verifies cid plus `createdBy=mcp`, never touching a new or external session. Rename verifies the single selected row, cid and initial modal title, then reads back the saved result; every failure path closes the plugin-opened modal, logs the failure, and renames never collide (unique suffix). Failed renames persist `titleRepair`, retried for the same cid by patrol with backoff (dropped on user title change, moved session or attempt limit). 11 tools, v0.5 protocol and `schemaVersion:2` unchanged.

> 0.11.0: ALM `alm-mcp-v1` v1.4 compliance (`native`/`B` pause-resume): manifest v1.4 with `node` lifecycle entries and real entry sha256, `identity.mode:"nonce"`, `queue.persistence` at `output/queue.json`, minimal permissions `network.loopback` + `fs.plugin_root`, 11-tool capability list; port/URL comes from `mcp-plugin.json` (default 9030, ALM sandbox may assign a random loopback port; config conflicts fail closed with exit 2); config-driven `production`/`isolated` mode (isolated has zero side effects: no Chrome/background loops/child processes/external HTTP, `tools/call` returns `-32000 isolated-mode`); `/health` adds `plugin/version/pid/port/root/mode/state/paused` plus `nonceHash` when `ALM_MCP_NONCE` is set; `POST /__glm/control` + `output/control.token` provide pause/resume/stop (paused `tools/call` returns `-32000 paused-by-user`, full queue snapshot in `output/queue.json`, desired state in `output/lifecycle-state.json`, pid/port unchanged, resume restores missing queued/retrying without resending running/sent tasks; stop removes run.json/control.token but keeps lifecycle-state/queue). 11 tools, v0.5 protocol and `schemaVersion:2` unchanged.

> 0.10.1: collaboration protocol v0.5 signed (plugin-glm 0.10.1 integration contract) - scheduler/task-lifecycle P0: `answer-stopped`/`reply-timeout`/queue and page timeouts no longer fail tasks; `glm_cancel`/`glm_decide_duplicate`; duplicate requests by default only reuse same-key done results (`reused:true,reusedTaskId,candidates[]`) or attach to active tasks; priority aging/starvation guard and lease takeover; diagnostic snapshots in `output/diagnostics` (redacted; <=20MiB dir, <=5 per task, <=256KiB per file), extra `/health.scheduler` metrics and `logBytes.diagnostics`; installer 8-item read-only pre-write self-check fail-closed (new exit codes 7/8; 43 distinguishes `legacy-plugin-running/port-occupied/instance-running`; port from target config `mcpHost/mcpPort`), `-SelfCheckOnly`, interactive six-item menu, bundled `MANIFEST.sha256`; **Chrome profile settings are never cleared on upgrade and are fully reused** (existing `config.json` `chromeProfileDir/chromePath/cdpPort/chromeLauncher/openChromeScript` and `output/profile.json` preserved byte-for-byte; legacy field aliases and launcher-state fallback supported). See [CHANGELOG.md](CHANGELOG.md).

> 0.9.0: collaboration protocol v0.4 with `agent-local-memory` (ALM; plugin-glm side implemented, ALM 1.5.13 integration acceptance pending): managed/preseed installation via `install.ps1 -Managed/-DataDir` (standalone delegates to ALM only when ALM >= 1.5.13 and `mcp capabilities` pass; otherwise preseed with `.preseed.json`), bundled `mcp-plugin.json`, `/health` with `plugin/ready/scheduler/logBytes`, non-interactive `stop.bat`, `AGENT_MEMORY_NODE` injection, `output` log rotation/redaction, and host-managed runtime under ALM (OpenCode calls the `mcp["plugin-glm"]` remote entry written by ALM). See [CHANGELOG.md](CHANGELOG.md).

> Unofficial open-source project. Not affiliated with Zhipu AI, GLM or chatglm.cn. Use must comply with chatglm.cn's terms of service.
> **0.10.2 (safety/boundary fix)**: fixed a P0 where reused-chat pages with `userMsgBaseline>0` were misread as "already sent" and an upload-failed task deadlocked as `resume-uncertain` (baseline is no longer sent evidence; only cid / sent phases / `conversationUserCount>baseline` / `sendSubmitAt|sendBinding` count); added a failure rectification knowledge base and preflight (returns `invalid-files` detail `platform-waf-blocked: …` + `rectification`, no task/upload); clarified that **delegators have call/delegate rights only and no debugging rights** (no reading plugin files, running internal scripts, operating Chrome, or spamming probe tasks).

## Delegator boundary and failure-rectification knowledge base (since 0.10.2)

- **Call/delegate only**: an agent may only call plugin MCP business tools (submit `glm_ask`/`glm_review`/`glm_self_review`, query `glm_status`/`glm_sessions`, wait `glm_wait`, user-authorized `glm_cancel`/`glm_decide_duplicate`). **No debugging rights**: do not read or modify plugin source/config/logs/`tasks.json`/caches; do not run any plugin script (`scripts/scheduler.mjs`, `run-tests.mjs`, `smoke.mjs`, `ensure-page.mjs`, `start.bat`/`stop.bat`); do not operate Chrome/CDP; do not split a failed task into many probe requests to debug the plugin.
- **Plugin diagnoses and returns a rectification KB entry (with next steps)**: failures return structured `rectification` (`kbId`, `errorCode/errorCodeAtRuntime`, `compliantRewrites` compliant examples, `nextSteps` ordered close-loop steps, cause/standards/verification; self-contained) or `nextAction`. Preflight hits return `ok:false,accepted:false,errorCode:"invalid-files",reasonCode:"platform-waf-blocked",detail:"platform-waf-blocked: …",rectification:{…}` with **no task created, no upload, no retry**. Known entry: `upload-waf-chr-concat` (GLM upload pre-WAF returns HTTP 405 when file content has "two chr calls joined directly by a half-width plus sign"; compliant fix: replace the dynamic quote-character expression with direct character literals `s.strip("\"'")` or a constant `_QUOTE_CHARS = "\"'"`, or descriptive text; never bypass via empty-string insertion/split chr/encoding obfuscation; recompute sha256; next steps: check error code and file/line → compliant rewrite → recompute manifest → re-delegate → `upload.done=total → waiting-answer → done` non-empty closes the loop; if still 405 use `platform-waf-generic` manual review and report to maintainer for rule update). Upload adapter detects `chat_upload` HTTP 405 from browser resource entries and blocks the task as `platform-waf-blocked` without auto-retry. Full KB `docs/知识库-失败整改.md` is maintainer/user readable (WAF-safe version); delegators use the `rectification` field in the response directly.
- **Plugin-owned lifecycle and quotas**: pages/Chrome/upload pipeline/scheduler/retry/self-healing, log rotation (≤20MiB), diagnostics (≤5 per task / ≤20MiB dir), temp/cache cleanup are handled by the plugin; delegators only use `glm_wait`/`glm_status` for status/result. Internal scheduler CLI requires `--maintainer` (without it: `maintainer-only` exit 9); delegators must never run/debug it. The 0.10.2 Rust scheduler core handles multi-threaded preflight/plan and falls back to JS when native is absent.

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

## Delegated tasks and page state (0.12.0)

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
