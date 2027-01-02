# 发版与撤回操作手册

适用于桌面正式版；从仓库根目录执行命令。事实源是 [Release workflow](../.github/workflows/release.yml)、[Validate](../.github/workflows/validate.yml)、[Windows installed startup](../.github/workflows/windows-startup.yml)、[R2 上传脚本](../scripts/upload-r2-release-assets.ts)。本说明不授权发布；执行者需有本次发布或撤回的授权。准备 Git、gh（仓库写权限）、Bun 1.3.14、Node 22.12+、uv；本地打包还需对应平台工具链。

## 门禁

PR 合并以**当前 head** 的 GitHub 具名检查为准：

- `validate`（完整 `validate:ci`：类型、文档工具、lint、测试、i18n）。
- `startup-contract (ubuntu-latest)`、`startup-contract (macos-latest)`、`startup-contract (windows-latest)`。
- Windows workflow 路径过滤命中时的 `installed-startup`；文档 PR 不触发它属于正常情况。其他领域 workflow 若触发，其具名检查也需成功。

```bash
gh pr view "$PR" --repo JiuZhou-ailab/storyflow --json headRefOid,baseRefName,state
gh pr checks "$PR" --repo JiuZhou-ailab/storyflow --watch
```

未完成、失败或取消的必要检查不能当绿灯。没有 check run 的第三方 App queued check suite 不属于 CI。评审按当前任务和仓库保护规则执行；不要自行追加「本机 full 必须通过」「另找一份正式 GitHub Approve」等发布门禁，也不要绕过已有保护或任务指定的评审。此类开发 Task 交 PR 后由独立 reviewer 评审，开发者不自行批准合并。

正式发布另需 Release 的 full/full 检查成功，以及下面的安装包用户效果验证。不能用 PR CI 代替 Release 检查，也不能用成功打包代替用户效果验证。

### mini 本地 full 的历史失败

2026-11-09 的 v0.26.1 候选 `e4f2cca1`，macOS arm64、Bun 1.3.14，执行 `RELEASE_VERSION=v0.26.1 bun run release -- --platform=darwin --arch=arm64` 得到 5988 pass / 11 skip / 6 fail。记录来源：[PR #70 完整报告](https://github.com/JiuZhou-ailab/storyflow/pull/70#issuecomment-6747770754)。

| 用例 | 实际观察与已知原因 |
| --- | --- |
| `CliRpcClient > connects over wss:// with TLS` | Bun.serve TLS fixture 报 BoringSSL DECODE_ERROR；具体根因未确认 |
| `enforces the configured IP limit in local workerd` | 30 秒超时；根因未确认 |
| `registers only real OS files across Electron context isolation` | 30 秒超时；根因未确认 |
| `failed Pi termination remains retryable and never reports a live child as stopped` | EACCES：`/tmp/sessions` 为 patrickstar 所有且权限 700，执行用户为 lhagent；已确认环境权限冲突 |
| `removes active SVG content and preserves renderable currentColor geometry` | 30 秒超时；根因未确认 |
| `shows clear limits and cannot exceed them through concurrent pastes` | 30 秒超时；根因未确认 |

更早的记录有 Electron binary 缺失；该轮已执行 `node node_modules/electron/install.js`，实际是超时，不能继续解释成缺 Electron。同源码树 Ubuntu Validate 六项通过。本地 full 是诊断手段，不是独立合并/发布门禁；已确认的设备环境问题不阻塞 GitHub full。TLS/超时不能擅自归为环境问题：保留日志、关联 #64 或另报问题；若可在标准 CI/候选安装包复现产品故障，先修复。不要修改别人的 `/tmp/sessions` 权限或删测试来造绿。

## 准备版本和安装包验收

1. 普通发版从通过 CI 的 `main` 发；明确限定范围的补丁从上一个稳定 tag 建 `release/<version>`，只挑本次授权改动，以 PR 合入该分支。0.26.1 曾以 v0.26.0 为基线走补丁分支，这不是以后所有版本都从该分支发。
2. 在准备 PR 中同步根、`apps/*`、`packages/*` 的所有 package.json 版本及 bun.lock workspace 版本，写 `apps/electron/resources/release-notes/<version>.md`，例如本次的 `0.26.14.md`。`bun install` 后检查 lock diff，避免带入无关依赖更新。执行 `RELEASE_VERSION=vX.Y.Z bun run check-version`，确认相对稳定 tag 的完整 diff 符合范围。CI 绿后合并版本 PR，记录最终提交 SHA。
3. **触发 Release 前**，在最终候选 SHA 上构建安装包。macOS 用 `bun run electron:dist:mac -- --arch=arm64`（需签名、公证配置），Windows 用 `bun run electron:dist:win`；本机开发预检可用 `bun run electron:dist:dev:mac -- --arch=arm64`，但未签名开发包不能冒充最终签名产物。不要裸跑 electron-builder，脚本负责 runtime staging。
4. 从 `apps/electron/release/` 的 DMG/EXE 安装后启动，确认 About 中版本。使用隔离测试用户/数据，验证干净安装和上一稳定版升级两条路径。逐项操作本次 issue 的用户场景，记录平台、架构、候选 SHA、包名和 SHA256、操作、结果及截图/录屏。模型改动须在真实登录/连接后打开模型选择器，确认预期 Gemini/GPT/Claude **完整列表**、选择并实际发起会话；不能只 grep 源码或看预置模型测试。还要验证重启后配置保留及基础对话可用。任一场景失败则停止发版。
5. Release workflow **没有人工暂停点**，会自动从草稿发布到公网。不要先触发它再等人验包。正式产物生成后还需下载复核同一场景；若与候选不同或失败，立即按下文撤回，不能继续宣称发布成功。

## 发布分支

以下命令片段中的 `RELEASE_BRANCH` 必须先设定，再用于 canary 或 Release。普通发版使用 `main`，范围补丁使用对应的 `release/X.Y.Z` 分支。

```bash
RELEASE_BRANCH=main # 范围补丁则为 release/X.Y.Z
```

旧的补丁分支若还没有 `probe-arm64.yml` 或 `model-canary.yml`，不能把缺少工作流当作通过。先把工作流随本次授权的提交合入补丁分支，再按下文运行；不需要这项时由发布负责人明确记录豁免。

## 打标签前模型检查

在打标签或 dispatch Release 前，手动运行 [Live model canary](../.github/workflows/model-canary.yml)，检查当前部署的模型目录、原生模型注册和逐模型生成。Gemini 的 `x-goog-api-key` 正向鉴权由其中的 Gemini 逐模型生成覆盖，Release 不跑这一项。每个模型的日志都带 `finishReason` 和 token 用量，没有文本时先看这两项。Release 中保留的登录、授权、网关契约、目录兼容性和工具/市场检查仍是确定性门禁。
发版流程不再覆盖 Gemini 的这条正向鉴权路径。

```bash
gh workflow run model-canary.yml --repo JiuZhou-ailab/storyflow --ref "$RELEASE_BRANCH"
gh run list --repo JiuZhou-ailab/storyflow --workflow model-canary.yml --limit 5 --json databaseId,headSha,status,conclusion
# 选中 headSha 匹配的 CANARY_ID
gh run watch "$CANARY_ID" --repo JiuZhou-ailab/storyflow --exit-status
```

若 canary 失败，先按日志区分模型上游即时响应、Gemini 鉴权或网络故障与目录、原生注册、登录授权、网关契约等确定性故障。前一类不会改变 Release 的确定性门禁结果，但在确认受影响模型不会进入本次版本并得到发布负责人判断前不要继续发版。后一类表示发布依赖的服务或契约异常，必须修复后再跑 Release。canary 失败本身不要求重跑已经通过的 Release 验证。
网关拒绝有效的 Gemini 令牌属于契约故障，必须修复后再跑 Release。

## 触发正式发布

以下变量替换为本次已批准的值；不要照抄历史版本。工作目录必须是干净的候选 checkout。

```bash
RELEASE_TAG=vX.Y.Z
RELEASE_BRANCH=main # 范围补丁则为 release/X.Y.Z
git fetch origin --tags
git switch --detach "origin/$RELEASE_BRANCH"
RELEASE_SHA=$(git rev-parse HEAD)
git status --short
RELEASE_VERSION="$RELEASE_TAG" bun run check-version
git tag -a "$RELEASE_TAG" "$RELEASE_SHA" -m "Storyflow $RELEASE_TAG"
git push origin "refs/tags/$RELEASE_TAG"
```

tag `v*` 自动触发 full/full。另一种是手动 dispatch，**两种只选一种**，不要重复触发：

```bash
gh workflow run release.yml --repo JiuZhou-ailab/storyflow --ref "$RELEASE_BRANCH" \
  -f version="$RELEASE_TAG" -f validation_mode=full -f release_profile=full
```

dispatch checkout 是触发时该 ref 的 `github.sha`，不是 version 字符串指定的任意提交；新建 Release 的 tag target 也是这个 SHA。已有 tag 时先确认 peeled SHA 相同；不移动旧 tag。`electron-hotfix`、`windows-hotfix`、`macos-hotfix` 是缩减模式，不用于普通正式版绕过 full。

```bash
gh run list --repo JiuZhou-ailab/storyflow --workflow release.yml --limit 10 \
  --json databaseId,headSha,event,status,conclusion,url
# 找到 headSha 等于 RELEASE_SHA 的本次运行后填写 RUN_ID
gh run watch "$RUN_ID" --repo JiuZhou-ailab/storyflow
gh run view "$RUN_ID" --repo JiuZhou-ailab/storyflow --json headSha,conclusion,jobs,url
```

完整发版（full/full）时，草稿创建只依赖凭据预检，构建可与验证并行。构建包含包内容、架构和体积检查；macOS 还签名、公证、验签，Windows 还验证迁移、安装启动和升级。Windows 在构建任务里跑打包后 core E2E 和 Pi loader，arm64 在上传草稿后单独跑。

### arm64 打包与启动验证

1. `build-arm64` 在 `macos-15-intel` 上打包一次，签名、公证后上传到草稿。苹果芯片机器经常分不到，所以不用它打包。这台 Intel 机器只负责打包，不产出 Intel 版。
2. `verify-release` 核对草稿里的全部文件，记下 `Storyflow-arm64.dmg` 的 SHA256。
3. `verify-arm64-1` 在苹果芯片机器（`macos-latest`）上从草稿下载这个 DMG，核对 SHA256，安装并验签，再跑 core E2E 和 Pi loader。
4. 排队 15 分钟仍没有机器时，GitHub 会取消任务，`verify-arm64-2`、`verify-arm64-3` 依次接着排。它们只读草稿，不重新打包。检查失败或卡死算失败，不会再排。排队期间不会产生 PASS 或 FAIL，任务的 `timeout-minutes` 也不覆盖排队时间。
5. 有一次通过，`publish-r2` 才会发布，发布前再核对一遍全部文件的 SHA256。三次都没分到机器时，版本停在草稿，按下表单独重跑即可。

**`macos-15-intel` 由 GitHub 提供到 [2027 年 8 月](https://github.com/actions/runner-images/issues/13045)，这是最后一个 Intel 镜像。** 到期前要把 `build-arm64` 换到当时可用的 macOS 机器。

### 草稿重跑时复用已验收包

full 模式重跑仍为草稿的版本时，`build-arm64` 和 `build-windows` 会先读取各自平台的收据。收据必须同时匹配标签、提交、平台、构建配置哈希和平台文件的逐文件 SHA-256。收据缺失、残缺、下载失败、文件缺失或字节变化都会只让对应平台重新构建，不能等待人工删除旧文件。两种 hotfix 不读取收据，行为保持主线规则。

收据作为内部资产留在 GitHub Release 页面，不上传到 Cloudflare R2。`upload-r2-release-assets.ts` 会过滤收据文件名，因此不会出现在官网或更新器的公开路径。`verify-release` 仍会把 GitHub Release 中的全部资产（包含收据）纳入发布前的 SHA-256 指纹复核，收据不会削弱这轮校验。

复用路径只重新下载并校验草稿中的文件，随后继续 `check-packages`、`verify-release` 和发布前逐字节复核。按当前 CI 任务预算推算，两个平台都复用时可省去约 7 小时的构建上限，实际耗时取决于 runner 排队和下载速度；只复用一个平台时只省去该平台的构建上限。这些是估算值，不能替代本轮日志。平台上传或收据写入中途失败时，下一次 full 草稿重跑会把该平台视为无收据并重新构建，已成功写入收据的平台仍可复用。

### hotfix

两种平台 hotfix 只构建指定平台。`windows-hotfix` 在上传前完成检查，可以直接更新已公开的版本，不跑 arm64 启动验证。`macos-hotfix` 要先上传才能验证 arm64，所以**只能写草稿**。目标版本已公开时，先转回草稿再触发，验证通过后会自动重新公开：

```bash
gh release edit "$RELEASE_TAG" --repo JiuZhou-ailab/storyflow --draft=true
```

转回草稿期间，GitHub 上的这个版本不可下载，R2 仍提供原来的文件。

### 核对任务结果

**启动验证补排过的话，整轮仍会显示已取消或失败。** 先看 jobs 明细。完整发版须逐项确认以下任务成功，再按下节核对公开渠道。

- `preflight-release-secrets`、`validate`、`verify-managed-auth` 的各项必要检查、`verify-market-contracts`、`create-release`。
- `build-arm64`、`build-windows`。
- `check-packages` 确认两个平台的上传来自同一 run、同一轮次、同一 SHA，`verify-release` 核验清单和资产。
- 恰好一个 `verify-arm64-N`。它前面的应为已取消且没有步骤，后面的应为跳过。
- `publish-r2` 公开 GitHub Release、上传 R2 并通过公开下载检查。

### 选择重跑方式

先确认 run、提交和 Release 状态。完整发版和 `macos-hotfix` 仅允许在草稿上替换文件。下表中的 **Re-run all jobs** 仅适用于尚未创建或仍为草稿的版本。修复失败原因后再操作。

| 失败位置或现象 | 在原 run 中选择 |
| --- | --- |
| `preflight-release-secrets` 或 `create-release` | **Re-run all jobs** |
| `validate`、`verify-managed-auth` 或 `verify-market-contracts` | **Re-run all jobs**，否则验证会拒绝上一轮的包 |
| 任一平台构建失败或取消 | **Re-run all jobs** |
| 三个 `verify-arm64-N` 都没分到机器 | 在 **verify-arm64-3** 任务上点 **Re-run job**。不会重新打包，通过后自动发布 |
| `verify-arm64-N` 检查失败 | 先看日志。偶发的网络或机器问题，在该任务上点 **Re-run job**；安装包本身有问题，修复后重新发版 |
| `check-packages` 缺包或轮次不符、`verify-release` 失败 | **Re-run all jobs** |
| 人工取消整轮且尚未通过验证 | 确认可以恢复后 **Re-run all jobs** |
| `verify-release` 已成功，仅 `publish-r2` 失败或取消（含 GitHub 已公开，R2 上传或公开检查未完成） | 在该次验证所属 run 的 **publish-r2** 任务上点 **Re-run job** |
| 下载文件与验证时的文件名或 SHA-256 不一致 | 暂停并排查。仍是草稿时 **Re-run all jobs**，已公开时交授权运维核查，禁止重建覆盖 |
| 启动验证补排后成功，且上述发布任务均成功 | 不重跑，继续核对公开渠道 |

单独重跑 `verify-arm64-N` 或 `publish-r2` 都不会重新打包。单独重跑 `publish-r2` 会检查同一 run 和 SHA 的验证结果，重新下载并核对全部文件，再继续发布。

配置由授权运维提供：Apple 签名/公证凭据、`STORYFLOW_R2_BUCKET`、`CLOUDFLARE_API_TOKEN`、`CLOUDFLARE_ACCOUNT_ID`、session JWT 及客户端认证配置，具体键以 preflight 为准。权限错误应报告，不打印 secret、不临时改验证脚本。

## 确认发布成功

```bash
gh release view "$RELEASE_TAG" --repo JiuZhou-ailab/storyflow \
  --json url,isDraft,isPrerelease,tagName,assets
PUBLIC_BASE=${STORYFLOW_R2_PUBLIC_BASE_URL:-https://story-storage.zjding.com}
LATEST_PREFIX=${STORYFLOW_R2_LATEST_PREFIX:-latest}
PUBLIC_LATEST="${PUBLIC_BASE%/}/${LATEST_PREFIX#/}"
for name in Storyflow-arm64.dmg Storyflow-x64.exe install-app.sh install-app.ps1; do
  curl --fail --silent --show-error --head "$PUBLIC_LATEST/$name" || exit 1
done
for name in latest-mac.yml latest.yml whats-new.json; do
  curl --fail --silent --show-error "$PUBLIC_LATEST/$name" || exit 1
done
```

确认非 draft、非 prerelease、GitHub Latest 指向目标版（`gh api repos/JiuZhou-ailab/storyflow/releases/latest --jq .tag_name`），清单和 whats-new 版本均正确。GitHub 资产包括 arm64 DMG/ZIP、Windows EXE、blockmap、arm64 与 Windows 清单、安装脚本和 whats-new。R2 同时有 `releases/<tag>/` 和 `latest/`；前者还包含带版本号的安装包别名，后者给官网和更新器使用。

HEAD 200 只证明 URL 可达。将 GitHub 和 R2 的两个安装包实际下载到不同目录，比较 SHA256，按安装包验收步骤安装复核；检查 YAML 内每个引用文件的下载地址、size 和 sha512 与实际字节相符。检查 `releases/<tag>/` 对应资产也可下载。最后在旧稳定版客户端手动检查更新，确认目标版本、下载和重启升级成功，保存证据。R2 latest 缓存为 300 秒且 must-revalidate；遇到旧值要核对源站并等待/按运维流程清缓存，不能只凭一次 HEAD 判成功。

## 紧急撤回

撤回两个渠道要分别完成。2026-11-10 [#69 撤回记录](https://github.com/JiuZhou-ailab/storyflow/issues/69#issuecomment-6748978288) 显示 v0.26.1 GitHub 已转草稿，但 R2 当时仍是坏版本且缺写凭据；这不是全渠道完成。以下为通用操作步骤，不表示本次已执行。

先找出并停止该版本仍在进行的 Release run，防止撤回后被覆盖；记录坏版本、最后稳定版、run ID 和当前清单备份。保留 tag 和提交用于追溯，不重新发布已撤回版本。

```bash
BAD_TAG=vX.Y.Z
GOOD_TAG=vA.B.C # 已验证的上一稳定版，不要自动取可能已污染的 latest
# 若 GOOD_TAG 为 v0.26.14 或更早版本，它的清单和 install-app.sh 仍带 Intel 项，撤回后 Intel 用户会重新收到旧版更新。
# latest/ 里的 Intel 文件停在 v0.26.14，上传脚本不再覆盖。GOOD_TAG 早于 v0.26.14 时，清单里的 Intel 哈希与文件对不上，Intel 更新会校验失败。苹果芯片和 Windows 不受影响。
gh run list --repo JiuZhou-ailab/storyflow --workflow release.yml --limit 20
# 仅当坏版本运行仍 queued/in_progress 时：
gh run cancel "$BAD_RUN_ID" --repo JiuZhou-ailab/storyflow
gh run watch "$BAD_RUN_ID" --repo JiuZhou-ailab/storyflow # 确认已停止；已完成的 run 不需 cancel
gh release edit "$BAD_TAG" --repo JiuZhou-ailab/storyflow --draft=true --latest=false
gh release edit "$GOOD_TAG" --repo JiuZhou-ailab/storyflow --latest=true
gh release view "$BAD_TAG" --repo JiuZhou-ailab/storyflow --json isDraft
gh api repos/JiuZhou-ailab/storyflow/releases/latest --jq .tag_name
```

GitHub 草稿不影响 R2。用已有授权的 Cloudflare 凭据执行以下命令；`STORYFLOW_R2_BUCKET` 是实际 bucket 名，不能从公开域名猜。缺凭据时交授权运维并明确标记「R2 未完成」。不要运行 Release workflow 来撤回。

```bash
: "${STORYFLOW_R2_BUCKET:?需要授权运维配置 bucket}"
: "${CLOUDFLARE_ACCOUNT_ID:?需要授权运维配置 account}"
: "${CLOUDFLARE_API_TOKEN:?需要授权运维配置 token}"
ROLLBACK_DIR=$(mktemp -d)
mkdir -p "$ROLLBACK_DIR/backup" "$ROLLBACK_DIR/good"
LATEST_PREFIX=${STORYFLOW_R2_LATEST_PREFIX:-latest}
for name in latest-mac.yml latest.yml whats-new.json; do
  bunx wrangler@4.114.0 r2 object get "$STORYFLOW_R2_BUCKET/$LATEST_PREFIX/$name" \
    --file "$ROLLBACK_DIR/backup/$name" --remote || exit 1
done
gh release download "$GOOD_TAG" --repo JiuZhou-ailab/storyflow --dir "$ROLLBACK_DIR/good"
# 先确认稳定版包、清单和 whats-new 确实属于 GOOD_TAG，再预览写入计划。
bun run release:upload-r2 -- --tag="$GOOD_TAG" --assets-dir="$ROLLBACK_DIR/good" --profile=full --dry-run
# 复核预览无误后执行；不传 retain-releases，避免撤回顺便清理历史版本。
bun run release:upload-r2 -- --tag="$GOOD_TAG" --assets-dir="$ROLLBACK_DIR/good" --profile=full
```

v0.26.14 是最后一个带 Intel 安装包的版本，之后不再支持 Intel Mac。不要向用户提供任何 Intel 安装包的下载链接。线上旧文件没有删除：各版本 GitHub Release 里的 Intel 包仍在；R2 `latest/` 里的 Intel 文件不再更新，停在 v0.26.14，不代表最新版；R2 清理时固定保留 `releases/v0.26.13/` 和 `releases/v0.26.14/`，不计入最近 5 个版本。要下架这些文件，须先由负责人决定，再去掉 `scripts/upload-r2-release-assets.ts` 里的固定保留。

上传脚本先写 `releases/<GOOD_TAG>/`，再覆盖 arm64 与 Windows 的 latest 安装包、ZIP、blockmap、安装脚本、whats-new 和分架构清单，**最后写 latest-mac.yml/latest.yml**。不要只改 version 字段、只删清单或只覆盖两个 YAML，否则哈希和包字节可能不一致。若过程失败，保留备份和错误，在补齐前保持撤回未完成。

按「确认发布成功」对 GOOD_TAG 重做公开 GET、版本、安装包哈希和客户端检查更新验证。GitHub 与 R2 都指向稳定版才登记撤回完成。已安装坏版本的用户不会自动降级，需告知退出应用、备份数据后手动安装稳定版；不得承诺覆盖安装必然兼容。

上述恢复停止默认下载与更新推荐，但坏版 `releases/<BAD_TAG>/` 直链仍存在。若授权要求下架直链，在 latest 恢复后，从上传日志枚举坏版精确 key（包括版本号别名），逐个执行 `bunx wrangler@4.114.0 r2 object delete "$STORYFLOW_R2_BUCKET/$BAD_KEY" --remote`，并验证这些 URL 不再返回包；不要误删 GOOD_TAG 或整个 bucket。immutable 历史资产可能仍有 CDN 缓存，需要运维清理。回报中分别列明 GitHub、R2 latest、坏版历史直链、缓存及已安装用户的处置状态。
