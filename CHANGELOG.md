# Changelog

> Public repository artifact. The public package is generated from the development tree with internal docs/configs removed; its contents differ from the internal release archive even when the version string is the same.

## 0.8.11 (2026-12-17)

- Release consolidation: version `0.8.11` rolls up 0.8.10-fixed-v3..v8 and the 2026-12-17 hotfix (30s active patrol, cache delivery state sync, SSE client capacity 64, running-task page anchor writeback + P1 fix). Functionality unchanged; version unified.
- Agent delegation fix: agents only call MCP tools; the plugin launches Chrome, creates/recovers/activates pages, monitors and delivers. `glm_status` returns explicit no-page state (`pageReady:false`, `pageState:idle-reclaimed|no-page|chrome-unavailable`, `loginState:no-page`, `loggedIn:null`, `nextAction:submit-task`) and stays read-only. In-flight pages are protected from idle reclaim; lost/drifted pages are reopened and awaited with the original baseline (up to 2 recoveries, no resend). Task page activation is best-effort (audited); `glm_wait` marks delivered on retrieval and falls back to the result cache if the task record is missing; `glm_status(taskId)` stays read-only and also falls back to the cache without changing delivery state.
- 30s active patrol: `patrolTasksAndSessions` checks browser sessions/tasks/cache (`patrolIntervalSec=30`), grabs replies only for tasks without a local worker or with stale heartbeat (>30s); `markDelivered`/`reconcileTaskDelivery` sync cache `deliveryState/deliveredAt`; SSE limit configurable via `sseMaxClients` (default 64); `/health` exposes `lastPatrolAt/patrolAgeSec/patrol/sseClients`.
- No-argument launcher fix: double-clicking `start.bat` always opens the interactive menu, including while only the background `mcp-bg` service is running; menu choices 1/2 take over the background MCP. Uses `-GuardCheck -RequestMode menu` allow + `menuVisible` GuardCheck.
- Single-instance launcher guard: repeated `start.bat` launch commands no longer open extra menu/status/hidden windows or duplicate MCP when a host is already running; duplicates exit 0 without pause.
- Manual priority over background: when only a background `mcp-bg` service is running, manual `-mcp` / `-visible` / `-hidden` forcibly take over (stop old background MCP, start a new owned MCP; in-flight tasks are interrupted with a warning). Background `mcp-bg`, profile writes and install are blocked while active; `install.bat` exits 2. Client entries `start-mcp.bat` / `glm-mcp.mjs` are exempt.
- Named mutex with `AbandonedMutexException` recovery, 15s takeover timeout, state/health composite detection and `instance-guard-*` audit logs.
- PowerShell 5.1 compatibility: every `.ps1` containing non-ASCII text uses UTF-8 BOM (including `instance-guard.ps1`), so Chinese comments do not swallow following statements on PS 5.1; a static assertion prevents regressions.
- Carries forward fixed-v5 and earlier features.

## 0.8.10-fixed-v5 (2026-12-15)

- Default Chrome profile directory for new installations: `%USERPROFILE%\chrome-profile` (replaces the legacy `chrome-hermes` name).
- Existing `output/profile.json` / `config.json` choices are not overwritten or migrated; runtime profile can be set with `scripts\start.bat -profile "<profile-dir>"`.
- Carries forward the session reuse governance, safer naming/rename behavior, CDP error classification, profile parsing chain (PowerShell `Resolve-ChromeProfileDir`), and `test-0.8.10-profile.mjs` coverage.

## 0.8.10-fixed-v4

- `glm_review` uses a fixed `plugin-review-<projectHash6>-<versionHash4>` session; caller `agentId` is recorded as `requestedAgentId`.
- `glm_self_review` keeps a fixed `plugin-self-review-*` session; `glm_ask` remains per-agent.
- Title format `M-xxxx <version> <summary> <MMDD>` (<=30 chars); skip rename when unchanged; keep ledger title on rename failure; Done sessions keep `Done-`.
- CDP errors classified as `cdp-disconnected` / `cdp-timeout` with conversation id retained for retry.
- Profile parsing chain unified across PowerShell scripts (`profile.json` > `config.json` > default); config-only migration and existing profile protection.

## 0.8.10-fixed-v3

- Unified lock implementation for `tasks.json` / `agents.json` / `tabs.json` via `scripts/lib/file-lock.mjs`; avoids deadlocks when delete/rename is restricted.

## 0.8.10-fixed r2

- Durable `sending` phase before dispatch; no delivery of partial/stopped answers; HTTP MCP Host/Origin validation; watchdog does not auto-resend; safer retry/resume attempt accounting.

## 0.8.10-fixed / 0.8.9 baseline

- Single Chrome instance (CDP 9024), single shared window, page budget/reclaim, request dedup, structured task states, SSE task notifications, file review upload flow and per-agent session isolation.
