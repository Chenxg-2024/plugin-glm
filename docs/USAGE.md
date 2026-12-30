# 使用说明

本文档适用于 `plugin-glm 0.12.0`。English: [USAGE.en.md](USAGE.en.md)。

> 0.12.0：Provider 解耦与千问 Qwen 接入。GLM 优先级 1、Qwen 优先级 2，Provider 内模型链降级，全部失败/阻塞才切下一 Provider；图+文服务器阻塞默认先切 Provider，全部阻塞返回 SVG 委托（`RENDER_SVG_REDELEGATE`）；`memoryPolicy` 新默认 `fresh`（旧任务 `sticky`）；MCP 工具新增可选 `provider/model/thinking/workMode/memoryPolicy/imageBlockPolicy` 参数；Qwen 支持 `qwen-3.8-flash`/`qwen-快速`、思考研究、对话/千问go（实测 Qwen3.8-Flash 不支持思考研究，默认 thinking=off）；详见 README 与 `RELEASE-NOTES.md`。
>
> 0.11.6-fixed-r2（历史）：安装器结束后停留显示结论且不再因提权拒绝独立安装；普通/提权会话统一目标路径与安装行为。同时包含 0.11.6-fixed-r1 的会话重建续跑、停止挂起 24h、结果缓存 24h、空白页自动清理、改名弹窗清理，以及 0.11.5 安装器 F1–F9 与改名刷新验证 R1–R4；`-Uninstall` 可卸载并恢复宿主项；详情见 README 与 `RELEASE-NOTES.md`。
>
> 0.11.4：调度器漂移审计/浏览器状态可见性/上传总时限/旧任务 TTL 与交付闭环硬化（默认不抢前台；uploadTimeoutSec=600s 可配 30–1800）。

> 0.11.3-fixed-r1：上传卡/SVG 图片卡与模型自动降级热修（残留旧卡基线隔离、`clearAll` 逐轮等待、图片卡取 `img[alt]`；`self-held` 写预约 30 秒陈旧可接管；模型 GLM-5.4 深度 → GLM-5.3 极致 → GLM-5.3-Flash 极致，每档连续忙/错≥3 次自动降档，第三档再≥3 次暂停 5 分钟并通知委托方；`/health.activeTaskPages` 暴露任务/页面/档位/暂停状态）；其余能力同 0.11.3。

> 0.11.3：评审会话失效热修（发送前自动检测 canonical `plugin-review-*` 空/失效会话并自动换新+归档旧 binding；有历史消息等待渲染；`retry-scheduled` 日志去重）；其余能力同 0.11.2。

> 0.11.2：窗口管控 P0 热修（按 queued/running 任务 agent/cid 保护会话页、禁止注销不关页、外部用户页只读保留不计预算/插件外域页按回收关闭并先查可见焦点、建页按目标窗口 CDP 受管+孤儿页与登记表较大者校验上限、恢复只复用同 cid 插件可回收页并回写归属、`reconcileTaskDelivery` 跳过 `running+retrying` 退避任务修复 page-lost 死循环、hardTimeoutSec>0 超期落 timeout 终态；任务过期收尾 running/queued 60 分钟、recover-wait 30 分钟、blocked 24 小时自动 timeout+审计，同 agent review 未终态挂接复用防重影；插件窗口单窗口整合、不碰用户窗口；锁文件 released 标记复用）；11 工具、v0.5 协议、`schemaVersion:2`、ALM v1.4 manifest 不变。

> 0.11.1：Done/改名可靠性修复（Done 只应用一次并绑定目标 cid、改名校验选中行/初始标题/保存回读、失败关闭弹窗并自动修复、重名加唯一后缀、用户改标题/会话移走不覆盖）；其余能力沿用 0.11.0：ALM v1.4 `native`/`B` lifecycle（`node` 直接 start/stop/pause/resume、`identity.mode:"nonce"`、`output/queue.json` 完整队列快照与 `output/lifecycle-state.json`）；端口以 `mcp-plugin.json` 为权威（config 冲突 fail-closed exit 2）；隔离沙箱零副作用（不启 Chrome/后台循环/子进程/外部 HTTP，`tools/call` 返回 `-32000 isolated-mode`）；`/health` 增 `plugin/version/pid/port/root/mode/state/paused` 与 `nonceHash`；安装/升级/回滚仍由 ALM 或用户本人执行。
> 0.10.1：可由 `agent-local-memory`（ALM）受管安装/托管启动，也支持无 ALM 时预置；`install.ps1 -Managed/-DryRun/-DataDir/-SelfCheckOnly`、写入前 8 项只读自检（退出码 7/8/43 适用路径）、`/health` 新指标与 `logBytes.diagnostics`、`MANIFEST.sha256`、任务可恢复状态与重复任务决策。**升级不清空既有 Chrome profile 配置**（`config.json`/`output/profile.json` 原样复用）。
> 0.9.0：可由 `agent-local-memory`（ALM）受管安装/托管启动，也支持无 ALM 时预置到 `%USERPROFILE%\.agent-memory\mcp-plugins\plugin-glm`；`install.ps1 -Managed/-DryRun/-DataDir`、`/health` 身份/调度字段、`stop.bat` 非交互幂等。

## 0. 委托方权限与失败整改（0.10.2 起，必须遵守）

- **只可调用/委托，没有调试权**：只使用 MCP 业务工具；不得读取或修改插件目录源码、配置、日志、`tasks.json`、缓存；不得运行插件目录任何脚本（`scheduler.mjs`、`run-tests.mjs`、`ensure-page.mjs`、`start.bat`/`stop.bat` 等）；不得手动操作 Chrome/CDP；不得用拆大量 probe 小任务的方式调试插件。
- **失败先查 `rectification` 资料库并按 `nextSteps` 闭环**：插件返回结构化 `rectification`（`kbId`/`errorCode`/`compliantRewrites` 合规改法/`nextSteps` 按序闭环/原因/标准/复验，自包含）或 `nextAction`；例如 `invalid-files` + `reasonCode:"platform-waf-blocked"` + detail `platform-waf-blocked: …` 表示附件内容命中 GLM 上传前置 WAF（`upload-waf-chr-concat`：两个 chr 调用直接用半角加号相连会 HTTP 405），按 `compliantRewrites` 改为直接字符字面量/常量（如 `s.strip("\"'")`）或描述性文本、重算 sha256、重新委托；**不要插入空串/拆分 chr/编码混淆绕过，不要改名/换大小/拆批/反复重试**。上传适配器捕获 `chat_upload` HTTP 405 时会阻塞为 `platform-waf-blocked`（不自动重试），无已知规则命中时返回 `platform-waf-generic` 人工核查指引。委托方把 `errorCode + compliantRewrites + nextSteps` 转交材料提供方/用户；`docs/知识库-失败整改.md` 仅维护者/用户可读（WAF 安全版），委托方无需读取插件目录。
- **插件自治**：Chrome/页面/上传/调度/重试/自愈与日志（≤20MiB）、诊断（每任务≤5/目录≤20MiB）、临时/缓存清理均由插件负责；委托方只用 `glm_wait`/`glm_status` 等待或查询。

## 1. 安装

1. 安装 Node.js 18+、Chrome，并登录 chatglm.cn。
2. 克隆/下载本仓库后，在仓库根目录运行：

```bat
install.bat
```

或：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

3. 按提示选择是否安装 OpenCode skill、是否写入 MCP 配置、是否修改 Chrome profile。
4. 首次使用（用户本人操作）运行 `scripts\start.bat -visible`，在打开的 Chrome 中登录 chatglm.cn。
5. 启动 MCP：

```bat
scripts\start.bat -mcp-bg
```

MCP 地址固定为 `http://127.0.0.1:9030/mcp`。

- 安装成功 = 自检通过 + 部署到 ALM 规定位置 + 文件/版本/config 保留验证通过 + 服务可拉起性测试通过（临时启动→`/health`→标准停止→端口释放，测试后不常驻）；失败 exit 8，结果结论先行（`[OK]`/`[ERROR]`/`[DEFERRED]`/`[DRY-RUN]`），交互终端默认结尾提示 `Press any key`（`-NoPause`/`-NonInteractive` 跳过）。
- 自动注册 6 类宿主（OpenCode / Codex / WorkBuddy / Pi / Loomy / Hermes），失败不阻断安装并保留告警日志；`-Uninstall` 做多宿主条目级清理并保留 `config.json`/`output/`。

## 1.1 单实例与接管

- 无参数双击 `start.bat` 始终打开引导菜单；仅后台 `mcp-bg` 服务运行时也打开，并提示选择 1/2 会接管后台 MCP。
- 已有本插件实例时，`start.ps1`（含 `-visible`/`-hidden`/`-mcp`/`-mcp-bg`）显示 10 秒接管菜单：按 `1` 接管（校验身份、标准停止旧实例、按当前模式启动并过 `/health`，支持后台 `mcp-bg`→前台 `visible`），按 `0`/不选/超时保留现有实例并退出 0。
- 非交互终端或 `-NoPrompt` 默认保留现有实例（exit 0）；需要直接替换时用 `-takeover`（如 `start.bat -visible -takeover`、`start.bat -mcp-bg -takeover`）。
- 接管失败返回非 0（exit 7）并写 `output\start.log`，不会强杀非本插件进程；`install.bat` 活动期拒绝（exit 2）；`start-mcp.bat` 客户端入口豁免。
- 安装器遇到运行中实例：交互终端 `[1] 保留现有进程，稍后安装`（默认，exit 44）/ `[2] 停止现有进程并立即安装`；非交互用 `-RunningProcess keep|kill`。

## 1.2 委托任务与页面状态（v8）

- agent 只调用 MCP 工具；插件负责拉起 Chrome、建页/恢复页、激活、监控、恢复与交付。不要执行 `ensure-page.mjs` 或 `start.bat` 操作页面。
- `glm_status` 无页时返回 `pageReady:false`、`pageState:idle-reclaimed|no-page`、`loginState:no-page`、`nextAction:submit-task`，只读不建页；直接提交 `glm_ask`/`glm_review` 即可。
- 异步任务用 `glm_wait(taskId)` 取结果（done 自动 delivered）；任务记录缺失时回退结果缓存。任务页在 in-flight 期间不被 idle watchdog 关闭；页面丢失/漂移自动重开原会话续等，不重发。

## 2. Chrome Profile

- 默认：`%USERPROFILE%\chrome-profile`。
- 自定义并持久保存：

```bat
scripts\start.bat -profile "<profile-dir>"
```

该命令会把目录写入 `output/profile.json`，之后每次启动按它执行。`--cli` / `-ProfileOverride` 仅用于内部临时覆盖。
也可以运行 `scripts\start.bat -profile status` 查看当前解析来源。

## 3. MCP 客户端

在支持 HTTP/remote MCP 的客户端中添加：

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

不同客户端字段可能不同，请按客户端文档调整。`install.bat` 可写入 OpenCode MCP 配置。

## 4. 工具与调用

| 工具 | 说明 |
|---|---|
| `glm_status` | 只读查询登录、模型、当前会话/任务 |
| `glm_ask` | 向当前 agent 会话提问；同 agent 复用会话 |
| `glm_review` | 上传本地文件并评审；固定 `plugin-review-<项目>-<版本>` 会话 |
| `glm_self_review` | 插件自评审；固定 `plugin-self-review-*` 会话 |
| `glm_new_chat` | 显式换话题；需要 `reason` 与 `task` |
| `glm_sessions` | 查看会话绑定 |
| `glm_bind_session` | 绑定已有会话 |
| `glm_mark_done` | 标记当前会话 Done |
| `glm_wait` | 等待异步任务完成 |

调用示例：

```json
{
  "name": "glm_review",
  "arguments": {
    "agentId": "reviewer",
    "version": "0.8.10",
    "files": ["README.md"],
    "instruction": "请检查安装步骤是否完整。",
    "async": true
  }
}
```

## 5. 会话与命名

- `glm_ask` 按 `agentId`、项目、版本、batch 复用会话；不同业务 agent 不共享。
- `glm_review` 固定 `plugin-review-<项目hash6>-<版本hash4>`，调用方 `agentId` 只记入 `requestedAgentId`。
- `glm_self_review` 固定 `plugin-self-review-*`。
- 新会话在首条消息后按 `M-xxxx <版本> <摘要> <MMDD>` 改名（总长 ≤30）；Done 会话标题以 `Done-` 开头。
- 不要每轮换 agentId/重复新开会话。

## 6. 测试

```bat
npm test
```

可选离线回归：

```bat
node scripts\test-0.8.9-core.mjs
node scripts\test-0.8.10-startup.mjs
```

`test-0.8.10-security-http.mjs` 需要本地 MCP 服务运行（`http://127.0.0.1:9030`）。

## 7. 常见问题

- **Chrome/CDP 未启动**（用户/维护者处理；agent 不执行，直接调用 `glm_ask` 由插件拉起）：运行 `scripts\start.bat -visible`；不要占用 9024 端口。
- **未登录**（用户本人操作）：在 `scripts\start.bat -visible` 打开的专用 profile Chrome 中登录 chatglm.cn。
- **profile 改错**：运行 `scripts\start.bat -profile status` 查看解析；用 `scripts\start.bat -profile "<dir>"` 重新保存。
- **MCP 端口被占用**：MCP 固定 9030，请先停止旧服务再启动。

## 8. 安全与隐私

- 不要把 `config.json`、`output/`、Chrome profile、账号密码或访问令牌提交到仓库。
- 本工具只通过本机 Chrome 操作 chatglm.cn；文件内容上传到当前登录的 chatglm.cn 会话。
- 请遵守 chatglm.cn 的服务条款以及你所在组织的合规要求。
