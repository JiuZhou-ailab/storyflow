# ADR 0018: Storyflow 作为 Pi Runtime Projection

状态：Accepted
日期：2026-08-04
修订：2026-08-16、2026-08-31、2026-09-23、2026-12-29

## 背景

Storyflow 已使用 Pi `AgentSession`，但资源加载仍把 `agentDir` 放进单个 Storyflow
会话目录、使用内存 Settings，并通过 `noExtensions` 关闭 Pi Extension。这让
`pi install`、用户 package 配置和 Agent 实际加载结果形成两个事实源，也迫使
Storyflow 重复维护 Pi 已拥有的发现规则。

Storyflow 的长期价值是内容创作产品、Workspace、协作和云端 Host，不是另一套
Agent runtime。产品必须投影 Pi 的公共契约，而不是镜像 Pi 的内部类或 TUI。

## 决策

- Pi `AgentSession` 是唯一 Agent Runtime，拥有会话树、compaction、retry、
  Extension 生命周期、Skill/Prompt/Theme/Context 发现和 Provider 协议。
- Pi 的 retry settings、Provider retry classifier、queued continuation、abort 与 settlement
  是同一个状态机。Storyflow 不覆盖 retry 次数，不改写错误来诱导 retry，也不根据静默时长
  猜测失败；产品层只保留 12 小时绝对安全上限，具体 Provider/Tool 超时归各自原生生命周期。
- Pi 的 canonical `agentDir`、file-backed `SettingsManager` 与 `DefaultResourceLoader`
  是用户资源、package 和 Extension 的唯一运行时事实源。Storyflow 只通过 Pi 公开导出
  且文档化的契约面消费：`createAgentSession` options、`ResourceLoader` 接口、
  `DefaultResourceLoader` 公开构造参数、`SettingsManager` 公开方法。禁止继承 Pi 的
  实现类（组合优于继承），禁止 import Pi 未在主入口导出的内部模块。package 源的
  增删通过 `SettingsManager.getPackages/setPackages` 表达，不直接操作
  `DefaultPackageManager`。
- Pi 的 System Prompt builder 是最终提示装配权威。Storyflow 只通过
  `DefaultResourceLoader.systemPromptOverride` 提供不可缺失的产品基础契约；用户全局指令、
  项目 `AGENTS.md` / `CLAUDE.md`、Skills、日期与工作目录仍由 Pi 原生装配。Storyflow 只用
  Pi 的 `before_agent_start` hook 把每轮 Host 策略投影为临时 system prompt，并用 `context`
  hook 把路径、Source 与文件事实作为非持久数据投影到当前用户消息；不得把策略降级为用户文本、
  污染会话历史，或手工复制 Pi 已装配的资源。
- Storyflow Session 的持久化目录继续由显式 `PiSessionManager` 隔离；不得再借用
  `agentDir` 表达会话隔离。
- 每个 Storyflow Session 只持有一个 Pi runtime。主 chat 与 Pi 原生的临时 `llm_query`
  可共享稳定的运行时 lease；创建、配置刷新、Source 更新、rewind 与销毁使用独占边界，
  并等待所有兼容操作释放 lease。删除和凭据撤销先失效旧代，排队中的后台操作不得重建
  或持久化已关闭的 Session；异步操作不得把裸 `AgentInstance` 带出对应边界。
- Storyflow 只保留 Product Host 能力：OS/Electron 生命周期、Workspace 与项目身份、
  内容与协作数据、产品导航、Host 工具权限、远端传输，以及模型凭据和 endpoint 注册。
- 两者只通过无策略的 typed Boundary Protocol 连接：Storyflow 向 Pi 提供不可变上下文、
  capability、凭据和显式用户命令；Pi 向 Storyflow 返回事实事件与相关结果。协议层不得把错误
  翻译成 retry/replay/abort/settlement，也不得制造 Pi 原生事件。
- Storyflow 必须按原始顺序增量投影 Pi 的可渲染 Assistant Content Block：reasoning 使用既有的
  intermediate assistant message，visible text 使用 response message。模型尚未完成的 tool arguments
  不是产品事实；工具活动只从 Pi 的 execution lifecycle 投影，不由 Host 猜测或提前创建。
- Pi `AuthStorage` 负责 OAuth 刷新与并发锁；Storyflow 只提供初始凭据，并把 Pi 返回的
  轮换凭据持久化到产品凭据存储，不实现第二套 Provider 刷新器。
- Storyflow 托管模型 token 是 Product Host capability，不伪装成第二套 Agent 认证状态机。
  Host 可在显式请求前预检并把轮换 token 推送给 Pi；请求中途失效时只为下一次显式请求刷新，
  不销毁 Agent、不删除消息、不自动重放当前 turn。
- Storyflow 不再按 Provider 选择 Agent Runtime，也不保留单实现 factory。Anthropic、
  OpenAI、Bedrock 与 custom endpoint 都只是 Pi 的模型/认证 Provider。
- Web Search 是独立 Host capability，只使用自己的 AnySearch 凭据或无凭据的 fallback；
  不复用模型 Provider 的 API key/OAuth token，也不在 Storyflow 复制其私有搜索协议。
- Storyflow 的 UI 和 RPC 只投影 Pi 的公共 state、event、command、diagnostic 和资源契约；
  不复制 Pi 的状态机，不依赖 TUI component，也不建立第二套 Extension registry。
- Storyflow Source 激活只改变下一轮可用 capability。它不得中断当前 Pi turn、发出自动重试
  effect，或重放原始用户消息；当前工具调用按现有授权结果完成或失败。
- Pi 内置 read/bash/edit/grep/find/ls 使用 SDK 原生实现。Storyflow 工具和权限通过 Pi 官方
  registry/Extension hooks 注入；内置覆盖只有两项，执行仍委托 SDK 原生实现：
  - create-only write 数据安全契约，防止无损恢复之前覆盖已有文件。
  - bash 超时契约（#690）：Pi 的 `timeout` 没有默认值，一条卡住的命令会占住整轮，因此缺省
    300 秒、上限 3600 秒，并在超时结果里说明原因。它以 inline Extension 注册，主会话与
    Subagent Run 共用；用户 Extension 自带的 `bash`（沙箱、SSH 等）仍然优先，不经 `customTools`
    顶替。Pi 提供可配置的默认超时后移除。
- 工具同名覆盖是 Pi 的职责，不是 Storyflow 的。`createAgentSession` 保证 `customTools`
  对同名 Extension 工具的优先权（0.84.4 起已验证）；Storyflow 不维护保留工具名列表、
  包级 denylist 或加载期冲突断言。全局 Extension 与产品工具重名时静默由产品工具胜出，
  仅记录诊断日志，不使子进程启动失败。
- Pi 会话树是 rewind/branch 的运行时事实源；Storyflow 只在 Pi Session 中保存稳定的
  产品消息边界，并在树导航成功后原子裁剪自己的消息投影。不存在边界映射时安全拒绝，
  不用易漂移的消息序号猜测。
- Pi `navigateTree()` 的 leaf 只存在内存中；Storyflow 在目标 leaf 下追加一个不进入模型上下文
  的 Pi custom entry，使重启后的 `continueRecent()` 仍恢复同一条活动分支。
- 对真实 Agent turn，`agent_settled` 是唯一完成信号；`agent_end` 只表示 Pi 内部一轮运行结束，
  不得绕过 Pi 原生 retry、compaction 或 queued continuation 提前关闭请求。未启动 Agent 的
  Extension command 或 prompt preflight failure 使用相关 `prompt_result` 关闭 Host 请求，不能
  伪造 `agent_settled`。
  取消后 Pi 在限定时间内仍未结算时，Host 同样不伪造 `agent_settled`，而是停止该子进程，
  由进程退出关闭请求；子进程退出前不启动替代进程。
- Storyflow 旧 Skills 目录暂作为显式兼容输入；旧 Extensions 不再扫描或执行。新 package
  安装、启停、更新和删除走 Pi package/settings 契约。兼容输入不成为新的写入目标。
- 用户级 Pi Extensions 默认加载。项目级可执行 Extensions 必须经过明确的 Host 授权
  投影后才可信；在该交互闭环完成前保持不信任。项目 Skills 仍由第二个只读的 Pi
  `DefaultResourceLoader` 加载，避免 Pi 的统一 project trust 开关误伤非执行资源。
- Storyflow 启动和 resource reload 不修改 Pi 用户 package 列表或 npmCommand。
  0.18.x 的 pi-rewind 移除迁移已退出；用户当前配置的 package 由 Pi 原生加载，
  产品不自动补回历史已移除项。npm 执行命令遵循用户配置或 Pi 原生缺省；打包环境
  不通过写全局设置强制选择 Bun。用户显式修改资源配置仍可走 Pi settings 契约。
- 工具为空、无持久状态的内部 mini-completion 与受限 Subagent Run 可以显式关闭
  Extensions/Skills，避免重复执行副作用；它们不是用户主会话的生态入口。

## 后果

`pi install npm:<package>` 写入的用户 package 能被 Storyflow 主 AgentSession 直接解析；
Pi 升级 package、Extension 或资源规则时，Storyflow 不再同步一套扫描器。代价是桌面端
只投影 Pi RPC 可表达的 `select`、`confirm`、`input`、`notify`；TUI-only custom component
不属于跨 Host 的稳定契约。Pi 子进程发布为 Bun compiled binary，使用 Pi 官方的 virtual
module loader 向 npm Extension 提供 Pi API；普通单文件 JS bundle 不满足该加载契约。
旧会话没有产品边界映射时仍可走 Storyflow 自身的消息 rewind，但 Extension 发起的树导航
会明确拒绝，避免把 Pi 树与产品消息裁成两个不一致的事实版本。
历史文件中的 `agentRuntime: "claude-sdk"` 只作为读取期迁移标记存在；第一次进入 Pi 时
丢弃不兼容的旧 runtime 指针，并由持久化的产品消息一次性重建 Pi 上下文，不存在对应执行路径。

本 ADR 修订 ADR 0006 的全局资源根与 Extension 隔离决策，并修订 ADR 0011 中
Storyflow-only Extension 的决策。ADR 0016 的 Provider Protocol 所有权保持不变。

## 托管模型选择扩展（Spec #41）

托管连接可以安装受信任的模型选择 Extension：在 awaited `agent_end` 中通过公开
`AgentSession.setModel` 选择同协议候选，在 `before_agent_start` 绕过冷却模型，在
`agent_settled` 恢复首选。它只读取公开 retry settings/状态，不调用 `prompt`/`continue`，
不重写 assistant 错误、历史、请求体或工具结果，不增加 retry budget。候选来自共享
managed catalog，使用显式 `fallbackCapabilities` 及当前注册模型共同验证能力；
SDK 合成默认值不构成能力证据。没有兼容候选就交还 Pi 原生终态。

每个 AgentSession 独立创建扩展入口，状态跨同一 session 的 resource reload 保留。
主会话、Free Conversation、Subagent Run 和非固定模型的托管临时查询复用该入口。
后台摘要、compaction 和 branch summary 不参与。Pi 上游尚未提供的错误 header、
原生 session backoff 和并发模型选择修复以版本固定 Bun patch 维护；退出条件及真实
Session 回归测试见 `packages/pi-agent-server/patches/README.md`。

## 长任务预算与结果契约（#43）

Pi 0.87.1 的原生压缩阈值、近期窗口和摘要预算作为缺省；用户显式 settings
继续优先。#48 退役 #43 的 80% / 32,000 / 8,192 压缩默认值；maxSummaryTokens
仅保留用户已显式设置的上限，不提供产品缺省。主会话和 Subagent Run 使用真实模型能力与 Pi 原生输出策略；call_llm
保留普通 8,192、longOutput 16,384 及显式最高 32,768 的公开业务预算。
显式 maxTokens 必须包含 thinking，不能被底层适配器额外放大。
#682 修订：上游把思考计入输出上限，模型按正文长度传的小值会被思考耗光并返回空文本。
因此思考开启时，由 call_llm 运行时（不是底层适配器）在显式 maxTokens 之上按请求档位加预留：
low 4,096、medium 8,192、high/xhigh/max 16,384，总额仍不超过 32,768 和模型真实能力。
off、不支持思考的模型和未传 maxTokens 的默认预算不加预留；实际发送值通过结果的 maxTokens 返回。

非托管临时查询只在发起请求前选择兼容模型；Provider 拒绝后返回原始失败，
不再根据错误文本另开会话换模型。托管 fallback 仅由上述原生 retry 入口负责。
创建与刷新共用 config/models.ts 的 CustomEndpointModelConfig 契约。

临时查询自行拥有 deadline，
Host 不设第二套倒计时。完成状态投影为 completed/incomplete/failed/cancelled，
长度终态和无正文结果不作为成功；主会话仅在 agent_settled 后投影最终完整性。

call_llm 文件交付仍由 Product Host 拥有权限与 create-only 发布；推理前检查权限、
路径和目标存在性，生成完整后原子发布。原文及生成正文的工具输出不得被有损摘要替代，
超限时返回完整文件引用和明确 preview；日志仍可摘要并保留原件。


## 原生历史与升级边界（#48）

常规启动和事件转发不再清理 JSONL 或修改 assistant 错误文本。已有产品会话
显式打开原文件，让 Pi 校验、恢复和投影；无法识别的非空文件明确失败，不能
通过跳过损坏文件新建会话。Pi 对尾部记录的原生读取行为仍属于上游契约。
普通子进程启动失败保留指针和原始历史；只有上述旧 runtime 的显式迁移可播种
产品消息，不能将其描述为无损恢复。context_edit 是追加的上下文投影，不删除原文。

本次使用稳定 AgentSession，不启用 experimental harness。cache warming 通过
官方 cache_warming_decision 返回 stop，主会话、临时查询和子任务均适用，不修改
用户 Pi CLI 全局设置。托管拒绝、等待、取消、关联与显式预算的必要临时补丁及
退出条件记录于 patches/README.md；桌面发布和备份回滚步骤见 pi-native-upgrade-qa.md。
