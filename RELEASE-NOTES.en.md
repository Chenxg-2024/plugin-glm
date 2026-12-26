# plugin-glm 0.11.6-fixed-r1 Release Notes

> Author: Ansel · Chen · Released: 2026-12-26 · For Windows users calling chatglm.cn through MCP clients such as OpenCode, Codex, WorkBuddy and Claude

## In one sentence

This release makes the plugin **keep working when things go wrong, stop looping, stop waiting forever, and stop leaving blank tabs behind**. It also ships the 0.11.5 installer and rename-reliability work.

## What is new

1. **A deleted GLM session no longer fails the task**
   Before: deleting a conversation in GLM failed the task and you had to resubmit.
   Now: the plugin first confirms the page is really empty with 3 samples 0.7 s apart (so a momentary blank page is not misread), then creates a new conversation, rebinds the same task (same task ID) and resends to keep going. It rebuilds at most 2 times, then suspends the task; send the same request again or resume it to continue.
2. **Clicking "stop answer" no longer triggers hidden regeneration**
   Before: when GLM showed a stop / regenerate control, the plugin regenerated again and again.
   Now: a confirmed user stop is saved as **suspended** for 24 hours (the same request or `glm_wait` with `resume:true` can continue it) and nothing is regenerated automatically. An agent calling `glm_cancel` is still a terminal cancel.
3. **Result cache lasts 24 hours instead of 15 minutes**
   Identical requests (same agent, tool and content) return the previous result within 24 hours without rerunning. Results are cached immediately on completion; corrupted cache files are rebuilt; expired entries are cleaned automatically; there is no LRU eviction.
4. **Automatic blank-page cleanup**
   `chrome://newtab` and empty chatglm pages without a conversation ID or messages are closed automatically: at startup, immediately when a task finishes or suspends, every 15 s in the background, and the plugin avoids creating them in the first place. Cleanup always keeps at least one page and protects busy pages, login pages, pages with messages and external websites.
5. **More reliable rename-modal cleanup**
   Rename cleanup only touches plugin-owned overlays (marked with an attribute); the wait window was widened from 1.8 s to 3.6 s so late popups are still cleaned; user-opened popups are never touched and the page is never reloaded by the cleanup.
6. **Includes 0.11.5 installer and rename fixes**
   The installer is more resilient: it can use ALM's bundled Node, keeps your Chrome profile and login directory when upgrading, refuses accidental downgrades, supports `-Uninstall` with host restore, and writes the OpenCode MCP config and skill file by default. Renames are verified after a refresh by reading the title back by conversation ID, with bounded backoff retries.
7. **Install success now includes a service start test**
   An install is no longer judged by files alone. After self-check, deployment, file/version verification and config preservation checks, the installer temporarily starts the service, confirms `/health` reports `plugin-glm` with the right version and `ready:true`, then stops it with the standard stop path and confirms the port is released. If the service cannot start, fails health checks or cannot stop, the installer reports `[ERROR] 安装失败` with exit code 8; nothing stays running after the test. Results lead with the conclusion (`[OK]` / `[ERROR]` / `[DEFERRED]` / `[DRY-RUN]`); failures list error code, stage, log path and next step. Clean success keeps no install log; partial failures keep a warning log.
8. **A running instance is handled explicitly during install**
   When a running plugin-glm instance is detected, an interactive terminal offers `[1] keep the existing process and install later` (default, exits 44) and `[2] stop it and install now`. Non-interactive scripts pass `-RunningProcess keep|kill`; omitting the policy exits 2 and an invalid value exits 2. A port occupied by a non-plugin program exits 43 and never kills other processes.
9. **Registers six MCP hosts**
   The installer detects and tries to register OpenCode / Codex / WorkBuddy / Pi / Loomy / Hermes, attempting each host that is present. Registration failures, partial success or even zero hosts never fail the install; failed hosts and warning log paths are listed. `-Uninstall` also cleans up per-host entries (only plugin-glm's own config entry and skill file).
10. **10-second takeover prompt on start**
    When a plugin-glm instance is already running, `start.bat` / `start.ps1` shows a 10-second prompt: press `1` to take over (identity check, standard stop of the old instance, start in the requested mode, including background-to-foreground), press `0` / no input / timeout to keep the existing instance and exit 0. Non-interactive runs and `-NoPrompt` keep the existing instance; `-takeover` takes over directly. Takeover failure returns non-zero and writes `output\start.log`, never killing non-plugin processes. The installer adds `-NoPause` for scripts.

## What was improved

- Stop/cancel sources are separated: user clicks stop, plugin's own close/navigate/delete actions, and agent-authorized cancellations are handled differently, avoiding wrong suspensions or endless waits.
- Session rebuilding is protected: only one rebuild per task at a time; 3 failures within 10 minutes open a 30-minute breaker; duplicate completion on the same task chain is rejected.
- Blank-page cleanup is protected: at least one page remains; occupied task pages, login pages, pages with messages and external-domain pages are never closed blindly.
- Drift detection is finer: thresholds for emptied pages after seeing this task's message, empty cid in the URL and missing first message reduce misjudgement.
- Tests and teardown: automated regression across 41 test files; every feature, branch, failure, recovery and cleanup path has sandbox coverage; sandboxes, temp files, test sessions and stray processes are cleaned after runs.

## What was removed or changed

- **Removed**: the old behaviour "deleted conversation = task failed, resubmit" is replaced by automatic rebuild-and-resume; the old "auto-regenerate until limit after user stop" behaviour is removed.
- **Changed**: cache lifetime 15 min → 24 h, written immediately on completion; blank tabs move from "wait for idle reclaim" to active sweeping; rename popup wait window 1.8 s → 3.6 s.
- **Unchanged**: 11 MCP tools, v0.5 protocol, `schemaVersion:2`, ALM v1.4 lifecycle manifest, default port 9030, Chrome debugging port 9024.

## Benefits compared with 0.11.5

| Scenario | 0.11.5 | 0.11.6-fixed-r1 |
|---|---|---|
| GLM conversation deleted | Task failed; resubmit needed | New conversation created; same task continues |
| User clicks stop | Auto-regenerated, could loop | Suspended for 24 h, resumable, no loop |
| Same request again | Cache valid for 15 min | Hits the 24-hour cache |
| Blank tabs | Left until idle reclaim | Swept at startup, on events and periodically; keeps at least one |
| Late rename popup | 1.8 s window could miss it | 3.6 s window and outer overlay shell cleaned |
| Install completion | Reported done once files were written | Self-check + deploy + file verification + service start test (then stopped, not left running) |
| Installing while an instance runs | Direct conflict exit | Choose keep (exit 44) or stop-and-install; CLI `-RunningProcess keep\|kill`, never kills non-plugin processes |
| Host configuration | OpenCode only | Detects and registers 6 hosts (opencode/codex/workbuddy/pi/loomy/hermes); failures are non-blocking with a warning log |
| Start/takeover | Blocked or forced `-takeover` | 10-second menu: 1 takes over; 0, no input or timeout keeps; non-interactive and `-NoPrompt` default to keep |
| Installation/upgrade | 0.11.5 installer (never released alone) | All installer capabilities shipped and accepted in this release |

## How to upgrade

1. Download and extract the `plugin-glm-0.11.6-fixed-r1` package (or use the public source tree).
2. Run `install.bat` / `install.ps1` (running it over an existing install keeps `config.json` and browser settings).
3. Restart your MCP host (e.g. OpenCode) and confirm the plugin version is `0.11.6-fixed-r1`; managed installs can use ALM upgrade/restart commands.

## Known limits and notes

- A rename popup that appears **later than 3.6 s** is treated as a user popup and is not auto-cleaned (planned for a later version).
- Blank spare pages may remain briefly inside the 15-second grace period; this is by design, not a failure.
- A few legacy cleanup branches still use global selectors (small impact, tracked for a later version).
- 0.11.5 was never accepted/released alone; its installer and rename work are all delivered in 0.11.6-fixed-r1.
- In real-page evidence, deleted-session rebuild, user-stop suspend/resume and `glm_cancel` pass; rename cleanup covers the main paths, with the over-window edge case noted above.

## Verification

- Full automated regression: all 41 test files pass (including 4 new scheduling/recovery files with 20 / 26 / 15 / 19 assertions, 23 scope-addendum assertions, and the new installer/takeover files `test-0.11.6-fixed-r1-install.mjs` 12 and `test-0.11.6-fixed-r1-flow.mjs` 36).
- Installer/rename suites: install resilience 36, rename refresh-verify 16, ALM detect/adopt 13 — all pass; new installer/takeover flow suite 36 (service start test, running-process keep/kill, ALM success/fallback/zero-host skip, non-blocking host registration, 10-second takeover default keep and explicit takeover).
- Managed instance: `/health` returns `version:"0.11.6-fixed-r1"`, `ready:true`, `scheduler:true`; SHA-256 of key source and managed files match.
- Review: two-batch plan plus GLM cross-review acceptance; zero blocking findings.

## Notes

- This is an unofficial open-source project, not affiliated with Zhipu / GLM / chatglm.cn; use is subject to chatglm.cn terms of service.
- The plugin runs locally and never stores your account password; keep chatglm.cn logged in inside the managed Chrome.
