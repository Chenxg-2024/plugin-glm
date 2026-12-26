# plugin-glm 0.11.6 Release Notes (plain language)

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

## What was improved

- Stop/cancel sources are separated: user clicks stop, plugin's own close/navigate/delete actions, and agent-authorized cancellations are handled differently, avoiding wrong suspensions or endless waits.
- Session rebuilding is protected: only one rebuild per task at a time; 3 failures within 10 minutes open a 30-minute breaker; duplicate completion on the same task chain is rejected.
- Blank-page cleanup is protected: at least one page remains; occupied task pages, login pages, pages with messages and external-domain pages are never closed blindly.
- Drift detection is finer: thresholds for emptied pages after seeing this task's message, empty cid in the URL and missing first message reduce misjudgement.
- Tests and teardown: automated regression across 39 test files; every feature, branch, failure, recovery and cleanup path has sandbox coverage; sandboxes, temp files, test sessions and stray processes are cleaned after runs.

## What was removed or changed

- **Removed**: the old behaviour "deleted conversation = task failed, resubmit" is replaced by automatic rebuild-and-resume; the old "auto-regenerate until limit after user stop" behaviour is removed.
- **Changed**: cache lifetime 15 min → 24 h, written immediately on completion; blank tabs move from "wait for idle reclaim" to active sweeping; rename popup wait window 1.8 s → 3.6 s.
- **Unchanged**: 11 MCP tools, v0.5 protocol, `schemaVersion:2`, ALM v1.4 lifecycle manifest, default port 9030, Chrome debugging port 9024.

## Benefits compared with 0.11.5

| Scenario | 0.11.5 | 0.11.6 |
|---|---|---|
| GLM conversation deleted | Task failed; resubmit needed | New conversation created; same task continues |
| User clicks stop | Auto-regenerated, could loop | Suspended for 24 h, resumable, no loop |
| Same request again | Cache valid for 15 min | Hits the 24-hour cache |
| Blank tabs | Left until idle reclaim | Swept at startup, on events and periodically; keeps at least one |
| Late rename popup | 1.8 s window could miss it | 3.6 s window and outer overlay shell cleaned |
| Installation/upgrade | 0.11.5 installer (never released alone) | All installer capabilities shipped and accepted in this release |

## How to upgrade

1. Download and extract the `plugin-glm-0.11.6` package (or use the public source tree).
2. Run `install.bat` / `install.ps1` (running it over an existing install keeps `config.json` and browser settings).
3. Restart your MCP host (e.g. OpenCode) and confirm the plugin version is `0.11.6`; managed installs can use ALM upgrade/restart commands.

## Known limits and notes

- A rename popup that appears **later than 3.6 s** is treated as a user popup and is not auto-cleaned (planned for a later version).
- Blank spare pages may remain briefly inside the 15-second grace period; this is by design, not a failure.
- A few legacy cleanup branches still use global selectors (small impact, tracked for a later version).
- 0.11.5 was never accepted/released alone; its installer and rename work are all delivered in 0.11.6.
- In real-page evidence, deleted-session rebuild, user-stop suspend/resume and `glm_cancel` pass; rename cleanup covers the main paths, with the over-window edge case noted above.

## Verification

- Full automated regression: all 39 test files pass (including 4 new 0.11.6 files with 20 / 26 / 15 / 19 assertions, plus 23 scope-addendum assertions).
- Installer/rename suites: install resilience 30, rename refresh-verify 16, ALM detect/adopt 12 — all pass.
- Managed instance: `/health` returns `version:"0.11.6"`, `ready:true`, `scheduler:true`; SHA-256 of key source and managed files match.
- Review: two-batch plan plus GLM cross-review acceptance; zero blocking findings.

## Notes

- This is an unofficial open-source project, not affiliated with Zhipu / GLM / chatglm.cn; use is subject to chatglm.cn terms of service.
- The plugin runs locally and never stores your account password; keep chatglm.cn logged in inside the managed Chrome.
