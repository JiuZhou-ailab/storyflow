# 启动恢复验收（Spec #45）

本单覆盖 Product Host 的配置、数据所有权、bootstrap/stop 与 Electron 原生恢复。
普通桌面仍按 shell → Agent 两阶段启动；Workspace readiness 不提升为全局门。

## 自动化入口

| 检查 | 命令 | 观察边界 |
| --- | --- | --- |
| 配置、回滚、停止、TLS | `bun test ./packages/server-core/src/bootstrap/startup-recovery.isolated.ts` | 真实文件、socket 与共享 bootstrap/stop |
| 活 owner、崩溃恢复、PID 复用、身份查询不可用、确认后接管、损坏标记移出保留、释放中重试、旧代 release | `bun test ./packages/server-core/src/bootstrap/server-lock.isolated.ts` | 真实进程、OS 存活端点和历史格式 |
| 页面/preload/renderer/模块加载失败、恢复参数只使用一次 | `bun e2e/core/native-startup.ts` | 真实 Electron，受控缺失资源与原生 relaunch；不是发行安装包证明 |
| 原生入口配置/权限/owner/TLS 失败 | `bun e2e/core/startup-faults.ts` | 构建后的完整应用入口；用 headless 错误退出避免人工关闭对话框 |
| 相同 profile 连续重启 | `bun e2e/core/startup-recovery.ts` | 真实首屏、会话与文件面板 |
| 发行包核心闭环 | `CRAFT_E2E_ELECTRON_BIN=<exe> bun run e2e:core` | 实际发行可执行文件与本地模型 stub |

窗口测试前运行 `bun run electron:build`。测试使用临时数据，不调用付费模型。
`startup-faults.ts` 也接受 `CRAFT_E2E_ELECTRON_BIN`。

Windows release job 在上传资产前执行 `scripts/verify-windows-startup.ps1`，安装当前 NSIS，
通过安装器创建的快捷方式验证首屏、二次启动、正常退出重开和强制结束后重开；再使用独立
Host/profile 从上一个已发布安装器升级到当前安装器。升级链中不删锁、不换 profile。
升级重启通过后，仅 PR 额外运行安装后的桌面功能测试。PR 和 Windows 发版都会在卸载前停止应用，
并在卸载后、重装后分别确认启动日志中的标记仍在，且仍能通过自由对话目录的 Junction 读到原文件内容。
CDP 必须看到可见应用页面并成功执行工作区 RPC；进程存在或出现任意窗口均不算成功。
二次启动须先完成进程交接，再通过首个 owner 已验证的 CDP endpoint 检查页面和正常退出；
重复进程可能覆盖 profile 的 `DevToolsActivePort`，真正重启时才重新发现 endpoint。
验收只允许在临时 CI runner 执行；证据作为 `windows-startup-evidence` 上传。
共享 bootstrap 合同还在 Windows、macOS、Linux 的 validate matrix 执行。
触及启动相关路径的 PR 还运行 `windows-startup.yml`，复用同一构建器与安装验收脚本，
将 `windows-pr-startup-evidence` 保存为 CI artifact；该工作流只有读取仓库和发布记录的权限。

## Windows 现场 QA

1. 记录应用版本、安装器版本、Windows 版本、安装或覆盖升级入口、快捷方式或 exe 启动入口。
2. 首次失败时复制原生诊断回执。它包含诊断 ID、阶段、分类、平台、版本与可用的 owner PID，
   不包含配置全文、token、文档内容、路径或任意异常堆栈。落盘位置为 Electron userData 的
   `logs/startup.jsonl`，最多保留当前和一个轮转文件。
3. 对照错误原因执行界面动作。owner 身份未知时不删锁、不结束不明进程；损坏配置仅通过
   显式选择的有效备份恢复。旧文件保留为 `config.json.damaged-*`，没有备份不创建空 registry。
4. 再启动后确认窗口可见、Project ID 和真实文件不变；最小化后重复启动会显示原窗口，
   外接屏断开后窗口仍可见。确认正常退出和强制结束后各重开一次。
5. 启用 TLS 时验证实际 WSS 连接；缺少私钥、证书过期或主机名不匹配时必须失败，不能
   观察到明文监听。用于本地桌面的证书须覆盖监听地址或 loopback/localhost。

## 证据限制

PR #47 的隔离分支使用 CI 固定的 Bun 1.3.14 验证共享 bootstrap/stop、模型刷新停止、
会话尾部落盘与重启参数；关闭完成后还验证原端口可重新绑定。TLS 合同使用真实 Node 客户端，
避免把 Bun 的 HTTP 实现当作 Electron 的客户端。
`typecheck:all`、完整 Electron 构建及资源校验通过；真实 Electron 的 native-startup、
startup-faults（含实际 WSS preload）、core 与相同 profile 的 startup-recovery 均有本机通过证据。
完整测试和三平台 matrix 的最终状态以 PR 最新提交的检查结果为准，历史工作区的通过数不能替代它。

2026-09-21 本机为 macOS；原生故障注入和连续重启有实际执行证据。
Windows NSIS 安装升级与 Linux/Windows matrix 在本机不能执行，需 CI 提供证据；
PR 的共享合同 matrix 不等同于 release job 的真实安装升级验收。
用户原始 Windows 故障的弹窗原文、安装版本与 owner 状态仍未取得，不能认定现场已归因。
在 Windows 原生验收通过前，不关闭 #45，也不将本地构建通过称为修复版本已发布。

## Windows 自由对话存储断开（#383）

若出现 `mkdir ...\.craft-agent\runtime\free` 的 `ENOENT`，先保存工作并完全退出 Storyflow。
不要卸载、删除链接、重置配置或新建空目录覆盖原位置。先复制留存
`%APPDATA%\Storyflow\logs`、现有的 `free-conversation-storage.json` 和可访问的原数据、备份目录。
默认配置下在 PowerShell 执行以下只读检查（自定义配置目录时替换第一行）。

```powershell
$root = Join-Path $env:USERPROFILE '.craft-agent'
Get-ChildItem -LiteralPath (Join-Path $root 'runtime') -Force |
  Where-Object Name -eq 'free' | Format-List FullName,Attributes,LinkType,Target
Test-Path -LiteralPath (Join-Path $root 'runtime\free') -PathType Container
$record = Join-Path $root 'free-conversation-storage.json'
if (Test-Path -LiteralPath $record) { Get-Content -LiteralPath $record -Raw }
```

- 若 `LinkType` 是 `Junction` 或 `SymbolicLink`，核对 `Target` 指向的磁盘、盘符和目录。
  若目标不可访问，接回原盘、恢复原盘符或把确认过的原文件夹完整放回原路径。
  `backupPath` 可能只有迁移当时的数据，`pendingPath` 可能尚未启用，不能直接当作当前目录。
- 若链接目标不明、路径是普通文件、权限异常、记录里有 `phase: switching` 或只找到备份，
  保留原状，向支持人员提供脱敏后的检查结果和诊断回执，避免覆盖较新的会话。
- 恢复后重新打开 Storyflow。若修复版仍在运行，保存工作后在「设置 → 自由对话存储」
  点「重启并重新连接」。核对历史对话和文件后再新建对话。原盘离线时修复版仍能使用项目对话。

正式版不写 `main.log`；`logs/diagnostics.jsonl` 只有不含正文的运行记录。查看 `logs/startup.jsonl` 中 `stage=free-conversation-storage` 的记录，
其中 `code=ENOENT` 和 `syscall=mkdir` 表示创建目录失败，单凭错误码无法确认目标为何不可用。
构建后用 `bun e2e/core/free-conversation-storage.ts` 验证断盘、设置入口、回执及接回原盘后的历史。
