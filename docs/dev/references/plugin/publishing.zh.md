---
description: 发布签名版本和执行审批，验证安装与更新
sources:
  - .github/workflows/plugin-release.yml
  - .github/workflows/plugin-schemas.yml
  - .github/workflows/release-packages.yml
  - scripts/release/check-changesets.mjs
  - scripts/release/plugin-changesets.mjs
  - scripts/official-plugins/changesets.test.sh
  - scripts/official-plugins/target.ts
  - scripts/official-plugins/publish.sh
  - scripts/official-plugins/publish.test.sh
  - scripts/official-plugins/release.ts
  - scripts/official-plugins/reproduce.ts
  - packages/agent-plugin-format/src/distribution.json
  - src/main/features/plugins/package/official/runtime.ts
  - src/main/features/plugins/package/official/trust.ts
  - src/main/features/plugins/package/official/OfficialActivation.ts
  - src/main/features/plugins/package/official/OfficialInstaller.ts
  - src/renderer/pages/extensions/plugins/OfficialPluginSettings.tsx
  - src/renderer/pages/marketplace/MarketplacePlugins.tsx
  - scripts/official-plugins/trialCatalog.mjs
  - scripts/official-plugins/trialCheck.mjs
---

# 发布官方插件

[English](publishing.md) | 中文

[分发配置](../../../../packages/agent-plugin-format/src/distribution.json)指定公开仓库和 Schema 标签。只从 `CherryHQ/cherry-studio` 受保护的 `main` 分支上已评审的提交发布。两个部署环境都只允许从 `main` 部署。

## 配置发布权限

- 保留 `official-plugin-npm` 的指定审批人。该环境仅审批分发仓库初始化和手动目录操作。将 Schema 版本合入受保护的 `main` 即授权创建新标签。合并 Changesets 版本 PR 即授权发布此次升版的插件。
- 在此工作流中，只有 npm 发布步骤会收到仓库的 `NPM_TOKEN`，变量名为 `NODE_AUTH_TOKEN`。使用对 `@cherrystudio` 下相关包有写入权限的细粒度令牌，首次发布时还须有权创建新包，并按 npm 要求配置无人值守发布。npm 作业通过 `id-token: write` 生成来源证明。
- `official-plugin-catalog` 保存 `PLUGIN_DISTRIBUTION_TOKEN`（仅对分发仓库有 Contents 写权限）和 `PLUGIN_CATALOG_SIGNING_KEY`（Ed25519 PEM）。将对应的 PEM 公钥写入仓库变量 `PLUGIN_CATALOG_PUBLIC_KEY`。只有发布者可以推进 `catalog` 或创建 `schema-v*` 标签。禁止强推或删除 `catalog`，禁止修改或删除已发布的标签，也禁止创建同名分支。

**切换审批。** 等两个新版工作流都合入 `main`，且旧任务都已结束。确认手动写入仍需通过 `official-plugin-npm` 审批后，只移除 `official-plugin-catalog` 的指定审批人。保留两个环境的分支限制和所有密钥。回滚任何一个工作流或重跑旧版工作流前，先恢复目录环境的审批。

npm 和目录任务各自在发布或签名前核对公钥与[宿主固定公钥](../../../../src/main/features/plugins/package/official/trust.ts)是否一致。仅需导出公钥变量，即可在本地运行 `pnpm plugin:release verify-pin`。公钥不一致时停止发布。更换公钥需发布经过评审的宿主版本。上线前先演练密钥轮换和紧急撤销。

## 检查兼容性

在 `extensions.com.cherryai.studio` 中声明桌面端和 SDK 的版本范围以及 `hostAccess`。命令行工具和宿主会离线校验这些字段，并检查各版本范围是否有解。官方扩展接受指向指定仓库和路径的 `schema-v1.<minor>.<patch>` 标签 URL。可选元数据放在同级命名空间。动作和提供方在 `setup(ctx)` 中注册。使用现有 API 修改动作或页面时，只需发布插件。若要新增宿主 API 或插槽，桌面端需先提供支持，插件也要相应提高最低版本要求。

官方插件的 Server 如需使用默认模型或快速模型生成文本，在 `hostAccess` 中声明 `model.generate`。使用绘图模型须单独声明 `model.image.generate`。只在用户操作后调用[模型接口](../../../../packages/plugin-sdk/README.md#generate-text-and-images)。两项权限都依赖 `schema-v1.3.0` 引入的契约。已安装的插件新增权限时，需要用户确认。

[Preview 构建](../../../../.github/workflows/preview-release.yml)在发现、下载和安装官方插件时，使用桌面端的基础版本号检查 `engines.cherry`。例如，`2.2.12-preview-72357f3` 按 `2.2.12` 检查。其他预发布版本仍使用完整版本号。

## 准备插件介绍

官方插件与[社区插件](authoring.md)采用同一种源码布局。无论插件在独立仓库还是在工作区内，都把文档放在 `plugin.json` 旁边。可参考 [GitHub 插件](../../../../plugins/github/README.md)及其[版本历史](../../../../plugins/github/CHANGELOG.md)。

```text
my-plugin/
  plugin.json
  README.md
  README.zh.md
  CHANGELOG.md
  CHANGELOG.zh.md
  src/assets/icon.svg
```

市场从对应源码提交的 `plugin.json` 读取展示名称、描述、作者、许可证、关键词和相关链接。可在 `extensions.com.cherryai.studio` 下声明 `engines` 和 `hostAccess`，让读者在下载前了解版本要求和请求的权限。只读预览不会加载入口、授予权限或认定插件为官方插件。

如需展示插件图标，可在 `src/assets/icon.svg` 保存一份不超过 32 KiB 的 SVG，并在构建时将它复制到包内的 `com.cherryai.studio/assets/icon.svg`。浏览官方插件时，宿主从该版本对应的源码提交读取图标。Git 和 GitHub 使用应用自带的图标。图标缺失或无法显示时，使用通用图标。

每份 README 以纯文本 `# 标题` 开头（最多 80 个字符），空一行后写简介（最多 280 个字符）。在下方说明前置条件和第一个使用场景。两个语言版本互相链接。每份 README 不超过 32 KiB，每份更新记录不超过 256 KiB。

用 `## 1.1.0` 这样的二级标题标注真实插件版本，从新到旧排列。每个版本用段落或列表说明改动。中英文记录都从清单版本开始，覆盖同一组版本。

运行 `pnpm plugin:validate plugins/github` 或 `pnpm plugin:validate --community /path/to/my-plugin`。传入清单文件时仅检查清单。打包时单独传入构建产物，四份 Markdown 保留在源码仓库。官方发布记录 `repository.directory` 和源码提交，使每个版本能链接到对应的文档。官方流程在构建前和发布到 npm 前均检查两种语言。

## 本地演练

在干净的仓库根目录运行以下命令。演练从清单 ID 选择插件，用正式构建脚本生成压缩包，再通过本地 Git 仓库、临时签名密钥和模拟的 npm 与 HTTP 端点验证发布、重试及撤销。不会改动线上仓库，也不会授予安装权限。

```sh
pnpm install --frozen-lockfile
work=$(mktemp -d)
for id in cherry.git cherry.github; do
  GITHUB_SHA=$(git rev-parse HEAD) node --import tsx scripts/official-plugins/reproduce.ts "$id" "$work/$id"
  PLUGIN_ID="$id" bash scripts/official-plugins/publish.test.sh "$work/$id/package.tgz"
done
```

### 试跑打包后的 GitHub 插件

在 macOS arm64 上从仓库根目录运行以下命令。如果 Electron 缺失或无法打开内存 SQLite 数据库，脚本会运行 `pnpm rebuild:electron`，再检查一次。

```sh
pnpm install
pnpm build:utility-process
bash scripts/official-plugins/trial.sh --verify
```

[试跑构建](../../../../scripts/official-plugins/trial.config.ts)检查宿主产物中是否误打包 Git 或 GitHub 的实现。[回放脚本](../../../../scripts/official-plugins/trialCheck.mjs)先安装 GitHub，在未安装 Git 时验证远程读取，再安装 Git。两个包都要经过取消下载预览、确认安装、从停用状态单独启用的流程。脚本使用本地仓库、模拟的 `gh` 与本地模型服务。崩溃恢复和重启后，已批准的命令总共只写入一条测试记录。

试跑和正式发布共用 `build` 和[清单](../../../../plugins/github/plugin.json)。回放先检查单个拉取请求是否只显示一次。有两个拉取请求时，再用鼠标和键盘切换筛选，检查焦点是否保留、徽标计数及读取和选择次数是否不变。运行 `bash scripts/official-plugins/trial.sh --static` 会单独构建一个省去 Worker 声明和模块的测试包，用于核对服务端的静态视图。

脚本检查超长 Git 日志、并行取消和登录变更，等待一次后台刷新，再验证设置、启动台、徽标、摘要、代码引用、智能体回合、创建 PR、离线重启和停用。重启后检查分支切换、键盘预览和原生差异。试跑用本地模型夹具生成一次提交建议，确认只有用户核对后才写入编辑过的信息，并检查清除数据和卸载后工作树仍保留。截图位于输出的试跑目录下的 `captures/`。省略 `--verify` 可用输出的 `start` 命令手动启动。关闭后可删除 `.context/official-plugins/` 下对应的试跑目录。

## 发布顺序

发布移除内置 Git 的桌面版之前，请验证搭载宿主 SDK `1.0.0` 的候选桌面版本能从公开目录单独安装两个已评审的版本。

1. 修改 Schema 时，在同一 PR 中更新分发配置的 `schemaTag`。受保护的 `main` 更新分发配置、发布工作流或插件清单时会自动检查标签。标签缺失时，CI 比对两次构建结果、校验示例、创建标签，并在发布 npm 包前匿名回读五个公开文件。标签已存在时，三份 Schema 必须逐字节一致。单独修改示例不会移动标签。[Official plugin schemas](../../../../.github/workflows/plugin-schemas.yml) 提供只读的 `verify`。仅在仓库为空时，才需要审批 `bootstrap`，一次性创建两个分支和首个标签。
2. 修改插件运行代码或构建入口时，在源码 PR 中附上[中英文插件变更说明](../../../../.changeset/README.md#official-plugins)。合并后，[Release Packages](../../../../.github/workflows/release-packages.yml) 会更新 `changeset-release/main` 版本 PR。检查每个升版插件的工作区版本、`plugin.json` 和两份版本历史。如果后续推送导致任务跳过发布，请在最新的 `main` 上启动 Release Packages。
3. 将版本 PR 合入 `main`。推送涉及插件清单时，[Publish official plugin](../../../../.github/workflows/plugin-release.yml) 会核对推送的提交是否正是本仓库 `changeset-release/main` PR 合入 `main` 的提交。工作流只选中此次升版的插件，校验公开 Schema 和目录，从该提交分别构建每个插件两次。产物一致后，将归档连同来源证明发布到 npm。私有工作区本身不会发布。
4. 所选插件全部发布成功后，工作流逐个将已测试归档的摘要和长度签入最新目录。检查公开的 `catalog.json`，并在兼容的客户端上验证安装。仅在首次创建签名目录时，才手动运行 `operation=bootstrap` 并填写准确的清单 ID，例如 `plugin_id=cherry.github`。

如果有分支与 Schema 标签同名，先解决分支名冲突。已发布的 Schema 内容不同时，须评审新版本。不得覆盖已有标签。临时回读失败后，在同一提交上重跑失败的工作流。

npm 发布成功后，镜像可能短暂返回 404。等待同步后重试下载。如果由 `push` 触发的作业失败，请在同一提交上重跑原发布任务。重试遇到已有版本时，工作流会下载归档并逐字节比对，一致才复用。产物不同就需要新版本。重跑已完成的发布不会增加目录序号。

如果 npm 已发布，但签名环境拒绝了旧任务的 PR 引用，请在 `main` 上运行 **Publish official plugin**，选择 `operation=recover`。在 `value` 中填入原版本 PR 的完整合并提交 SHA，留空 `plugin_id` 和 `approvals`。审批通过后，工作流确认该合并提交属于 `main` 的历史，重新构建当时升版的插件，并核对当前清单和 npm 公开归档的每个字节。补签不会向 npm 发布。归档不存在或内容不同时停止签名。

## 审批热更新

评审插件包时一并检查 Worker 代码。用户启用已验签的插件包后，宿主即可启动包内声明的 Worker。批准热更新前，先验证插件能结束运行中的任务并释放资源。选择 `operation=renew`，在 `approvals` 中填写包含全部审批决定的 JSON 数组。每项填写 `pluginId`、`version`、签名发布记录中完整的 npm `integrity` 值和布尔值 `live`。允许热切换时，要为当前版本和目标版本的归档同时设置 `live: true`。

留空会沿用仍符合条件的审批，填写 `[]` 会清空全部审批。撤销版本或提高最低安全版本后，不再符合条件的审批会被移除。发布任务按新目录序号单独签署 `approvals.json`，将它与目录一起提交。请核对两个文件的匿名回读结果。热更新审批缺失、过期或不匹配时，现有 Worker 继续运行。符合其他条件的更新会在下次冷启动时生效。

## 续期与撤销

在 30 天有效期结束前执行 `renew`。执行 `revoke` 或 `floor` 时均需填写 `plugin_id`，并在 `value` 中分别填写准确的 npm 完整性值或已发布的最低版本号。这些操作跳过构建和 npm 发布。若签名序号与 `catalog.json` 的变更次数不符，需先排查分支历史再重试。

## 验证更新

打开**扩展 → 插件 → 获取更多**。[插件管理器](../../../../src/main/features/plugins/PluginManagerService.ts)验证签名目录，并把兼容版本与 MCP 服务器列在一起。可按名称、ID 或简介搜索。打开市场时，目录在后台刷新，已有条目继续显示。点击条目预览清单。点击**安装**后才获取并校验插件包。核对插件名称、版本和权限后点击**安装**，取消则丢弃预览。只有在**插件 → 已安装**列表打开开关后，插件服务端才首次运行。

要更新已安装的插件，请在插件设置中点击**检查更新**，或在**扩展 → 插件 → 获取更多**中打开该插件的菜单并点击**更新**。即使插件已停用，宿主也会提供兼容的最新版本。在插件设置中，请核对当前版本、目标版本和包大小后再点击**下载**。查看新增、移除和已关闭的权限及预计生效时间。如有新增权限，需先明确同意再点击**更新**。更新会保留用户关闭的权限。若其他窗口更改了安装状态或权限，请重新预览。

显示**更新待生效**时，当前版本只要仍符合使用条件就会继续运行。保存编辑、关闭插件页面，完成或取消进行中的任务后，点击**重试**。只有新旧两个包均获批准且宿主能跟踪全部运行中任务时，才能在线切换。其他情况需重启 Cherry Studio。停用后重新启用已运行的插件也要经过同样的检查。更新已停用的插件后，插件仍保持停用，直到用户主动启用。

启动时若无法刷新目录，即使上次签名的目录已过期，宿主也可以恢复原先已启用的版本。宿主会重新验证本地安装包、已知的撤销记录和最低安全版本。安装、重新启用和更新都需要有效的目录。如果宿主用过期目录离线恢复了原版本，已批准的更新会留到后续重启时再尝试。

完成[打包试跑准备](publishing.md#run-the-packaged-github-trial)后，运行 `bash scripts/official-plugins/trial.sh --updates`，在同一桌面版本中回放本地签名的测试包。两个窗口会跳过不兼容的版本，等审查页关闭或克隆任务结束后一起切换页面和 Worker。脚本会测量两个窗口中行内边距的变化。最后一次更新需重启。重启后新的 Worker 立即运行，稍后收到热更新审批时仍保持运行。整个过程中，Git 始终使用原版本。

同一次试跑还为一个 Agent 挂载 GitHub 的 `review` 服务器，在未打开插件页的情况下读取 PR 42。试跑让一次读取保持进行中，检查更新是否等待。切换后，原有挂载发现的工具从 `get_pull_request` 变为 `read_pull_request`。重启后，恢复原名的 `get_pull_request` 仍处于停用状态，测试记录中没有重放请求。工具改名仅用于签名测试包。
