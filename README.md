# Storyflow

[![License](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)

Storyflow 是一个基于 Bun workspace 的 AI Agent 工作台项目，支持桌面端和无头服务端两种运行形态。核心产品是 Electron 桌面应用，集成聊天会话、本地工作区、外部来源、技能、文件编辑、改动展示、自动化和写作项目工作流。

当前仓库主要面向源码开发、本地打包和自定义工作区流程。仓库内包含共享 RPC 服务、Pi SDK 子进程适配器、可复用 UI 包、Web 客户端、会话查看器，以及项目文件工作台。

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
- Node.js 22.12 或更高版本，用于安装 Electron runtime 和 Miniflare 原生 Worker/D1 验收。
- Git。
- Electron 相关包所需的 Node 兼容原生工具链。
- Python 3，仅用于文档工具 smoke test。
- 如果要打包 Electron 安装包，需要对应平台的构建工具。

本项目使用 Bun workspaces。安装、测试、构建和脚本执行都应使用 `bun`，不要使用 npm 或 pnpm。

## 快速开始

```bash
git clone https://github.com/JiuZhou-ailab/storyflow.git storyflow
cd storyflow
bun install
bun run electron:dev
```

生产形态的本地运行：

```bash
bun run electron:start
```

`electron:start` 会构建 Electron main process、preload scripts、renderer、内置资源，然后启动应用。

Electron 首次启动时下载运行时。需要预先下载时，安装依赖后在仓库根目录运行 `node node_modules/electron/install.js`。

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
| `bun run test` | 运行项目的全量 Bun 测试 |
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

在同一台机器上打开两个终端，都进入仓库根目录。终端 A 安装依赖并构建 Pi 子进程，然后生成随机令牌并启动服务端。保持服务端运行，把打印的临时文件路径复制到终端 B。

```bash
bun install
bun run server:build:subprocess
token_file=$(mktemp)
openssl rand -hex 32 > "$token_file"
echo "$token_file"
export CRAFT_SERVER_TOKEN="$(cat "$token_file")"
bun run server:start
```

常见环境变量：

| 变量 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `CRAFT_SERVER_TOKEN` | 是 | - | 客户端认证 Bearer token |
| `CRAFT_RPC_HOST` | 否 | `127.0.0.1` | 绑定地址 |
| `CRAFT_RPC_PORT` | 否 | `9100` | 绑定端口 |
| `CRAFT_RPC_TLS_CERT` | 否 | - | `wss://` 使用的 PEM 证书路径 |
| `CRAFT_RPC_TLS_KEY` | 否 | - | PEM 私钥路径 |
| `CRAFT_DEBUG` | 否 | `false` | 启用 debug 日志 |

## CLI 客户端

CLI 位于 `apps/cli`，运行 `bun run apps/cli/src/index.ts --help` 可查看完整命令。

在终端 B 把下面的路径替换为终端 A 打印的路径。读取令牌后即可删除临时文件。后续命令都在这个终端运行，复用同一组连接参数。

```bash
token_file='/替换为终端A打印的路径'
export CRAFT_SERVER_URL=ws://127.0.0.1:9100
export CRAFT_SERVER_TOKEN="$(cat "$token_file")"
rm "$token_file"

bun run apps/cli/src/index.ts ping
bun run apps/cli/src/index.ts workspaces
```

从 `workspaces` 输出的第一列复制目标工作区 ID。如果列表为空，先在服务端所在机器的 Storyflow 中创建工作区，再重新查询。

```bash
workspace_id='替换为工作区ID'
bun run apps/cli/src/index.ts --workspace "$workspace_id" sessions
```

从 `sessions` 第一列复制会话 ID。若没有会话，运行 `bun run apps/cli/src/index.ts --workspace "$workspace_id" session create`，使用返回的 `id`。发送消息前，确保服务端已配置可用的模型连接。

```bash
session_id='替换为会话ID'
bun run apps/cli/src/index.ts --workspace "$workspace_id" send "$session_id" "Summarize this workspace"
```

要让 Electron 连接同一服务端，在终端 B 运行 `bun run electron:start`。连接远程服务端时，将 `CRAFT_SERVER_URL` 和 `CRAFT_SERVER_TOKEN` 换成远程地址和对应令牌。

### 本地运行单条消息

完成依赖安装和 Pi 子进程构建后，`run` 会自行启动临时服务端，无需上述连接参数。首次配置默认的 Anthropic 连接时，先在当前终端设置 `ANTHROPIC_API_KEY` 或 `LLM_API_KEY`。使用 `--provider openai` 时，设置 `OPENAI_API_KEY` 或 `LLM_API_KEY`。

```bash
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

项目通过一条 Pi runtime 路径支持多种连接类型，包括 Anthropic API key、Claude Max/Pro OAuth、Google AI Studio、GitHub Copilot OAuth、OpenAI API key 和兼容的自定义 endpoint。Provider adapter 只负责模型与认证，不拥有另一套 Agent 生命周期。

连接配置保存在用户配置和凭据存储中，不写入仓库源码。

在本地桌面版的「设置 → AI → 连接」中，可以选择 **使用 ChatGPT 继续**，授权后用自己的 ChatGPT 套餐运行会话。推理请求从本机直接发送到 OpenAI；额度耗尽不会自动切换到付费 API。远程工作区、共享服务、自动化和外部消息入口不使用该连接。旧版 ChatGPT/Codex 授权不再可用，使用 ChatGPT 套餐需重新登录。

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

当前 GitHub release 只发布 macOS `.dmg` 和 Windows `.exe` 产物。macOS 产物按架构区分：Apple Silicon Mac 使用 `Storyflow-arm64.dmg`，Intel Mac 使用 `Storyflow-x64.dmg`。使用 Electron 45 构建的桌面端需要 macOS 13 或更高版本。打开错误架构的 macOS 产物，或在低于安装包要求的系统上运行，可能会看到系统提示此 Mac 不支持该应用。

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

本地发布预检（正式发版门禁及撤回步骤见 [发版手册](docs/release.md)）：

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

本项目使用 Apache License 2.0。详见 [LICENSE](LICENSE)。

第三方 SDK 和服务可能有各自条款；Pi SDK 及各模型 Provider 的使用受对应条款约束。
