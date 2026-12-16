# 使用说明

本文档适用于 `plugin-glm 0.8.10-fixed-v6`。English: [USAGE.en.md](USAGE.en.md)。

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
4. 首次使用运行 `scripts\start.bat -visible`，在打开的 Chrome 中登录 chatglm.cn。
5. 启动 MCP：

```bat
scripts\start.bat -mcp-bg
```

MCP 地址固定为 `http://127.0.0.1:9030/mcp`。

## 1.1 单实例与接管

- 已有宿主/MCP 时重复启动类 bat 直接退出 0，不新开窗口。
- 仅后台 `mcp-bg` 服务运行时，人工 `-mcp`/`-visible`/`-hidden` 会强制接管（旧后台 MCP 停止、新 owned MCP 启动，在途任务中断并提示）。
- 已有宿主时需 `-takeover` 显式替换；`install.bat` 活动期拒绝（exit 2）；`start-mcp.bat` 客户端入口豁免。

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

- **Chrome/CDP 未启动**：运行 `scripts\start.bat -visible`；不要占用 9024 端口。
- **未登录**：在 `scripts\start.bat -visible` 打开的专用 profile Chrome 中登录 chatglm.cn。
- **profile 改错**：运行 `scripts\start.bat -profile status` 查看解析；用 `scripts\start.bat -profile "<dir>"` 重新保存。
- **MCP 端口被占用**：MCP 固定 9030，请先停止旧服务再启动。

## 8. 安全与隐私

- 不要把 `config.json`、`output/`、Chrome profile、账号密码或访问令牌提交到仓库。
- 本工具只通过本机 Chrome 操作 chatglm.cn；文件内容上传到当前登录的 chatglm.cn 会话。
- 请遵守 chatglm.cn 的服务条款以及你所在组织的合规要求。
