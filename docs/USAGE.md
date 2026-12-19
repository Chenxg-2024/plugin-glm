# 使用说明

本文档适用于 `plugin-glm 0.10.0`。English: [USAGE.en.md](USAGE.en.md)。

> 0.10.0：可由 `agent-local-memory`（ALM）受管安装/托管启动，也支持无 ALM 时预置；`install.ps1 -Managed/-DryRun/-DataDir/-SelfCheckOnly`、写入前 8 项只读自检（退出码 7/8/43 适用路径）、`/health` 新指标与 `logBytes.diagnostics`、`MANIFEST.sha256`、任务可恢复状态与重复任务决策。**升级不清空既有 Chrome profile 配置**（`config.json`/`output/profile.json` 原样复用）。
> 0.9.0：可由 `agent-local-memory`（ALM）受管安装/托管启动，也支持无 ALM 时预置到 `%USERPROFILE%\.agent-memory\mcp-plugins\plugin-glm`；`install.ps1 -Managed/-DryRun/-DataDir`、`/health` 身份/调度字段、`stop.bat` 非交互幂等。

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

## 1.1 单实例与接管

- 无参数双击 `start.bat` 始终打开引导菜单；仅后台 `mcp-bg` 服务运行时也打开，并提示选择 1/2 会接管后台 MCP。
- 已有可见/隐藏宿主时重复启动类 bat 直接退出 0，不新开窗口。
- 仅后台 `mcp-bg` 服务运行时，菜单选 1/2 或人工 `-mcp`/`-visible`/`-hidden` 会强制接管（旧后台 MCP 停止、新 owned MCP 启动，在途任务中断并提示）。
- 已有宿主时需 `-takeover` 显式替换；`install.bat` 活动期拒绝（exit 2）；`start-mcp.bat` 客户端入口豁免。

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
