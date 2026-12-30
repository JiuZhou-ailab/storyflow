# Storyflow

> 本页是能力门户的展示用介绍，不会随代码自动更新。开发与排查请以代码和仓库根目录的 README.md 为准。

[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](../../LICENSE)

## 简介

Storyflow 是面向写作与短剧创作的 AI Agent 工作台：在本地项目文件上跑多会话 Agent，完成编辑、改写、导出与自动化。它有桌面端和无头服务端两种形态；其他团队目前可以直接接入的是可自托管的无头服务端与命令行，托管模型、托管工具和短剧目录仍只在 Storyflow 产品内使用。

## 能力清单

| 编号 | 能力名称 | 对外形式 | 状态 | 文档 |
| --- | --- | --- | --- | --- |
| SF-1 | 无头 Agent 服务端与命令行 | 命令行（cli） | 可接入（available） | [docs/portal/api/headless-agent-runtime.md](api/headless-agent-runtime.md) |
| SF-2 | 短剧榜单与媒资目录 | HTTP、MCP | 产品内使用（internal） | - |
| SF-3 | 托管模型网关 | HTTP | 产品内使用（internal） | - |
| SF-4 | 托管搜索与网页抓取 | HTTP | 产品内使用（internal） | - |

internal 的能力还缺按调用方的身份、配额与对外契约，需要接入请联系 Owner 评估。

## 快速接入

1. **权限**：SF-1 为自托管，不需要申请；访问令牌由部署方自己生成。SF-2 到 SF-4 联系 Owner 申请评估，不要从仓库或他人处获取任何令牌。
2. **部署服务端**（从源码运行时需先构建 Pi 子进程）：

```bash
git clone https://github.com/JiuZhou-ailab/storyflow.git
cd storyflow
bun install
bun run server:build:subprocess
CRAFT_SERVER_TOKEN=<访问令牌> bun run server:start
```

3. **调用示例**（假数据，连接第 2 步启动的远程服务端；新启动的空服务端需先创建工作区，当前 CLI 暂无独立创建工作区子命令，首次初始化先通过 `invoke server:createWorkspace` 完成；`send` 需带 `--workspace` 以接收该工作区的流式事件）：

```bash
export CRAFT_SERVER_URL=wss://<服务地址>:9100
export CRAFT_SERVER_TOKEN=<访问令牌>

# 连通性检查（也可直接传 --url / --token）
bun run apps/cli/src/index.ts ping

# 首次初始化：创建工作区并取得工作区 ID（如已有工作区，可跳过此步改用 workspaces 查看现有 ID）
WORKSPACE_ID=$(bun run apps/cli/src/index.ts --json invoke server:createWorkspace '"demo"' | jq -r '.id')

# 建会话、发消息、清理
SESSION_ID=$(bun run apps/cli/src/index.ts --json --workspace "$WORKSPACE_ID" session create --name "demo" | jq -r '.id')
bun run apps/cli/src/index.ts --workspace "$WORKSPACE_ID" send "$SESSION_ID" "总结这个工作区里的章节结构"
bun run apps/cli/src/index.ts session delete "$SESSION_ID"
```

**本地一次性示例**（`run` 固定在本机临时拉起服务端，会忽略 `--url`/`--token`，需提供 `LLM_API_KEY`）：

```bash
LLM_API_KEY=<模型 API Key> bun run apps/cli/src/index.ts \
  run --workspace-dir ./demo-project "总结这个工作区里的章节结构"
```

完整参数、命令和退出码见 [SF-1 接口文档](api/headless-agent-runtime.md)。

## 能力边界

- SF-1 不提供托管实例、配额或 SLA；模型 API Key、并发与成本由部署方承担；底层 RPC channel 不承诺为稳定公开契约。
- SF-2 只读：不提供 SQL 或表结构，不做跨来源统一热度，分集不完整时不返回清单 URL，单次最多 100 条。
- SF-3 不负责模型选择与重试，可用模型按账号过滤。
- SF-4 每个调用主体限流：搜索 60 次/分钟、抓取 10 次/分钟。
- SF-1 的并发与限流：待补充。

## 错误码 / 常见问题

SF-1（命令行）：

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `Connection timeout` | 服务端没启动或不可达 | 确认服务端已启动、地址正确 |
| `AUTH_FAILED` | 令牌不对 | 确认与服务端的 `CRAFT_SERVER_TOKEN` 一致 |
| `PROTOCOL_VERSION_UNSUPPORTED` | 版本不一致 | 命令行和服务端更新到同一版本 |
| `No workspace available` | 还没有工作区 | 先用桌面端创建，或运行 `bun run apps/cli/src/index.ts --json invoke server:createWorkspace '"demo"'` |

SF-2（产品内，供参考）：400 参数不在白名单或越界（如 `unknown_query_parameter:*`、`limit_out_of_range`）；401 `unauthorized`；404 `ranking_snapshot_not_found` / `series_not_found`；409 `manifest_not_ready`（分集不完整）；502 `reelshort_search_unavailable`；503 `catalog_unavailable`。

SF-4（产品内，供参考）：429 `tool_rate_limited`，按 `Retry-After`（60 秒）后重试。

## 联系人

- Owner：派大星
- 飞书群：待补充
- 问题反馈：本仓库 GitHub Issues

---

以下为开发者文档。

## 项目能力

- **Electron 桌面应用**：支持多会话 Agent 工作、来源管理、文件编辑、Agent 改动展示和工作区导航。
- **无头服务端**：通过 WebSocket 远程运行会话和工具。
- **CLI 客户端**：用于脚本化访问无头服务端。
- **共享 UI 与协议包**：供 Electron、Web UI 和 Viewer 复用。
- **统一 Agent runtime**：会话执行统一由 Pi runtime 承担，模型与认证由 Provider adapter 处理。
- **写作工作区模式**：支持 Markdown 编辑、文件提及、行号、总字数、选区改写、导出和自动保存。
- **空白项目冷启动**：新项目不预设目录或方法，用户可从描述目标、导入内容、新建文件或选择 Skill 开始。
- **来源、技能和自动化**：支持 MCP server、REST API、本地文件、工作区指令和 Agent 原生集成。

## 仓库结构

```text
storyflow/
├── apps/
│   ├── cli/                 # 无头服务端的命令行客户端
│   ├── auth-broker-worker/  # 身份交换、D1 当前权限/撤销与能力令牌签发
│   ├── catalog-api/         # 多来源短剧榜单、媒资覆盖度与有序 OSS 分集清单
│   ├── edge-gateway/        # 公网单端口到独立 Docker 服务的路径路由
│   ├── electron/            # 主桌面应用：main、preload、renderer
│   ├── feedback-worker/     # 用户反馈入口：截图上传和 GitHub issue 创建
│   ├── marketing/           # Storyflow 官网和下载入口
│   ├── model-gateway-worker/# 托管模型能力与上游模型凭证隔离
│   ├── tool-gateway-worker/ # 托管工具能力与上游工具凭证隔离
│   ├── viewer/              # 共享会话记录查看器
│   └── webui/               # 无头服务端的浏览器客户端
├── packages/
│   ├── core/                # 共享底层类型和工具
│   ├── messaging-gateway/   # 消息网关集成
│   ├── messaging-whatsapp-worker/
│   ├── pi-agent-server/     # Pi AgentSession 的独立进程产品投影
│   ├── server/              # 独立无头服务入口
│   ├── server-core/         # RPC 传输、可复用 handler、平台契约
│   ├── session-tools-core/  # 多运行时共享的工具实现
│   ├── shared/              # 跨宿主契约与原语（协议、配置、来源、校验）
│   └── ui/                  # 共享 React UI、Markdown、diff、chat 组件
├── docs/
│   └── plans/               # 计划、实施验收与历史评估的统一索引
├── e2e/
│   ├── core/                # 桌面核心闭环：Agent 编辑不扰动用户 Git、重启恢复
│   └── perf/                # 大型合成工作区的 Electron 性能基线
├── scripts/                 # 构建、验证、发布和维护脚本
└── README.md                # 项目总览和开发入口
```

## 环境要求

- [Bun](https://bun.sh/) 1.3.14 或更高版本。
- Node.js 22 或更高版本，用于 Miniflare 原生 Worker/D1 验收。
- Git。
- Electron 相关包所需的 Node 兼容原生工具链。
- Python 3，仅用于文档工具 smoke test。
- 如果要打包 Electron 安装包，需要对应平台的构建工具。

本项目使用 Bun workspaces。安装、测试、构建和脚本执行都应使用 `bun`，不要使用 npm 或 pnpm。

## 快速开始

```bash
git clone https://github.com/JiuZhou-ailab/storyflow.git
cd storyflow
bun install
bun run electron:dev
```

生产形态的本地运行：

```bash
bun run electron:start
```

`electron:start` 会构建 Electron main process、preload scripts、renderer、内置资源，然后启动应用。

## 常用开发命令

| 命令 | 用途 |
| --- | --- |
| `bun install` | 安装 workspace 依赖 |
| `bun run electron:dev` | 以开发模式启动 Electron 应用 |
| `bun run electron:start` | 构建并运行 Electron 应用 |
| `bun run electron:build` | 构建 Electron main、preload、renderer、resources 和 assets |
| `bun run electron:dist:dev:mac` | 通过 runtime-staged 打包路径构建未签名的 macOS 开发包 |
| `bun run e2e:core` | 驱动真实 Pi 编辑（不改变用户 Git 状态）与重启恢复的 Electron 核心闭环 |
| `bun run release -- --platform=darwin --arch=arm64` | 运行版本检查、CI 验证和 runtime-staged 本地打包 |
| `bun run server:start` | 启动独立无头服务端，需先运行 `bun run server:build:subprocess` 构建 Pi 子进程 |
| `bun run server:dev` | 以 debug 设置启动无头服务端 |
| `bun run webui:dev` | 启动浏览器客户端 |
| `bun run viewer:dev` | 启动会话查看器 |
| `bun run marketing:dev` | 启动 Storyflow 官网 landing 页面 |
| `bun run skills-market:verify` | 验证独立 Skills Registry 的在线包可被客户端校验、导入并发现 |
| `bun run typecheck:all` | 对主要 packages 和 apps 做类型检查 |
| `bun test` | 运行 Bun 测试 |
| `bun run validate:ci` | 运行更完整的验证套件 |
| `bun run lint:i18n:coverage` | 检查字面量 i18n key 是否存在 |

## 桌面应用

Electron 应用位于 `apps/electron`。

关键路径：

```text
apps/electron/src/main/       # Main process、应用生命周期、窗口、本地 handlers
apps/electron/src/preload/    # 暴露给 renderer 的 context bridge
apps/electron/src/transport/  # Channel map 和 RPC client bridge
apps/electron/src/renderer/   # React UI、shell、chat、写作工作区
apps/electron/resources/      # 运行时脚本和打包资源
```

常用命令：

```bash
bun run electron:build:main
bun run electron:build:preload
bun run electron:build:renderer
bun run electron:build
bun run electron:start
```

开发日志通常写入 Electron 日志目录：

```text
~/Library/Logs/Storyflow/main.log
```

设置 `CRAFT_APP_NAME` 后，日志目录名会随应用名改变。

正式版不写 `main.log`，只写结构化诊断日志 `logs/diagnostics.jsonl`（位于 Electron userData 目录）。它记录模型调用、
工具起止、重试、停止、子进程退出和 warn 以上日志的调用点，不含正文、命令、路径和文件名；
当前文件加 3 个轮转文件，每个最多 5 MB。字段白名单见
`packages/shared/src/agent/backend/pi/diagnostics.ts`。设置 `CRAFT_DISABLE_FILE_LOG=1` 可关闭。

## 写作工作区

项目文件是一等工作区，支持：

- 新项目以空白文件夹启动，不自动创建领域目录、模板文件或 Git 仓库。
- 真实文件树中的新建、导入、移动、重命名和删除。
- 带行号和总字数的 Markdown 稿件编辑。
- 面向作者的章节、规划文件标签。
- 按展示名进行 `@file` 提及，同时保留真实文件路径。
- 选区改写：直接编辑当前文档，而不是走普通聊天转录流程。
- Agent 工具调用改动的只读摘要与多文件 diff 展示；文本自动保存，与磁盘冲突时由用户选择保留哪一版。
- 按真实文件或文件夹显式选择导出，并保留原目录结构。

项目文件与写作编辑逻辑位于：

```text
packages/shared/src/writing/
packages/shared/src/workspaces/
apps/electron/src/renderer/components/workspace/
apps/electron/src/renderer/components/writing/
```

## 无头服务端

独立服务端可以在没有 Electron UI 的情况下运行 Agent 会话和工具。

```bash
bun run server:build:subprocess
CRAFT_SERVER_TOKEN=<访问令牌> bun run server:start
```

访问令牌由部署方自行生成（例如用 `openssl rand -hex 32`），不要提交到仓库。

常见环境变量：

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `CRAFT_SERVER_TOKEN` | 是 | - | 客户端认证用的访问令牌 |
| `CRAFT_RPC_HOST` | 否 | `127.0.0.1` | 绑定地址 |
| `CRAFT_RPC_PORT` | 否 | `9100` | 绑定端口 |
| `CRAFT_RPC_TLS_CERT` | 否 | - | `wss://` 使用的 PEM 证书路径 |
| `CRAFT_RPC_TLS_KEY` | 否 | - | PEM 私钥路径 |
| `CRAFT_DEBUG` | 否 | `false` | 启用 debug 日志 |

让 Electron 应用连接远程服务端：

```bash
CRAFT_SERVER_URL=wss://<服务地址>:9100 \
CRAFT_SERVER_TOKEN=<访问令牌> \
bun run electron:start
```

## CLI 客户端

CLI 位于 `apps/cli`，用于访问无头服务端。

```bash
bun run apps/cli/src/index.ts --help
bun run apps/cli/src/index.ts --url wss://<服务地址>:9100 --token <访问令牌> ping
```

常见命令：

```bash
bun run apps/cli/src/index.ts workspaces
bun run apps/cli/src/index.ts sessions
bun run apps/cli/src/index.ts send <session-id> "Summarize this workspace"
bun run apps/cli/src/index.ts run --workspace-dir . "Inspect this repository"
```

## 运行时数据

本地用户数据存放在：

```text
~/.craft-agent/
├── config.json
├── credentials.enc
├── preferences.json
├── workspaces/
└── sessions/
```

写作工作区还可能包含项目文件、skills、`craft-writing.json` 和 `craft-pack-lock.json`。Storyflow 不在项目内创建 git 仓库。

## LLM Provider

项目通过一条 Pi runtime 路径支持多种连接类型，包括 Anthropic、Claude Max/Pro OAuth、Google AI Studio、ChatGPT/Codex OAuth、GitHub Copilot OAuth、OpenAI 和兼容的自定义 endpoint。Provider adapter 只负责模型与认证，不拥有另一套 Agent 生命周期。

连接配置保存在用户配置和凭据存储中，不写入仓库源码。

## 来源、技能和自动化

- **Sources**：连接 MCP server、REST API、本地文件和服务集成等外部系统；Craft 全局默认保存在 `~/.craft-agent/sources/`（不再写入共享的 `~/.agents/`），工作区内同名配置可覆盖。
- **Skills**：由 Pi 从用户级与项目级目录解析；内容创作 Skills 默认安装到当前项目的 `.pi/skills/`，通用工具可由用户显式选择用户级范围。第一方 Skills Market 提供上传文件预览、AI 审核发布结果、安装链接与项目级校验安装；已安装条目保留在市场中，可直接创建带 Skill 的任务草稿。Market 不参与运行时执行。
- **Automations**：可根据标签、计划任务、工具事件、权限变化和会话生命周期创建或更新会话。

这些系统的跨宿主契约与校验位于 `packages/shared/src`（成员资格标准见其 README），运行时连接池等单宿主实现位于对应宿主包，可复用服务端 handler 位于 `packages/server-core/src/handlers/rpc`。

## 验证策略

开发中优先使用聚焦检查：

```bash
bun test path/to/test.ts
cd apps/electron && bun run typecheck
cd packages/shared && bun run tsc --noEmit
```

发布前使用更完整检查：

```bash
bun run check-version
bun run typecheck:all
bun run validate:ci
bun run electron:build
```

打包命令：

```bash
bun run electron:dist:dev:mac -- --arch=arm64
bun run electron:dist:dev:mac -- --arch=x64
bun run electron:dist:dev:win
```

当前 GitHub release 只发布 macOS `.dmg` 和 Windows `.exe` 产物。macOS 产物按架构区分：Apple Silicon Mac 使用 `Storyflow-arm64.dmg`，Intel Mac 使用 `Storyflow-x64.dmg`，并且 Electron runtime 需要 macOS 13.0 或更高版本。打开错误架构的 macOS 产物，或在 macOS 11 及更早系统运行，可能会看到系统提示此 Mac 不支持该应用。

### macOS 安全提示

在 macOS 应用使用 Developer ID 证书签名并通过 Apple notarization 之前，macOS Gatekeeper 可能会提示 Apple 无法验证 Storyflow 是否包含恶意软件或是否会影响隐私。下面步骤只适用于从官方 GitHub release 页面下载的 Storyflow。

打开应用：

1. 打开 `System Settings`。
2. 搜索 `Security`，进入 `Privacy & Security`。
3. 滚动到 `Security` 区域。
4. 找到被拦截的 `Storyflow` 条目。
5. 点击 `Open Anyway` 并确认。

长期发布方案是 Developer ID 签名加 Apple notarization。这个手动批准步骤只是未签名或未公证构建的临时绕过方式。

根打包脚本会调用 `apps/electron/scripts` 下的平台构建脚本，确保内置 `uv`、Bun、SDK binary、ripgrep 和辅助子进程等运行时资源在 `electron-builder` 执行前完成 staging。不要直接从仓库根目录运行裸 `electron-builder` 命令作为 release 路径。

完整本地发布门禁：

```bash
bun run release -- --platform=darwin --arch=arm64
```

## 开发注意事项

- Electron IPC/RPC channel 的完整链路：在 `packages/shared/src/protocol/channels.ts` 声明，在 `packages/shared/src/protocol/routing.ts` 分类（`CHANNEL_ROUTING` 表，`satisfies` 保证新 channel 必须分类），在 `apps/electron/src/transport` 映射，在 `apps/electron/src/shared/types.ts` 类型化，并在对应 handler package 中注册。
- CORE system handler 唯一实现在可复用的 `server-core`；Electron main 只保留 GUI handler（update / menu / notification / badge / window focus 等 OS 能力）。新增 channel 时按 `routing.ts` 分类注册一次即可；`server-core` 的 routing-coverage 测试与 Electron 的 registration 测试会自动校验注册集合与契约一致。
- 不要提交生成文件或仅运行时文件，尤其是 `.playwright-mcp/`、打包后的 `dist/` 输出、日志和本地凭据。
- 添加新依赖前，优先使用本地 helper package 和已有抽象。
- 根文档应与实际 package 布局和支持命令保持一致。

## 许可证

本项目使用 Apache License 2.0。详见 [LICENSE](../../LICENSE)。

第三方 SDK 和服务可能有各自条款；Pi SDK 及各模型 Provider 的使用受对应条款约束。
