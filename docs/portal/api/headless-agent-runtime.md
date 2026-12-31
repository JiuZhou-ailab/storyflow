# 无头 Agent 服务端与命令行（SF-1）

在自己的机器或服务器上运行 Storyflow 的 Agent 会话与工具，用 `craft-cli` 脚本化调用。服务端与命令行都在开源仓库里，不依赖 Storyflow 托管服务。

## 接入方式

- 形式：命令行（`craft-cli`），底层通过 WebSocket（`ws://` 或 `wss://`）与服务端通信。
- 鉴权：服务端启动时设定访问令牌 `CRAFT_SERVER_TOKEN`，客户端用同一个值连接。令牌由部署方自行生成和保管，不要写进代码或文档。
- 模型：由部署方自备模型 API Key（命令行参数 `--api-key` 或环境变量 `LLM_API_KEY`，也会读取各 Provider 自己的环境变量）。
- 托管实例、权限申请：本能力为自托管形态；需要协助时联系 Owner。

## 环境要求

- Bun 1.3.14 或更高版本、Git。
- 只使用 `bun` 安装和运行，不使用 npm 或 pnpm。

## 安装

```bash
git clone https://github.com/JiuZhou-ailab/storyflow.git
cd storyflow
bun install

# 直接运行
bun run apps/cli/src/index.ts --help

# 或链接为全局命令
cd apps/cli && bun link
craft-cli --help
```

## 启动服务端

从源码运行时，先构建 Pi 子进程，再启动服务端：

```bash
bun run server:build:subprocess
CRAFT_SERVER_TOKEN=<访问令牌> bun run server:start
```

| 环境变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `CRAFT_SERVER_TOKEN` | 是 | - | 客户端连接用的访问令牌 |
| `CRAFT_RPC_HOST` | 否 | `127.0.0.1` | 绑定地址 |
| `CRAFT_RPC_PORT` | 否 | `9100` | 绑定端口 |
| `CRAFT_RPC_TLS_CERT` | 否 | - | 启用 `wss://` 的 PEM 证书路径 |
| `CRAFT_RPC_TLS_KEY` | 否 | - | PEM 私钥路径 |
| `CRAFT_DEBUG` | 否 | `false` | 打开调试日志 |

## 连接参数

| 参数 | 环境变量 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `--url <ws[s]://...>` | `CRAFT_SERVER_URL` | - | 服务端地址 |
| `--token <令牌>` | `CRAFT_SERVER_TOKEN` | - | 访问令牌 |
| `--workspace <id>` | - | 自动取第一个（`send` 需显式指定） | 工作区 ID；`send` 需传此参数绑定工作区以接收流式事件 |
| `--timeout <ms>` | - | `10000` | 普通请求超时 |
| `--send-timeout <ms>` | - | `300000` | `send` 命令超时 |
| `--tls-ca <path>` | `CRAFT_TLS_CA` | - | 自签名证书的 CA |
| `--json` | - | `false` | 输出原始 JSON，便于脚本处理 |

命令行参数优先于环境变量。

## 命令

| 命令 | 作用 |
| --- | --- |
| `ping` / `health` / `versions` | 连通性、凭据存储健康、运行时版本 |
| `workspaces` / `sessions` / `connections` / `sources` | 列出工作区、会话、模型连接、来源 |
| `session create [--name <n>] [--mode <m>]` | 创建会话 |
| `session messages <id>` / `session delete <id>` | 读取会话消息 / 删除会话 |
| `send <session-id> <message>` | 发送消息并流式输出结果；也可从标准输入读取 |
| `cancel <id>` | 取消正在处理的会话 |
| `run <prompt>` | 本地一次性运行：自动拉起本地服务端、建会话、发送、输出后退出（忽略 `--url`/`--token`） |
| `--validate-server` | 对服务端跑一遍集成自检（会临时创建并清理会话、来源和技能） |
| `invoke <channel> [json]` / `listen <channel>` | 直接调用底层 RPC channel / 订阅推送事件（高级用法，channel 不承诺稳定） |

`run` 的常用参数：`--workspace-dir <path>`、`--source <slug>`（可重复）、`--output-format text|stream-json`、`--mode <mode>`（默认 `allow-all`）、`--provider`、`--model`、`--api-key`、`--base-url`。

## 请求示例（假数据）

新启动的空服务端需先创建工作区；当前 CLI 暂无独立创建工作区子命令，首次初始化先通过 `invoke server:createWorkspace` 完成（如已有工作区，可跳过创建步骤，改用 `craft-cli --json workspaces` 查看现有 ID）：

```bash
export CRAFT_SERVER_URL=wss://<服务地址>:9100
export CRAFT_SERVER_TOKEN=<访问令牌>

# 连通性检查（也可直接传 --url / --token）
craft-cli ping

# 首次初始化：创建工作区并取得工作区 ID
WORKSPACE_ID=$(craft-cli --json invoke server:createWorkspace '"demo"' | jq -r '.id')

# 建会话、发消息、清理
SESSION_ID=$(craft-cli --json --workspace "$WORKSPACE_ID" session create --name "demo" | jq -r '.id')
craft-cli --workspace "$WORKSPACE_ID" send "$SESSION_ID" "总结这个工作区里的章节结构"
craft-cli session delete "$SESSION_ID"

# 本地一次性运行（自动拉起本地服务端，忽略 --url/--token，需提供 LLM_API_KEY）
LLM_API_KEY=<模型 API Key> craft-cli run --workspace-dir ./demo-project "列出所有 Markdown 文件"
```

## 输出与退出码

`send` 订阅会话事件并输出到标准输出：

| 事件 | 输出 | 退出码 |
| --- | --- | --- |
| `text_delta` | 文本流式输出 | - |
| `tool_start` | `[tool: 名称]` 标记 | - |
| `tool_result` | 工具输出（截断到 200 字符） | - |
| `error` | 输出到标准错误 | 1 |
| `complete` | 结束 | 0 |
| `interrupted` | 被中断 | 130 |

## 错误与排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Connection timeout` | 服务端没启动或不可达 | 确认服务端已启动、地址正确 |
| `AUTH_FAILED` | 令牌不对 | 确认与服务端的 `CRAFT_SERVER_TOKEN` 一致 |
| `PROTOCOL_VERSION_UNSUPPORTED` | 版本不一致 | 把命令行和服务端更新到同一版本 |
| `WebSocket connection error` | 网络或 TLS 问题 | 自签名证书用 `--tls-ca` |
| `No workspace available` | 还没有工作区 | 先用桌面端创建，或运行 `craft-cli --json invoke server:createWorkspace '"demo"'` |

## 限制

- 不提供托管实例、配额或 SLA；并发、资源与成本由部署方承担。
- 默认只绑定 `127.0.0.1`；对外暴露时请启用 TLS 并妥善保管令牌。
- `run` 默认权限模式为 `allow-all`，Agent 可在工作区内执行工具（包括命令行），只对可信目录使用。
- 底层 RPC channel 随版本演进，脚本请优先使用上面列出的正式命令（当前仅空服务端首次创建工作区需临时调用 `invoke server:createWorkspace`）。
- 服务端可承载的并发会话数、限流：待补充。
