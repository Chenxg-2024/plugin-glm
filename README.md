# plugin-glm

把 chatglm.cn 网页版 **GLM-5.4 深度思考** 封装成本地 MCP 服务，供 OpenCode / Codex / WorkBuddy / Claude 等支持 MCP 的客户端做文件评审、方案裁决、复核和第二意见。

当前版本：`0.10.0` · [English](README.en.md)

> 0.10.0：协同协议 v0.5 双签生效（plugin-glm 0.10.0 联调合约）——调度器/任务生命周期 P0：`answer-stopped`/`reply-timeout`/队列与页面超时不再判死，`glm_cancel`/`glm_decide_duplicate`，重复任务默认只复用同键 done 结果（`reused:true,reusedTaskId,candidates[]`）或挂接进行中任务，优先级 aging/防饥饿与租约接管，诊断快照 `output/diagnostics`（脱敏、≤20MiB/每任务≤5/单文件≤256KiB），`/health.scheduler` 追加指标与 `logBytes.diagnostics`；安装器写入前 8 项只读自检 fail-closed（退出码新增 7/8，43 区分 `legacy-plugin-running/port-occupied/instance-running`，端口取 target config 的 `mcpHost/mcpPort`）、`-SelfCheckOnly`、交互六项菜单、`MANIFEST.sha256` 随包；**Chrome profile 配置升级不清空、全部复用**（既有 `config.json` 的 `chromeProfileDir/chromePath/cdpPort/chromeLauncher/openChromeScript` 与 `output/profile.json` 原样保留；兼容旧字段别名与 launcher-state 兜底）。详见 [CHANGELOG.md](CHANGELOG.md)。

> 0.9.0：与 `agent-local-memory`（ALM）协同协议 v0.4（plugin-glm 侧配合项已实现，ALM 1.5.13 联调验收待完成）——`install.ps1 -Managed/-DataDir` 受管/预置安装（独立安装探测 ALM ≥1.5.13 与 `mcp capabilities` 后委托，否则空壳预置 `.preseed.json`）、随包 `mcp-plugin.json`、`/health` 返回 `plugin/ready/scheduler/logBytes`、非交互 `stop.bat`、`AGENT_MEMORY_NODE` 节点注入、`output` 日志轮转与脱敏、由 ALM 宿主托管启动（OpenCode 经 ALM 写入的 `mcp["plugin-glm"]` 远程入口调用）。详见 [CHANGELOG.md](CHANGELOG.md)。

> 非官方开源项目，与智谱 / GLM / chatglm.cn 无关联。使用需遵守 chatglm.cn 的服务条款。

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

## 委托任务与页面状态（0.10.0）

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
