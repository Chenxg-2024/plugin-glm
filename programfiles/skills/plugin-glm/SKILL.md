---
name: plugin-glm
description: 调用网页版 GLM-5.4 深度思考与千问 Qwen 做裁决、审核、审评、复核或第二意见，节省 API 费用。当用户要求审核/复核文件（xlsx、docx、pdf、txt、md、csv）、请另一个模型裁决、给方案挑错、对照标准打分，或提到 GLM、千问、Qwen、chatglm、qianwen、智谱、网页版模型、省费用时使用。服务为单一 HTTP MCP（127.0.0.1:9030）；0.12.0 双 Provider 调度（GLM 优先级 1、Qwen 优先级 2，模型链降级、图片阻塞策略、memoryPolicy）；glm_ask 按项目+版本+batch+agent 复用，glm_review 固定 plugin-review-<项目>-<版本>（调用方 agentId 只记 requestedAgentId），glm_self_review 固定 plugin-self-review-*；不同版本不混用；用户既有会话默认只读。
---

# plugin-glm（0.12.0）

> 0.12.0（Provider 解耦 + 千问 Qwen 接入 + Provider 唯一优先级与模型链降级，2026-12-30）：调度策略与 Provider 机制分离（`providerConfig`/执行计划/调度状态机/epoch+attemptId fencing）；GLM 仍为优先级 1、Qwen 为优先级 2，Provider 内按模型链降级，全部失败/阻塞才切下一 Provider；Qwen 真实页面适配（`www.qianwen.com`、`qwen-3.8-flash`/`qwen-快速`、思考研究开关、对话/千问go、登录检测；实测 Qwen3.8-Flash 不支持思考研究，默认 thinking=off，qwen-快速 支持 on/off）；图+文服务器阻塞 `IMAGE_BLOCKED` 默认 `switch_then_svg`，全阻塞挂起 `RENDER_SVG_REDELEGATE` 并要求 SVG；`memoryPolicy fresh|sticky`（旧任务迁移 sticky、新默认 fresh）；缓存键加执行画像并兼容 r2 旧缓存；资源默认不预热、一 Provider 一页池；MCP 工具新增可选 `provider/model/thinking/workMode/memoryPolicy/imageBlockPolicy` 参数；六测试 93 断言 + 全量 47 文件 ALL PASS + 真实 Qwen 页面验证留档。
>
> 0.11.6-fixed-r2（安装器修复，2026-12-29）：安装器不再闪退或拒绝提权安装；菜单结束后停留显示 `[OK]/[ERROR]`，普通/提权会话统一目标路径与安装行为。
>
> 0.11.6-fixed-r1（调度恢复 v2，2026-12-26）：① 会话丢失不再判 failed：复核确认 `conversation-deleted` → 自动新建任务会话、改绑 agent（同 taskId/chainId、不改 attempt、重置基线）、重发继续；先收割（旧会话有完整答案→done 写缓存）/软恢复；上限 `rebindMax=2` 超限 `suspended(rebind-exhausted)`；建页失败 `suspended(session-create-failed)`；退避+熔断（10min 失败≥3→30min `blocked(blocked_rebuild_breaker)` 半开回队/释放）；② 新增非终态 `suspended`（24h 到期 `timeout(suspended-expired)`）：agent 调 `glm_cancel`→canceled 终态；用户停止/取消→suspended(user-cancel)；调度暂停不派发状态不变（无 user-pause）；`glm_wait` 挂起摘要不干等、`glm_wait({resume:true})` 恢复；同 `agent+kind+requestHash` 再发起自动关联恢复（force/new 跳过；缓存优先并 supersede 挂起）；`selfActionLog`（5min 关页/导航/删除记录）+ `resolveStopDecision` 来源矩阵；③ 结果缓存 24h（`taskResultCacheSec=86400`、完成即写、`findResultByRequestHash` 命中 cached:true、同结果回填不续期、`cleanupExpired` 三触发、损坏改名重建、不设 LRU）；④ 空白页消灭（`blank-tab-sweep.mjs`：启动/事件 0s/15s 周期/源头；keepAtLeastOneTab、保护占用/登录/有消息/外部页、ghost 注销、同 cid 去重）；⑤ A22 改名清理修订（点击前快照、点后新遮罩 data-glm-owned、清理=存在带标记节点、抛错兜底、不碰用户弹窗、不自 reload）。测试：test-0.11.6-fixed-r1-* 四文件 80 断言（20/26/15/19）+ scope-addendum 23 断言；此前 0.11.5 的“conversation-deleted 失败不重发”口径已被 0.11.6-fixed-r1 取代。

> 0.11.5：安装容错 F1–F9（ALM 自带 node 候选/委托失败分类回退/旧装就地升级防降级/默认写宿主 opencode.json+技能+PowerShell 文本兜底/合规自检/`-Uninstall`）+ 改名刷新验证 R1–R4（pending refresh-verify、verifyRenameAfterRefresh、灰色按钮有界重试、pending-verification 落盘、unverified 退避）+ 删除会话应变（conversation-deleted）+ 灰屏自动刷新。
>
> 0.11.4：调度漂移/浏览器状态/上传总时限/交付闭环硬化；默认不抢前台，仅数据可见；uploadTimeoutSec 默认600s；旧任务 TTL 清理；activeTaskPages 增漂移/心跳/会话链接；模型忙降级与既有上传热修保留。
>
> 0.11.4 补丁（2026-12-26）：① **用户手动删除会话**：等待中页面回落到空白/首页且重开原会话仍落空白 → 判定原会话已被删除 → 任务按 `conversation-deleted` 确定失败（停止 `recover-wait`，**不重发**，不再要求人工取回原会话）；需要结果时重新提交任务（将新建会话）。② **整页灰屏**：改名弹窗/遮罩卡住（如 `no-rename-input` 后残留）→ 先尝试 Esc/关闭/取消，清不掉则自动刷新页面清除；人工刷新页面同样可解。③ 判定/停手由调度器完成，调用方**不要**自行操作 Chrome/页面或拆 probe 调试。

> 0.11.3-fixed-r1：上传卡/SVG 图片卡 + 模型自动降级热修。`upload-pipeline.mjs`/`glm-page.mjs` 用 `markBaseline/readFreshCards` 隔离残留旧卡、`clearAll` 逐轮等待，图片卡（`is-image-card`、`innerText` 空）取 `img[alt]` 合成卡片文本；`agent-sessions.mjs` 同 agent 残留写预约 30 秒陈旧可接管。模型档位 `GLM-5.4 深度 → GLM-5.3 极致 → GLM-5.3-Flash 极致`：每档连续忙/错≥3 次自动降档，第三档再≥3 次 → `blocked_model/model-paused` 暂停 5 分钟并通知委托方；错误气泡 `.assistant-message-item__error` 识别 `model-busy` 走 resendLost 重发；修复 `ensureTaskModelReady` 误清 `modelFailStreak`；`/health.activeTaskPages` 输出任务/页面/档位/暂停状态。upload 17/17、model-fallback 10/10、model-degrade-flow 9/9 PASS；受管实例已同步并 `version:"0.11.3-fixed-r1"`。

> 0.11.3：评审会话失效热修。`server-tools.mjs` 发送前对 canonical `plugin-review-*` 会话检查：绑定 conversationId 但页面历史为空/失效时自动新建空白会话、归档旧 binding 并审计 `review-session-auto-rotated`；换新失败 `review-session-rotate-failed` 拒绝向旧会话发送；已有历史消息则等待渲染后再发送（降低基线竞态）。`task-store.mjs` 对 `retry-scheduled` 日志按 phase/errorCode/attempts/eligibleAt 去重；`test-0.8.10-review-reuse.mjs` 新增静态断言；review-reuse 22/22、scheduler 134/134、monitor 三套、auto-recovery 16/16、window-control 36/36 通过；真实 `glm_review` 重发 141s 完成。残余：collector side target-closed 仍 recover-wait；Chrome 重启根因未查。

> 0.11.2：窗口管控 P0 热修。`decideReclaim`/`reclaimTabs` 按 `queued/running` 任务的 agent/cid 保护会话页（含 all 模式复检），长回复等待不再被 idle 回收；禁止“注销不关页”（回收草稿/恢复旧页分支保留登记，建页登记失败即关页并审计）；外部用户页（external/never/anchor）只读保留、不计预算，插件外域页按空闲/超限回收关闭（默认先查可见/焦点）；上限按 CDP 目标窗口实页受管+孤儿计数与登记表较大者（优先调用方 windowId、排除已登记 never/anchor）校验，先释放空闲 spare 再排队；恢复只复用同 cid 插件可回收页（优先本 agent、其次无主）并回写归属；`reconcileTaskDelivery` 跳过 `running+retrying` 退避任务，修复 page-lost 每 5 秒重置 `eligibleAt`/`retryAttempts` 死循环（`hardTimeoutSec>0` 超期落 timeout 终态）。新增 `scripts/test-0.11.2-window-control.mjs`（36 项），全量 28 文件；并入原 0.11.3 范围：`expireStaleTasks` 启动恢复前 + 运行期调度器 tick 每 60s 节流过期收尾（running/queued 60 分钟、recover-wait 30 分钟、blocked 24 小时自动 timeout+审计+nextAction，不再无限挂起/重启复活；`hardTimeoutSec>0` 交由调度器硬超时优先处理；运行期 running 心跳新鲜 <60s 不误杀）、`pickAttachableReviewTask` 同 agent+version+title 且 instruction/prompt/请求文件摘要一致的非终态 review 挂接复用防重影（显式 duplicate new/force 绕过）、窗口校准按窗口池/页数/最近活跃排序只复用插件窗口（不借用户窗口），活跃期合并多余插件窗口（跳过外部/anchor/活跃页，windowPool 收敛 canonical）、锁文件 released 标记由独占 rename+wx 接管（rename 受限时双复核降级），消除 safe-delete 限流刷屏；过期 `.released-*` 临时文件由调度器 60s 节流段低频清理（mtime>5min、每轮≤20 个、节流日志），lock 测试 28 项；11 工具、v0.5 协议、`schemaVersion:2`、v1.4 manifest/隔离模式/端口参数化不变。

> 0.11.1：Done/改名可靠性修复。任务 Done 补偿只应用一次（`doneAppliedAt/doneApplyResult`，旧任务/无 cid 会话移走即跳过）；`claimAndApplyDone`/`glm_mark_done` 绑定 `expectedCid`，`markAgentDone` 校验 cid 与 `createdBy=mcp`，绝不改外部/错会话。`renameSession` 校验唯一选中行/URL cid/弹窗初始标题并回读保存结果，所有失败出口关闭插件弹窗，失败不吞错；Done 重名先加唯一 `-HHmm`，非重试错误立即停止，可重试最多 3 次同一标题；仍失败落 `titleRepair`，由 patrol `processPendingTitleRepairs` 同 cid 退避重试（会话移走/用户改标题/超限放弃并留痕）。`autoRenameSession` 失败同样入修复队列；新增 `scripts/test-0.11.1-rename-recovery.mjs`（20 项）。11 工具、v0.5 协议、`schemaVersion:2`、v1.4 manifest/隔离模式/端口参数化全部保留。

> 0.11.0：在 0.10.2 基础上完成 ALM `alm-mcp-v1` v1.4 合规与升级。manifest 升级 v1.4（`node` 直接 start/stop/pause/resume + 入口真实 sha256；`pauseMode:"native"`/`pauseLevel:"B"`/`identity.mode:"nonce"`/`queue.persistence output/queue.json`；仅 `network.loopback`+`fs.plugin_root`；11 工具能力清单；省略 skill/agents/admission/installer）。端口以 `mcp-plugin.json` 为唯一权威（默认 9030；ALM 沙箱随机端口），`config.json.mcpHost/mcpPort` 不一致 fail-closed exit 2。含生产键 config → production（功能与 11 工具、v0.5 协议不变）；仅 mcpHost/mcpPort/缺失 → isolated 零副作用（不启 Chrome/后台循环/子进程/外部 HTTP，`tools/call` 返回 `-32000 isolated-mode`，`/health` `ready:true,mode:"isolated"`）。`/health` 增 `plugin/version/pid/port/root/mode/state/paused`，有 `ALM_MCP_NONCE` 时返回 `nonceHash`（无则省略）。`POST /__glm/control` + `output/control.token` 支持 native/B pause/resume/stop：pause 只拦 `tools/call`（`-32000 paused-by-user`），队列完整快照 `output/queue.json` + `output/lifecycle-state.json`，resume 恢复缺失 queued/retrying、pid/端口不变；stop 清理 run.json/control.token 保留 lifecycle-state/queue。控制脚本只走回环 HTTP，不杀外部进程/Chrome。

> 0.10.2：P0 修复——复用会话页 `userMsgBaseline>0` 不再被当“已发送”，`sending` 且无 `sendSubmitAt/sendBinding` 一律未发送可安全重排，消除上传失败→`resume-uncertain` 死循环；新增失败整改知识库与受理前预检（`invalid-files` + detail `platform-waf-blocked: …` + `rectification`；不创建任务/不上传/不重试）；明确委托方只有调用/委托权、无调试权（禁止读插件目录/跑内部脚本/操作 Chrome/拆大量 probe 调试）。整改资料以响应内 `rectification` 为准；`docs/知识库-失败整改.md` 为维护者/用户可读的 WAF 安全版，委托方无需读取插件目录。详见本节职责边界。

> 0.10.0：协同协议 v0.5 双签生效（调度器/任务生命周期 P0 重构）。新增 `glm_cancel`/`glm_decide_duplicate`；`answer-stopped`/`reply-timeout`/队列与页面超时不再判死，可恢复状态为 `running+retrying`、`blocked_login/model/runtime/page-interference`、`running+recover-wait`；不可恢复仅 `glm_cancel`、显式 `hardTimeoutSec>0` 的 `timeout(hard-timeout)` 与极端数据损坏。响应语义：`ok:true` = 请求受理且无错误（含 `async:true` 入队、阻塞、同步等待超时）；未完成 `pending:true,result:null`；非成功终态 `ok:false,pending:false,result:null,errorCode`；参数/校验拒绝 `accepted:false` 无 taskId。重复任务默认 `duplicatePolicy:"reuse"`：同键 done+非空结果直接复用（`reused:true,reusedTaskId,candidates[]`），进行中挂接不重复发送，失败/超时/取消等终态自动新建并带 `duplicateOf`；同文件修订（realpath+size+sha256 变化）必须新任务；`duplicatePolicy:"ask"` 先持久化 `awaiting-duplicate-decision`，再用 `glm_decide_duplicate` 决议。诊断 `output/diagnostics/*.json` 脱敏白名单（仅计数/布尔/长度/指纹/摘要，不含正文/请求原文/完整页面），单文件≤256KiB、每任务≤5、目录≤20MiB；`/health.scheduler` 含 `oldestQueuedSec/retryingTasks/blockedTasks/retryQueued/agedPromoted/starvationForced/diagLockFailures/diagCleanupSkipped/lastRecoveryAction/lastDiagId`，`logBytes.diagnostics` 单独统计且不并入 `.log` 20MiB total。安装器 8 项只读自检 fail-closed（exit 7 末行 JSON）、退出码沿用 0/1/2/5/6/43 并新增 7/8（43 区分 `legacy-plugin-running`/`port-occupied`/`instance-running`，端口取 target `config.json` 的 `mcpHost/mcpPort`）、`-SelfCheckOnly`、无参数 TTY 六项菜单、`MANIFEST.sha256` 随包并由安装器逐文件校验；受管 `-Managed` 零宿主写入与零服务启动验证（exit 8 由 ALM 整单回滚），独立模式 exit 8 不回滚并输出清单。**Chrome profile P0**：升级/安装不清空、不覆盖既有 `config.json` 的 Chrome profile 参数与 `output/profile.json`/`launcher-state.json`，全部复用；`profile.mjs` 兼容旧字段别名并以旧 launcher-state 兜底。测试：`test-0.9.0-collab.mjs`、`test-0.10.0-scheduler.mjs`、`test-0.10.0-installer.mjs` + 既有 `npm test`。

# 0.9.0（历史）

> 0.9.0：与 ALM 协同协议 v0.4（plugin-glm 侧配合项已实现，ALM 1.5.13 联调验收待完成）。受管/预置安装（`install.ps1 -Managed/-DataDir`，只读配置/不写宿主/ALM；独立模式版本≥1.5.13+capabilities 委托，否则空壳预置 `.preseed.json`）；`mcp-plugin.json`；`/health` 无登录返回 `plugin/version/pid/port/root/ready/scheduler/logBytes`；`start.ps1/server-ps.mjs` 校验 plugin+root；Node 解析 `AGENT_MEMORY_NODE`→runtime→PATH；受管 `start.bat -mcp-bg`≤15s / 独立≤25s；`stop.bat` 非交互幂等（无 pause）只停本 ROOT；9030 外部占用 exit 43；无 Windows 自启；`output` 日志轮转（2MiB×3/家族，总量≤20MiB，脱敏 + `/health.logBytes`，启动截断遗留超限日志）；插件可由 ALM 宿主托管（独立 Node MCP 127.0.0.1:9030，OpenCode 经 ALM 写入的 `mcp["plugin-glm"]` remote 调用；ALM GUI/CLI 不代理业务工具）；不写 ALM 骨架/注册表/备份/归档/锁。测试见 `test-0.9.0-collab.mjs` 18 项 + 既有 `test-0.8.10-autonomy.mjs` 72 项。
>
> 0.8.12：交付恢复与时延修复。P0 页面丢失/重启自动回收（patrol 页面缺失按 cid 拉起 Chrome 重开并抓取；reconcile 可恢复任务不再 page-lost 误杀；服务重启已发送有 cid 任务改 `recover-wait` + 收集 worker，按 cid 重开等待/读取已完成答案落 done/available，**不重发 prompt/不新增用户消息**；`sending`/无 cid 仍保守 `resume-uncertain`）；完成判定只用非思考回答块（`ANSWER_EXTRACT_SOURCE`）、过滤 `正在思考/思考结束` 占位符、严格 `userMsgCount===baseline+1`、终态 CAS 幂等、targetId 页 URL cid 校验、pendingAllocation 清理。交付优先：回复完成后先落库交付，自动改名后台执行（`PENDING_RENAMES`；所有页面操作入口 `await waitPendingRename`；`runTool` 同步回调先于 gate；`dedup done` pending 走 attachedResult 不探测）；改名快速路径（`readVisibleSidebarTitles`+`currentTitle` 不再全量滚动侧栏；`renameSession` selected-row 快路径+原逐行 fallback+cid 校验+`__glmRenameOwned=renameVisible()` 可见性绑定+用户弹窗保护）；`pageStatus` 透传 `userMsgCount` 免两次 probeCount；`glm_sessions`/`glm_status` 等待 5s 上界/超时字段；`closeManagedTab` 跳过 pending 改名页抛 `rename-pending` 只审计 `close-page-rename-pending`。已知残留：`glm_self_review` 首次评审仍同步改名；patrol/reconcile 抓取不自动改名；跨 agent 侧栏操作可能让后台改名失败由 `title-drift-healed` 自愈；`version-switch` 旧页 pending 跳过最多等空闲回收。测试 `test-0.8.10-autonomy.mjs` 67 项。
>
> 0.8.11：汇总 0.8.10-fixed-v3..v8 与 2026-12-17 热修（30s 主动巡检、缓存交付状态同步、SSE 客户端容量 64、运行中任务页面锚点回写与 P1 修复）；统一版本号。
>
> 0.8.10-fixed r2：接受层自动修复（`promptId` 冲突自动改号并继续 `conflict-reassigned`）；`prompt`/`instruction` 文字预算 75,000 字符，超限自动截断留痕，附件走上传通道（单文件 ≤20MB，不计文字预算）；发送前落盘 `phase='sending'` 与消息基线，写失败拒绝发送；崩溃恢复对可能已发送任务标 `timeout(resume-uncertain)` 不重发；生成中不返回 ok，停止半截判 `answer-stopped` 不交付；同步长任务有心跳与 `LOCAL_TASKS`，不会被 page-lost 假终态化；重试/恢复复用 taskId，显式 retry 才 attempt+1，非 retry 的恢复 attempt 不 +1。0.8.9 单 Chrome/单窗口/3 分钟回收/请求去重继续有效；关页不删会话。`0.8.10-fixed-v3`：tasks/agents/tabs 三处文件锁统一（删除/重命名受限时 rename/overwrite/released 兜底，不再因 unlink 失败死锁）。`0.8.10-fixed-v4`：`glm_review` 固定评审会话（`plugin-review-项目-版本`，调用方 agentId 只记 requestedAgentId，不按轮次新建）；Done 保持 `Done-` 不变；标题 `M-xxxx 版本 摘要 MMDD` ≤30，同名跳过改名，失败不改台账标题。`0.8.10-fixed-v5`：安装包/新环境默认 profile 目录改为 `%USERPROFILE%\chrome-profile`（去掉 hermes 遗留名）；自定义 profile 可用 start.bat -profile <dir> 持久保存；已有 profile.json 不覆盖、不迁移。`0.8.10-fixed-v7`：无参数双击 `start.bat` 始终打开引导菜单，仅后台 `mcp-bg` 服务运行时也打开并提示；菜单选 1/2 接管后台 MCP（菜单本身不启动宿主）；`menuVisible` 有 GuardCheck；所有含非 ASCII 的 `.ps1` 统一 UTF-8 BOM（instance-guard/start/package/chrome/cdp-eval）并加静态断言。`0.8.10-fixed-v6`：start.bat 单实例闸门，已有宿主/MCP 时不新开窗口；仅后台 mcp-bg 服务时人工 -mcp/-visible/-hidden 强制接管（旧后台 MCP 停止、在途任务中断警告），mcp-bg/profile/install 被拦；客户端入口 start-mcp.bat/glm-mcp.mjs 豁免（v6 初版把无参数菜单也拦截，v7 已修复）。升级覆盖文件夹后请重跑 `install.bat`。
>
> 0.8.10-fixed-v8：委托任务自治。agent 只调用 MCP 工具提交/查询/等待；不执行 `start.bat`/`stop.bat`/`ensure-page.mjs`，不手动开关 Chrome。`pageReady=false` / `loginState=no-page` 是空闲回收或尚未建页，直接调用 `glm_ask`/`glm_review` 由插件自动拉起、建页、激活并交付；`loginState=out` 才提示用户本人登录。异步任务用 `glm_wait` 取回结果（终态自动 delivered）；`glm_status(taskId)` 只读查询（缓存回退也不写交付状态）；缓存仅作查询/回退，不替代交付。

把 chatglm.cn 网页版 **GLM-5.4 深度思考** 当作第二审阅人：
裁决、文件审核、方案评审、数据质量复核、对照清单打分、写审阅意见。

## 会话复用与版本隔离（必须遵守）

1. 每次调用 `glm_ask` / `glm_review` / `glm_self_review` 都带 `version`（如 `0.8.10`）和 `batch`（如 `D1-D3`）；不传时 MCP 用服务版本 + `default` 并记审计。
2. `glm_ask` 在同一项目+版本+batch 下按 agent 复用当前会话（不同业务 agent 各自独立）；`glm_review` 固定复用 `plugin-review-<项目hash6>-<版本hash4>`，调用方 `agentId` 只记 `requestedAgentId`，不会每轮新建；`glm_self_review` 固定复用 `plugin-self-review-*`。不要按任务/文件/轮次另开会话。
3. 版本变化（如 3.8.0 → 3.10.0）默认由插件自动处理：归档旧会话、新建新版本会话并继续执行（`versionPolicy=auto`）；只有配置 `versionPolicy=reject` 时才返回 `version-mismatch`。不要因为版本号变化另开 agent 或“反驳”宿主。
4. 只有明确要隔离上下文时才新开：`glm_new_chat(reason:"new-topic", task:"...")`，或 `glm_self_review` 传 `isolate:true`；用户明确说“新开会话/严禁上下文污染”才隔离。
5. 调度器不得因为每次生成的临时 agent 不同就新开会话；同一项目+版本的 `glm_review` 一律复用 `plugin-review-<project>-<version>`，`glm_self_review` 一律复用 `plugin-self-review-<project>-<version>`。仅版本不同才必须分开。
6. 会话多时不要手动翻：`glm_sessions` 会滚动收集；`glm_bind_session` 会自动滚到目标行并后台点击。120+ 会话也用同一入口。

## 前置

以下为环境准备（**用户/维护者执行**；运行期 agent 不执行，只调用 MCP 工具）。在 plugin-glm 目录执行（示例为本机路径）：

```bat
:: 以下命令仅用户/维护者执行，运行期 agent 不要执行
:: 1. 启动 Chrome（默认 profile 为 %USERPROFILE%\chrome-profile，即 C 盘用户目录；可用 start.bat -profile <dir> 持久修改）
scripts\start.bat -visible

:: 2. 启动 MCP 服务（二选一）
scripts\start.bat -mcp-bg   :: 后台常驻
scripts\start.bat -mcp      :: 绑定当前窗口，关窗即停
```

MCP 配置为 remote：`http://127.0.0.1:9030/mcp`（`install.bat` 会写入）。

## 职责边界（v8）

- **agent 只走 MCP 业务工具（无调试权）**：只允许调用 11 个插件 MCP 工具提交/查询/等待/用户授权操作（`glm_ask`/`glm_review`/`glm_self_review`/`glm_wait`/`glm_status`/`glm_sessions`/`glm_bind_session`/`glm_new_chat`/`glm_mark_done`/`glm_cancel`/`glm_decide_duplicate`）。**不得读取或修改插件目录源码/配置/日志/`tasks.json`/缓存，不得执行插件目录任何脚本（`scripts/scheduler.mjs`、`run-tests.mjs`、`smoke.mjs`、`ensure-page.mjs`、`start.bat`/`stop.bat` 等），不得操作 Chrome/CDP，不得把失败任务拆成大量 probe 小任务“调试插件”**；这些仅属于插件自身或维护者（用户授权）职责。
- **失败整改知识库**：收到 `invalid-files`（detail `platform-waf-blocked: …`）或上传/WAF 失败时，插件返回结构化 `rectification`（`kbId`/`errorCode`/`compliantRewrites` 合规改法示例/`nextSteps` 按序闭环/原因/标准/复验，自包含）或 `nextAction`；委托方把 `errorCode + compliantRewrites + nextSteps` 转交材料提供方/用户整改（如把逐字符拼接引号的表达式改为直接字符字面量 `s.strip("\"'")` 或常量，禁止插入空串/拆分 chr/编码混淆绕过 WAF），等待插件自动恢复或重新委托，**不要自行调试/绕过平台安全策略**；`docs/知识库-失败整改.md` 为维护者/用户可读（WAF 安全版），委托方无需读取插件目录，直接使用响应内 `rectification`。
- **插件负责生命周期**：自动拉起 Chrome、建/恢复页面、激活标签页、排队/发送/监控/恢复/交付；任务运行中页面受 in-flight 保护，空闲回收不会关任务页。
- **登录**：页面存在且 `loginState=out` 时由用户本人登录；agent 只提示，不自行拉起登录窗口。`loginState=no-page` / `pageReady=false` 不是登录失败，直接提交任务。
- **异步交付**：提交后得到 `taskId`，调用 `glm_wait` 取结果（推荐）或 `glm_status(taskId)` 只读查询；不要用轮询本地文件代替交付。`glm_wait` 终态自动 `delivered`；`glm_status(taskId)` 不写交付状态；SSE 订阅可收到 `notifications/glm/task` 完成通知。调度器每 30s 主动巡检查询浏览器会话/任务/缓存交付状态（`patrolIntervalSec=30`）；SSE 默认上限 `sseMaxClients=64`。

## 攻坚模式

- 触发：同一问题 ≥4 轮评审仍未达 P2=0，或用户指定。
- 输入必须给：目标、目的、现状、日志、命令、产物、已尝试。
- 用 `docs/攻坚模板.md`：GLM 正反两方内部自审 50-60 轮，一次输出方向/方案/脚本/验证/风险/P0-P3。
- 会话：agentId 用 `attack-` 前缀，插件分配 `A-xxxx`；完成 `Done-A-xxxx`；A 不按 T 清理。

## 按场景选工具

| 你要做什么 | 调用 | 要点 |
|---|---|---|
| 第一次用 / 换一个新话题 | `glm_new_chat` | 首次直接建；换话题必须 `reason`+`task`，否则复用当前会话 |
| 在同一上下文继续追问 | `glm_ask` | 固定 `agentId` 即续接；相同内容会去重，`force:true` 才强制重跑 |
| 上传文件让 GLM 审阅 | `glm_review` | 文件进同一会话；同文件同 instruction 会去重；失败会自动重试，失败即报错 |
| 查 agent 绑了哪条会话 | `glm_sessions` | 只读；返回侧栏会话 + 全部 agent 台账 |
| 接手侧栏里已有会话 | `glm_bind_session` | 已有 current 未 Done 时需 `reason`；Done 默认保留，`reopen` 才恢复 |
| 任务完成收尾 | `glm_ask`/`glm_review` 的 `done:true` 或 `glm_mark_done` | 标题改 Done-原编号 名称；未标可补标 |
| 插件给自身方案做评审 | `glm_self_review` | 按项目+版本复用 `plugin-self-review-*`；需要隔离才传 `isolate:true` |
| 只确认登录/模型/模式/任务 | `glm_status` | 只读，不新建标签页、不写记录/交付状态；传 `taskId` 查询任务/结果（缓存回退同样只读）。无页返回 `pageReady:false`、`pageState:idle-reclaimed/no-page`、`loginState:no-page`、`nextAction:submit-task`；不要据此判登录失败 |
| 等异步任务结果 | `glm_wait` | 一次调用等到终态并取结果（默认 120s，最大 600s）；done 自动 delivered，非 done 终态 expired；task 记录缺失时从结果缓存回退并标记缓存 delivered |

## 调用示例

```json
{ "name": "glm_status", "arguments": { "agentId": "reviewer-1" } }
{ "name": "glm_ask", "arguments": { "agentId": "reviewer-1", "prompt": "基于上一轮结论，继续判断方案 B 的风险。", "title": "方案B风险" } }
{ "name": "glm_mark_done", "arguments": { "agentId": "reviewer-1", "note": "任务已交付" } }
{ "name": "glm_review", "arguments": { "agentId": "reviewer-1", "files": ["docs/PLAN.md"], "instruction": "按完整性/口径/证据一致性审核，输出结论、问题清单、修改建议。", "title": "方案评审" } }
{ "name": "glm_new_chat", "arguments": { "agentId": "reviewer-2", "reason": "new-topic", "task": "新话题的任务说明" } }
{ "name": "glm_sessions", "arguments": { "agentId": "reviewer-1", "limit": 20 } }
{ "name": "glm_bind_session", "arguments": { "agentId": "reviewer-1", "title": "方案评审 v2" } }
{ "name": "glm_self_review", "arguments": { "files": ["docs/PLAN.md"], "instruction": "作为独立评审人，给出通过/有条件通过/不通过及证据。" } }
```

- `files` 接受绝对路径或相对项目根路径；文件由本服务读取并上传。`glm_review`/`glm_self_review` 的 `files` 可省略，无附件时按纯文字发送并留痕 `review-as-text`。
- 同一 `agentId` 串行；不同 `agentId` 可并行。
- `timeoutSec` 默认：`glm_ask` 600 秒，`glm_review`/`glm_self_review` 900 秒。
- **去重**：默认按请求哈希去重；`force:true` 强制重跑；`promptId` 是显式幂等键，0.8.10-fixed 起同 agent 同 `promptId` 不同内容自动改号继续（`conflict-reassigned`）。

## 会话规则（0.8.4）

- **记忆按会话，不按标签页**：同一 `agentId` 跨任务复用同一 `conversationId`；
  标签页关闭或 Chrome 重启后，下次调用会打开原会话 URL，历史仍在，**不是新对话**。
- 固定 `agentId` 才有记忆；换 id 等于换会话。
- `glm_new_chat` 只负责建空白页；首条消息前侧栏没有可改名的行，改名推迟到首条真实内容发送后，并按新标题点选该会话一次。
- `glm_bind_session` 把 agent 绑到侧栏已有会话：精确标题优先，其次包含匹配；
  绑定后标题不变，但 `createdBy=external`（默认只读），且会切换当前选中会话。
- `glm_sessions` 无页面时借用任一 chatglm 页读取侧栏，不新建、不改页。
- **完成与保留**：Done 标题 `Done-原编号 名称`（≤30）；关页不删会话，正式任务会话永久保留；测试会话按测试清理。本地活动/审计日志保留 7 天或 5MB 先到。
- **防串台**：agent 绑定 GLM 会话编号+名称+类别；发送/复用/恢复/绑定/改名都校验编号，不一致拒绝写入。
- **名称硬规则**：`M-0001 名称` / `A-0001 名称` / `T-0001 名称`，编号 4–5 位（≥10000 用 5 位），总长 ≤30；`title` 格式不对由接受层自动修复（去错编号/Done 前缀、清洗、截断、空则自动命名），不退回任务。
- **格式自动修复**：agentId/version/batch/title/promptId/本机路径/超长/文件列表/布尔开关均由接受层修复并写入 `inputRepairs`；`promptId` 冲突自动改号；仅“无任何可发送内容”判 `no-content`。
- **推送**：`GET http://127.0.0.1:9030/mcp`（`Accept: text/event-stream`）订阅 `notifications/glm/task`；不订阅时用 `glm_wait` 或 `glm_status(taskId)`。
- **返回与并发**：`glm_ask` 不同 agent 可并行、同一 agent 串行；`glm_review` 固定 canonical 会话串行；`glm_self_review` 固定复用 `plugin-self-review-*` 会话串行（仅 `isolate:true` 或用户明确要求隔离时才独立并行）；回复完成后完整文本/会话编号/名称原路返回，不丢结果。版本号变化默认自动归档旧会话并新建新版本会话（`versionPolicy=auto`），不向宿主抛版本冲突。
- **送达监控**：发送前写 `phase='sending'` + 消息基线，写失败 fail-closed 拒绝发送；同进程发送后 5 秒无用户消息自动重发一次，仍失败返回 `send-lost`+阶段；已送达但超时返回 `timeout`+阶段；生成中不返回 ok，停止半截（出现「重新回答」）判 `answer-stopped`，不交付半截；进程崩溃恢复时可能已发送任务标 `timeout(resume-uncertain)` 不重发；watchdog 不自动重发已发送任务，回答中止直接 `failed/answer-aborted`（`expired`）。
- **任务编排**：agent 只提交任务；插件记录 taskId、找会话、开/复用页面、发送、监控、重试、回传。不同 agent 并行，同一 agent 串行；全局并发默认 4；**0.8.9 起窗口定死 1 个**；同步调用原路返回，异步可查 taskId。
- **调度大厅（维护者专用，委托方禁止执行）**：仅维护者/用户授权终端可运行 `node scripts/scheduler.mjs --maintainer status/tasks/task/log/cancel/kill/abandon/retry/reclaim/cache`（**必须显式 `--maintainer`，未带参数一律返回 `maintainer-only` exit 9 且不读/不改任务**）；委托方（agent）无调试权，不得执行该脚本或读取 `output/` 内部文件；`cache [ttlSec] [agentId]` 查询最近 15 分钟任务回复全文，结果缓存落 `output/task-results-cache.json`，由 task 完成钩子自动收集，`collect-task-results.mjs` 可回填（均为维护者工具）。
- **任务状态机**：`queued`（排队）→ `running`（执行中）→ `done`/`failed`/`timeout`；`running` 心跳异常显示 `hung`，超过 `taskMaxTtlSec=3600` 自动转 `timeout`；`canceled` 与 `abandoned` 为终态；0.10.2 重启/页面丢失时：已发送或有 `sendSubmitAt/sendBinding` 的任务保守保留（`resume-uncertain` 不重发），`sending/uploading/page-wait` 等发送前阶段（无正向提交标记）安全重排为 `queued/retrying`；旧阶段 `monitor/wait-reply` 仍按已发送保守处理；显式 `scheduler --maintainer retry` 才 attempt+1，`retry queued` 重入幂等；迟到回复存 lateResult 不交付；`deliveryState=available` 仅 done 且 result 非空。所有状态/心跳/时间写 tasks.json 与 scheduler.log。
- **调度键**：`glm_ask` 用 `agentId`（同一 agent 在同项目+版本+batch 下复用会话，不同业务 agent 不共享）；`glm_review` 固定 `plugin-review-<项目>-<版本>`（调用方 agentId 只记 requestedAgentId）；`glm_self_review` 固定 `plugin-self-review-*`；仅版本不同、`isolate`、用户要求“新开会话/严禁上下文污染”才隔离。
- **窗口**：窗口定死 1 个共享窗口；同一 agent 固定标签页；空闲 3 分钟、完成 1 分钟回收；用户窗口不动。

## 零预热与命名（0.8.4）

- **不发预热消息**：不要发“准备开始/请回复收到/准备好了没有”；空白页直接上传文件或发送真实内容。
- **命名时机**：网页端新会话在首条消息前没有侧栏行，`glm_new_chat` 只建空白页；首条 `glm_ask`/`glm_review` 发送后立即按 `M-NNNN <task 摘要>` 改名，并点击该会话一次确认选中。
- **指定名称**：`glm_ask`/`glm_review`/`glm_new_chat`/`glm_self_review` 可传 `title`（≤10 字摘要；external 会话忽略）；不传时按 task 摘要命名。
- **`glm_status` 只读**：返回 `drift`、`pageConversationId`、`recordConversationId`，不写记录、不建页。
- **写前校验**：页面 cid 与记录不一致、记录无 cid 但页面非空白/有消息、cid 或 targetId 被其他 agent 占用时，发送前直接拒绝。

## 写入隔离与报错处理

用户既有/绑定的会话 `createdBy=external` 默认只读，防止污染用户对话。

| 报错/现象 | 处理 |
|---|---|
| `该 agent 绑定的是用户既有会话（external）…默认只读` | 先 `glm_new_chat` 建专用会话；**确认**要写用户会话才传 `allowExternal=true`（自评审禁用） |
| `会话标题不唯一：A / B` | 换更完整的标题，或先 `glm_sessions` 看候选 |
| `会话「…」已绑定 <agent>，禁止共享` | 换一个会话，或让原 agent 继续 |
| `未找到会话：…` | `glm_sessions` 确认标题；侧栏可能未加载 |
| `未登录` / `loginState=out` | 页面存在但登录已退出：提示用户本人在已打开页面完成登录；agent 不要执行 `start.bat -visible` 或操作 Chrome |
| `loginState=unknown` / `pageReady=false` / `loginState=no-page` | 空闲回收或尚未建页属正常；直接调用 `glm_ask`/`glm_review`，插件自动拉起、建页、激活；禁止执行 `ensure-page.mjs`、`start.bat` 或手动打开页面 |
| `truncated` / 文字超 75K | 仅 `prompt`/`instruction` 受 75,000 字符线，超限自动截断并留痕；附件走上传通道，单文件 ≤20MB，不计文字预算 |
| `path-redacted` / 本机路径 | 自动替换 `[本机路径已移除]`；附件请用 `glm_review` 上传 |
| `invalid-files` + detail `platform-waf-blocked: …` + `rectification`（可选 `reasonCode:"platform-waf-blocked"`） | 附件内容命中 GLM 平台 WAF（知识库 `upload-waf-chr-concat`，如两个 `chr(数字)` 用 `+` 相连）；**禁止**改名/换大小/拆批/反复重试/调试插件；把响应内 `rectification` 的整改方向与标准转交材料提供方/用户，整改后重新提交（`docs/知识库-失败整改.md` 仅维护者/用户可读，委托方无需读取） |
| `blocked_runtime/upload-failed` / `upload-timeout` / `platform-waf-blocked` | 先看 `rectification`/`nextAction` 与失败文件名：`platform-waf-blocked` 表示上传适配器从页面资源项捕获 `chat_upload` HTTP 405（确定性平台 WAF 信号，不自动重试），按 `rectification` 整改；`upload-failed/upload-timeout` 命中知识库按条目整改，否则保留任务等待插件自动退避恢复或由用户取消后重提；**不得运行 `scripts/scheduler.mjs` 等内部脚本、不得改 `tasks.json`、不得用几十个 probe 小任务调试插件** |
| 任务在 `retrying`/`sent` 等状态 | 复用会话页 `userMsgBaseline>0` 是页面历史消息基线，不代表本任务已发送；上传失败无 `sendSubmitAt/sendBinding` 会按未发送重排（P0 已修），委托方只需 `glm_wait`/`glm_status` 等待，不要自行判“插件死循环” |
| `session-busy-generating` | 页面仍在生成；先 `glm_new_chat` 或 `glm_bind_session(reason:"reopen")`，再重试 |
| `generating-unknown` | 无法确认页面空闲（探测失败/按钮缺失），已拒绝发送；先 `glm_status` 或 `glm_new_chat` |
| `answer-stopped` | 回复被停止，不交付半截；用户本人确认会话，或 agent 通过 MCP 用 `force:true` 重新提交 |
| `conversation-deleted`（原会话已被用户删除） | 用户手动删了会话，等待中页面回落到首页/空白且原会话不可恢复：任务按 `conversation-deleted` 确定失败（不重发、不再 recover-wait）；重新提交任务即可（自动新建会话），**不要**自行操作页面/Chrome 或拆 probe |
| 页面整页灰屏/改名弹窗卡住 | 插件会自动关弹窗并刷新页面清除（`rename-failed`/`title-repair-*` 属后台自动修复）；人工刷新页面同样可解；调用方无需介入，不要手动点页面 |
| `retry-ttl-insufficient` / `task-budget-insufficient` | 任务剩余 TTL 不足，只能新建任务 |
| `version-mismatch` | 仅在配置 `versionPolicy=reject` 时因版本切换被拒绝；默认自动归档旧会话 |

## 推荐流程

1. 用固定 `agentId`（如 `opencode`、`reviewer-1`）保持同一审阅上下文；新话题先 `glm_new_chat`。
2. 页面状态：`glm_status` 只读；若 `pageReady=false` / `loginState=no-page` 属空闲回收或未建页，直接提交 `glm_ask`/`glm_review`（插件自动建页/激活），不要执行 `ensure-page.mjs`/`start.bat`；页面存在时确认 `loginState="in"`、模型 `GLM-5.4 深度`、模式【对话】；`out` 才提示用户本人登录。
3. 文件审核：`glm_review`，`instruction` 写清「角色 + 审核维度 + 输出格式」。
4. 文本裁决：`glm_ask`，给出背景、选项、评判标准。
5. 把返回作为独立意见引用，注明「GLM-5.4 深度」。
6. 多文件一次传齐；单文件 ≤ 20MB；同一 agent 不要并发。
7. 异步任务：提交后调用 `glm_wait(taskId)` 取结果（done 自动 delivered）；`glm_status(taskId)` 仅只读查询；不要用轮询本地 JSON 代替交付。

## 提示词模板（审核）

```text
你是独立审核人。请按以下标准审核附件：
1) 数据完整性：…
2) 计算/口径：…
3) 结论与证据是否一致：…
输出格式：
- 结论：通过 / 有条件通过 / 不通过
- 问题清单（按严重度排序，注明位置/证据）
- 修改建议（可执行）
只输出审核意见，不要复述原文。
```

## 对抗式评审模板（0.8.7 起，评审/裁决/检查专用）

用于 `glm_review` / `glm_self_review` / `glm_ask` 的评审、裁判、裁决、复核、检查场景。
目的：让 GLM 站在反方一次性挑出所有站得住脚的问题，避免“好好先生”式通过。

```text
【评审模式：反方挑刺】
你是反方评审员。目标不是认可，而是在一次性评审中找出所有能站得住脚的问题。
规则：
1. 只列有依据的问题：给出位置（文件/章节/函数/行号）、证据、触发条件；禁止无理由挑刺、禁止凑数。
2. 一次覆盖全部分级：
   - 致命：阻断、数据丢失、安全/误删、主流程不可用
   - 重要：功能错误、逻辑冲突、回归、并发/竞态
   - 重点：边界、异常路径、恢复/回滚、兼容性、可观测性
   - 次要：文案、维护性、性能
3. 每项必须给：问题、后果、解决方案/方向、原因。
4. 必查维度：逻辑矛盾、遗漏、假闭合、边界、并发、异常、恢复、兼容、安全与误删风险。
5. 结论只能是：通过 / 有条件通过 / 不通过；不通过必须给“必须关闭才能编码/交付”的清单。
6. 不复述原文，不评价文风，不输出无证据的猜测。
```

### M 裁决（正式评审）专用格式

适用：`M-xxxx` 正式裁决/发布评审；完成后标题改 `Done-M-xxxx`。
要求：**一次性列全所有问题**，禁止先给一部分、后续挤牙膏追加；`P0/P1/P2` 为阻断，**P2 以上=0 才全绿**。

```text
【M 裁决 · 反方一次性评审】
你是独立架构与发布评审人。对象：<项目/版本/范围>，<尚未实施/已实施>。
请严格评审以下维度，不要复述原文：
1) 安全与误删：所有权标记、白名单根、realpath、不跟随链接、存活 PID、dry-run、大批量安全阀、审计是否足够。
2) 资源与调度：启动/定时触发、文件预算、锁与 pending、测试沙箱保留策略。
3) 规则与流程：P0/P1/P2 分级、准入、用户确认、是否越权自动改规则。
4) 架构与一致性：数据模型、状态机、并发/回滚、文档/脚本/安装包一致。
5) 兼容与可实施性：旧接口/旧数据、双链路、测试矩阵、批次与验收标准。
6) 待拍板项：是否必须由用户决定，推荐默认是否合理。

输出格式（严格）：
- 结论：通过 / 有条件通过 / 不通过
- 阻断问题（逐条编号，注明章节与理由；没有写“无”）
- 重要建议（逐条编号）
- 是否可开工：可开工 / 不可开工
- 若仍有阻断，给最小修复清单（逐条）

规则：
1. 一次性列出全部 P0-P3；禁止分轮挤牙膏。
2. P0/P1/P2 阻断；P2 以上=0 才全绿。
3. 每条给位置/证据/后果/改法；无证据不写。
4. 不复述原文，不评价文风。
```

## 注意

- **交付边界**：网页版 GLM 只能看到文字与 `glm_review` 上传的附件，看不到本机路径、无法调用工具；
  `glm_ask.prompt` 与 `glm_review.instruction` 禁止写本机路径/文件引用（服务端会清洗为 `[本机路径已移除]`）；
  文字预算只约束 `prompt`/`instruction`，上限 75,000 字符（按字符不是字节），超限自动截断并留痕；
  附件走上传通道，单文件 ≤ 20MB，不计文字预算；长文拆分或减少附件。
- **插件自评审/文件评审**：自评审只能用 `glm_self_review`（独立 `plugin-self-review-*` 会话）；文件评审用 `glm_review`（固定 `plugin-review-*`）；禁止占用 `plan-review`/`planaudit` 等业务或用户会话。
- 登录三态：`in` 放行、`out` 拒绝（含 profile 路径）、`unknown` 拒绝；`pageReady=false` / `loginState=no-page` 不是登录失败，直接提交任务；`out` 由用户本人登录（agent 不执行 `start.bat -visible`）。
- HTTP MCP 只接受本机 Host/Origin（`127.0.0.1`/`localhost` + 当前端口；端口以 `mcp-plugin.json` 为准，默认 9030，ALM 沙箱可改写为随机回环端口），拒绝外域/其他端口/`null` Origin；不返回 CORS 头；GET 路由保持无副作用；不支持反向代理/自定义域名。
- 新对话只用【对话】模式，工具已强制；`glm_ask`/`glm_review`/`glm_new_chat` 会校验并切回 `GLM-5.4 深度`（`glm_status`/`glm_sessions` 只读，不改变页面）。
- **用户/维护者操作（非 agent 职责，agent 不执行、仅提示用户）**：关闭 `-visible`/`-mcp` 窗口会停止该窗口启动的 MCP，Chrome 保留；`-mcp-bg` 后台服务不受窗口影响；全关用 `start.bat -stop`（含 hidden 宿主）；MCP 被别处持有时用 `-mcp -takeover` 接管；正常关闭 Chrome 后，`glm_ask` 会自动 hidden 拉起（不启动 MCP）；卡死/崩溃不自动重启。
- 任务执行中页面受 in-flight 保护，idle watchdog 不关闭；页面丢失/漂移时插件重开原会话页并按原 baseline 恢复等待，不重发消息；最多恢复 2 次。

## 自洽与依赖

- 单 MCP 服务 + 单 Chrome；每个 agent 一个会话，标签页只是会话的载体。
- 不读取、不打印任何登录凭据。
