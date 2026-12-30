# plugin-glm

把 chatglm.cn 网页版 **GLM-5.4 深度思考** 与千问 **Qwen** 网页版封装成本地 MCP 服务，供 OpenCode / Codex / WorkBuddy / Claude 等支持 MCP 的客户端做文件评审、方案裁决、复核和第二意见。

当前版本：`0.12.0` · [English](README.en.md)

> 0.12.0（更新重点）：Provider 解耦 + 千问 Qwen 接入 + Provider 唯一优先级与模型链降级。GLM 优先级 1、Qwen 优先级 2；Provider 内按模型链降级，全部失败/阻塞才切下一 Provider；图+文服务器阻塞默认先切 Provider 再要求 SVG；`memoryPolicy` 新默认 `fresh`（旧任务/旧配置 `sticky`）；缓存键按执行画像隔离并兼容 r2 旧缓存；默认不预热、一 Provider 一页池；`glm_ask/glm_review/glm_self_review` 新增可选 `provider/model/thinking/workMode/memoryPolicy/imageBlockPolicy` 参数；Qwen 真实页面实测 Qwen3.8-Flash 不支持思考研究（默认 thinking=off，qwen-快速 支持 on/off）。
>
> 0.11.6-fixed-r2（历史）：任务是“网页版 GLM 的自动代办”。这一版解决安装器结束闪退与提权拒绝问题，统一安装路径/行为，并保留 0.11.6 的调度恢复、挂起恢复、24h 缓存、空白页清理与安装器/接管能力：
> - **安装成功判定与服务可拉起性测试**：自检 + 部署 + 文件/版本/config 保留验证 + 临时启动→`/health`→标准停止→端口释放（测试后不常驻）；失败 `[ERROR] 安装失败` exit 8；结果结论先行（`[OK]`/`[ERROR]`/`[DEFERRED]`/`[DRY-RUN]`），失败附日志路径，干净成功不留安装日志，交互结束提示 `Press any key`（`-NoPause`/`-NonInteractive` 跳过）。
> - **运行中进程策略**：安装遇到本插件运行中实例时，交互 `[1] 保留现有进程，稍后安装`（默认，exit 44）/ `[2] 停止现有进程并立即安装`；CLI `-RunningProcess keep|kill`，非交互未传策略 exit 2，非本插件端口 exit 43 不杀他人进程。
> - **6 类宿主自动注册**：OpenCode / Codex / WorkBuddy / Pi / Loomy / Hermes，有几个尝试几个；失败或 0 宿主不阻断安装，列出 `r/h 成功`、失败原因与告警日志；`-Uninstall` 多宿主条目级清理。
> - **启动 10 秒接管菜单**：已有实例时 `start.bat`/`start.ps1` 提示按 `1` 接管（身份校验→标准停止→按当前模式启动→`/health`），按 `0`/不选/超时保留现有实例 exit 0；非交互或 `-NoPrompt` 默认保留；`-takeover` 直接接管；失败非 0 并写 `output\start.log`，不杀非本插件进程。
> - **ALM 可选托管**：可用且检测到宿主时委托 `memory mcp install --dir <包> --agents <宿主> --yes --force --json`；任意失败记录原因并回退独立部署，不阻断安装；0 宿主跳过 ALM。
> - **版本比较**：同基版本 `-fixed-rN` 高于正式版，`rN` 越大越新。
> - **会话被删也能接着跑**：GLM 会话被删或页面清空时，插件先做有界确认（3 次×700ms 采样，防瞬时空白误判），随后自动新建会话、把同一任务改绑过去重发继续（同一任务号、不重复计尝试次数；最多重建 2 次，超限自动挂起）。
> - **你点了“停止回答”不再瞎重试**：确认是用户停止就挂起保存（24 小时内可恢复），不再自动反复重发；agent 调 `glm_cancel` 仍然是彻底取消（终态）。
> - **结果缓存保留 24 小时**：同样的请求不重复跑，直接返回上次结果；完成即写缓存、过期自动清、坏缓存自动重建。
> - **空白网页自动清理**：启动即清、任务结束即清、每 15 秒巡检、源头不制造；清理 `chrome://newtab` 和无消息的 chatglm 空白页（至少留一页，保护正在用的页、登录页、有消息的页）。
> - 同时并入 0.11.5 的安装器 F1–F9（ALM 自带 node 候选、升级不清旧配置、可卸载、默认写好宿主配置）与改名刷新验证 R1–R4；改名弹窗清理更快更稳（3.6 秒等待、只清插件自己的遮罩、不碰用户弹窗）。
> - 对比 0.11.5 的好处：以前会话被删就失败、用户停止会反复重生成、缓存 15 分钟就过期、空白页残留；现在能自动恢复、挂起可续、24 小时命中缓存、空白页自动收掉。
> - 仍可能遇到：改名弹窗如果延迟超过 3.6 秒才出现，会被当作用户弹窗而不自动清理（留待下一版）；极少数 15 秒宽限期内的空白备用页会短暂保留（正常设计）。详见 `RELEASE-NOTES.md`。
>
> 0.11.4：调度漂移/浏览器状态/上传总时限/交付闭环硬化；默认不抢前台，仅数据可见（activeTaskPages/glm_status）；uploadTimeoutSec 默认600s；旧任务 TTL 清理；pageDrift/Chrome flapping/交付幂等。

> 0.11.3-fixed-r1：上传卡/SVG 图片卡与模型自动降级热修——残留旧卡基线隔离、`clearAll` 逐轮等待、图片卡取 `img[alt]` 合成文本；`self-held` 写预约 30 秒陈旧可接管；模型档位 GLM-5.4 深度 → GLM-5.3 极致 → GLM-5.3-Flash 极致，每档连续忙/错≥3 次自动降档、第三档再≥3 次暂停 5 分钟并通知委托方；`/health.activeTaskPages` 输出任务/页面/档位/暂停状态；upload 17/17、model-fallback 10/10、model-degrade-flow 9/9 通过；11 工具、v0.5 协议、`schemaVersion:2`、ALM v1.4 manifest 不变。

> 0.11.3：评审会话失效热修——`glm_review` canonical 评审会话已绑定但页面历史为空/失效时，发送前自动新建空白会话并归档旧 binding（审计 `review-session-auto-rotated`；失败拒绝发送）；有历史消息时等待渲染后再发；`retry-scheduled` 同状态日志去重；review-reuse 22/22、scheduler 134/134、monitor 三套、auto-recovery 16/16、window-control 36/36 通过；11 工具、v0.5 协议、`schemaVersion:2`、ALM v1.4 manifest 不变。

> 0.11.2：窗口管控 P0 热修——按 queued/running 任务的 agent/cid 保护会话页（含 all 复检，长回复等待不再被 idle 回收）；禁止“注销不关页”（草稿/恢复旧页保留登记，建页登记失败即关页并审计）；外部用户页（external/never/anchor）只读保留不计预算，插件外域页按空闲/超限回收关闭（默认先查可见/焦点）；上限按 CDP 目标窗口受管+孤儿页与登记表较大者校验（排除已登记 never/anchor、优先调用方 windowId），先释放空闲 spare 再排队；恢复只复用同 cid 插件可回收页（优先本 agent、其次无主）并回写归属；`reconcileTaskDelivery` 跳过 `running+retrying` 退避任务修复 page-lost 死循环（hardTimeoutSec>0 超期落 timeout 终态）。36 项测试（锁测试 28 项：released 独占 rename+wx 接管与过期 `.released-*` 清理）；含运行期调度器 tick 60s 节流任务过期收尾（心跳新鲜不误杀）、同内容 review 挂接去重、窗口池优先校准与单窗口整合；11 工具、v0.5 协议、`schemaVersion:2`、ALM v1.4 manifest 不变。

> 0.11.1：Done/改名可靠性修复——任务 Done 只应用一次（`doneAppliedAt/doneApplyResult`，旧任务/会话移走/无 cid 自动跳过）；`glm_mark_done`/`claimAndApplyDone` 绑定 `expectedCid`，`markAgentDone` 校验 cid 与 `createdBy=mcp`，不误改新会话/外部会话；改名严格校验选中行、cid 与弹窗初始标题并回读保存结果，所有失败出口关闭弹窗、失败留痕；重名加唯一后缀，失败进入 `titleRepair` 由巡检同 cid 退避修复（用户改标题/会话移走/超限放弃）。11 工具、v0.5 协议与 `schemaVersion:2` 不变。

> 0.11.0：ALM `alm-mcp-v1` v1.4 合规（`native`/`B` pause-resume）：manifest v1.4（`node` 直接 lifecycle、入口真实 sha256、`identity.mode:"nonce"`、`queue.persistence output/queue.json`、最小权限 `network.loopback`+`fs.plugin_root`、11 工具能力清单）；端口以 `mcp-plugin.json` 为权威（默认 9030，ALM 沙箱可随机回环端口，`config.json` 冲突 fail-closed exit 2）；配置驱动 production/isolated（isolated 零副作用：不启 Chrome/后台循环/子进程/外部 HTTP，`tools/call` 返回 `-32000 isolated-mode`）；`/health` 增 `plugin/version/pid/port/root/mode/state/paused`（有 `ALM_MCP_NONCE` 时返回 `nonceHash`）；`POST /__glm/control` + `output/control.token` 支持 pause/resume/stop（暂停期 `tools/call` 返回 `-32000 paused-by-user`、`output/queue.json` 完整队列快照、`output/lifecycle-state.json` 持久化、pid/端口不变、resume 恢复缺失 queued/retrying 不重发 running/已发送；stop 清理 run.json/control.token 保留 lifecycle-state/queue）。11 工具、v0.5 协议与 `schemaVersion:2` 不变。

> 0.10.1：协同协议 v0.5 双签生效（plugin-glm 0.10.1 联调合约）——调度器/任务生命周期 P0：`answer-stopped`/`reply-timeout`/队列与页面超时不再判死，`glm_cancel`/`glm_decide_duplicate`，重复任务默认只复用同键 done 结果（`reused:true,reusedTaskId,candidates[]`）或挂接进行中任务，优先级 aging/防饥饿与租约接管，诊断快照 `output/diagnostics`（脱敏、≤20MiB/每任务≤5/单文件≤256KiB），`/health.scheduler` 追加指标与 `logBytes.diagnostics`；安装器写入前 8 项只读自检 fail-closed（退出码新增 7/8，43 区分 `legacy-plugin-running/port-occupied/instance-running`，端口取 target config 的 `mcpHost/mcpPort`）、`-SelfCheckOnly`、交互六项菜单、`MANIFEST.sha256` 随包；**Chrome profile 配置升级不清空、全部复用**（既有 `config.json` 的 `chromeProfileDir/chromePath/cdpPort/chromeLauncher/openChromeScript` 与 `output/profile.json` 原样保留；兼容旧字段别名与 launcher-state 兜底）。详见 [CHANGELOG.md](CHANGELOG.md)。

> 0.9.0：与 `agent-local-memory`（ALM）协同协议 v0.4（plugin-glm 侧配合项已实现，ALM 1.5.13 联调验收待完成）——`install.ps1 -Managed/-DataDir` 受管/预置安装（独立安装探测 ALM ≥1.5.13 与 `mcp capabilities` 后委托，否则空壳预置 `.preseed.json`）、随包 `mcp-plugin.json`、`/health` 返回 `plugin/ready/scheduler/logBytes`、非交互 `stop.bat`、`AGENT_MEMORY_NODE` 节点注入、`output` 日志轮转与脱敏、由 ALM 宿主托管启动（OpenCode 经 ALM 写入的 `mcp["plugin-glm"]` 远程入口调用）。详见 [CHANGELOG.md](CHANGELOG.md)。

> 非官方开源项目，与智谱 / GLM / chatglm.cn 无关联。使用需遵守 chatglm.cn 的服务条款。
> **0.10.2（安全/边界修复）**：修复复用会话页 `userMsgBaseline>0` 被误判“已发送”→ 上传失败任务被 `resume-uncertain` 死锁的 P0（baseline 不再作为发送证据，仅认 cid/已发送阶段/`conversationUserCount>baseline`/`sendSubmitAt|sendBinding`）；新增失败整改知识库与受理前预检（`invalid-files` detail `platform-waf-blocked: …` + `rectification`，不创建任务不上传）；明确**委托方只有调用/委托权、没有调试权**（不得读插件目录/跑内部脚本/操作 Chrome/拆大量 probe 调试）。

## 委托方权限边界与失败整改知识库（0.10.2 起）

- **只可调用与委托**：委托方（agent）只可调用插件 MCP 业务工具（提交 `glm_ask`/`glm_review`/`glm_self_review`、查询 `glm_status`/`glm_sessions`、等待 `glm_wait`、用户授权的 `glm_cancel`/`glm_decide_duplicate`）。**无调试权**：不得读取或修改插件目录源码、配置、日志、`tasks.json`、缓存；不得执行插件目录任何脚本（含 `scripts/scheduler.mjs`、`run-tests.mjs`、`smoke.mjs`、`ensure-page.mjs`、`start.bat`/`stop.bat`）；不得操作 Chrome/CDP；不得把失败任务拆成大量 probe 小任务“调试插件”。
- **插件识别失败并给整改资料库（含下一步闭环）**：附件/平台失败由插件识别后返回结构化 `rectification`（`kbId`、`errorCode/errorCodeAtRuntime`、`compliantRewrites` 合规改法示例、`nextSteps` 按序闭环、原因/标准/复验，自包含）或 `nextAction`。预检命中时直接返回 `ok:false,accepted:false,errorCode:"invalid-files",reasonCode:"platform-waf-blocked",detail:"platform-waf-blocked: …",rectification:{…}`，**不创建任务、不上传、不重试**。已知条目：`upload-waf-chr-concat`（GLM 上传接口前置 Aliyun WAF 对内容中“两个 chr 调用直接用半角加号相连”返回 HTTP 405；合规改法：把逐字符拼接引号的表达式改为直接字符字面量 `s.strip("\"'")` 或常量 `_QUOTE_CHARS = "\"'"`，或改写为描述性文本；禁止插入空串/拆分 chr/编码混淆绕过；重算 sha256；下一步：核对错误码与行号→合规改写→重算清单→重新委托→看到 `upload.done=total → waiting-answer → done` 非空即闭环；仍 405 走 `platform-waf-generic` 人工核查并反馈维护者补规则）。上传适配器捕获 `chat_upload` HTTP 405 时阻塞为 `platform-waf-blocked`（不自动重试）。完整资料库 `docs/知识库-失败整改.md` 为维护者/用户可读（WAF 安全版），委托方直接使用响应内 `rectification`。
- **插件自治与配额**：页面/Chrome/上传流水线/调度/重试/自愈、日志轮转（≤20MiB）、诊断（每任务≤5/目录≤20MiB）、临时/缓存清理均由插件负责；委托方只按 `glm_wait`/`glm_status` 获取状态与结果。内部调度器 CLI 强制需要 `--maintainer`（无参数 `maintainer-only` exit 9），委托方禁止直接运行或调试；0.10.2 的 Rust 调度核心承担多线程预检/调度计划并在无 native 时自动回退 JS。

## 特性

- 9 个 MCP 工具：`glm_status`、`glm_wait`、`glm_ask`、`glm_review`、`glm_new_chat`、`glm_sessions`、`glm_bind_session`、`glm_mark_done`、`glm_self_review`
- 单一本地服务：MCP `http://127.0.0.1:9030/mcp`
- 专用 Chrome：CDP 9024，复用你已登录的 chatglm.cn 会话
- 会话复用：`glm_ask` 按 agent 复用；`glm_review` / `glm_self_review` 按项目+版本固定复用
- 文件评审：把本地文件作为附件上传到你当前登录的 chatglm.cn 会话，不额外发送到其他服务器
- 本地运行，不保存账号密码

## 环境要求

- Windows 10/11
- Node.js 18+
- Chrome（用户级安装即可）
- 可登录 chatglm.cn 的账号
- PowerShell 5.1+ 或 PowerShell 7

## 安装

```bat
git clone <仓库地址> plugin-glm
cd plugin-glm
install.bat
```

也可以直接运行：

```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

安装脚本会从 `config.example.json` 创建 `config.json`（如果不存在），并提示登录 / 写入 MCP 配置。

## 启动（用户/维护者操作；agent 不执行，只调用 MCP 工具）

```bat
scripts\start.bat -visible    :: 首次登录 / 查看页面状态
scripts\start.bat -mcp-bg     :: 后台启动 MCP 服务
scripts\start.bat -hidden     :: 隐藏宿主启动
scripts\start.bat -stop       :: 停止服务并按实现回收标签页
```

MCP 地址：`http://127.0.0.1:9030/mcp`

## 单实例启动与接管

- 无参数双击 `start.bat` 始终打开引导菜单；仅后台 `mcp-bg` 服务运行时也打开，并提示选择 1/2 会接管后台 MCP。
- 已有可见/隐藏宿主时，重复运行启动类 bat 不会多开菜单/状态/hidden 窗口：直接退出 0。
- 仅后台 `scripts\start.bat -mcp-bg` 服务运行时，人工菜单选 1/2 或 `-mcp` / `-visible` / `-hidden` 会**强制接管**：停止旧后台 MCP，由本次人工实例拥有（在途任务中断并提示）。
- 已有宿主时再次启动会被拦；需要替换请显式 `-takeover`；`install.bat` 在活动时拒绝执行（先 stop）。
- MCP 客户端入口 `scripts/start-mcp.bat`、`scripts/glm-mcp.mjs` 不走闸门，不会被切断。

## 委托任务与页面状态（0.12.0）

- agent 只调用 MCP 工具提交/查询/等待；插件自动拉起 Chrome、建页/恢复页、激活、监控与交付；agent 不执行 `ensure-page.mjs`/`start.bat`，不手动操作 Chrome。
- 空闲回收后 `glm_status` 返回 `pageReady:false`、`pageState:idle-reclaimed/no-page`、`loginState:no-page`、`nextAction:submit-task`，只读不建页；直接提交 `glm_ask`/`glm_review` 即可。
- 仅后台 `mcp-bg` 运行或页面缺失时，用户/维护者人工 `start.bat -visible`/菜单仍可拉起；agent 只提交 MCP 任务。任务执行中页面受 in-flight 保护，空闲 watchdog 不关任务页；页面丢失/漂移自动重开原会话并按原基线恢复等待（最多 2 次恢复，不重发）。
- 异步任务请用 `glm_wait(taskId)` 取结果（done 自动 delivered；缓存回退也标记缓存 delivered）；`glm_status(taskId)` 仅只读查询（缓存回退不写交付状态）。

## Chrome Profile

- 新环境默认：`%USERPROFILE%\chrome-profile`
- 自定义并持久保存：

```bat
scripts\start.bat -profile "<profile-dir>"
```

- 之后每次启动都会按保存的 profile 执行；只有内部 `--cli` / `-ProfileOverride` 是临时覆盖。
- 不要提交 `config.json`、`output/` 或自己的 Chrome profile。

## MCP 客户端配置（示例）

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

不同客户端字段名可能不同；`install.bat` 可写入 OpenCode 配置，其他客户端请按其 MCP 配置格式填写。

## 常用工具

| 工具 | 用途 |
|---|---|
| `glm_status` | 查询登录 / 模型 / 会话状态 |
| `glm_ask` | 文字提问 / 第二意见 |
| `glm_review` | 上传文件并按 `instruction` 评审 |
| `glm_self_review` | 插件自评审（固定独立会话） |
| `glm_new_chat` | 显式开始新话题 |
| `glm_sessions` | 查看会话绑定 |
| `glm_bind_session` | 绑定已有会话 |
| `glm_mark_done` | 标记会话 Done |
| `glm_wait` | 等待异步任务完成 |

更详细说明见 [docs/USAGE.md](docs/USAGE.md)。

## 测试

```bat
npm test
```

## 安全与隐私

- 本工具通过你本机已登录的 Chrome 操作 chatglm.cn；文件内容只上传到该会话。
- 不要把 `config.json`、`output/`、Chrome profile、账号密码或访问令牌提交到仓库。
- 使用前请确认你所在组织/场景允许将相关内容发送到 chatglm.cn。

## 免责声明

本项目为非官方开源项目，与智谱 / GLM / chatglm.cn 无关联。网页自动化可能因站点改版而失效，使用风险自负；请遵守 chatglm.cn 的使用条款。

## License

MIT，见 [LICENSE](LICENSE)。
