# Agent Note: 在独立仓库中开发和发布插件

Status: implemented

[English](2026-12-31-plugin-authoring-and-publication.md) | 中文

## 问题

独立插件作者需要与 Git、GitHub 相同的 Server、Worker 和 WebView 入口校验。此前，桌面端工作区掩盖了 SDK 导出不完整的问题，社区校验器也会拒绝官方构建接受的 Worker。复制打包脚本会让两套规则再次出现差异。

## 现状与证据

[CLI](../../../../packages/plugin-cli/src/cli.ts) 可以在 Cherry Studio 仓库外构建和检查项目。[SDK](../../../../packages/plugin-sdk/package.json) 提供 JavaScript 和类型声明。[独立项目测试](../../../../packages/plugin-cli/scripts/check-package.mjs) 在临时项目中安装打包后的工具，验证公开导出。

[社区包解析器](../../../../packages/agent-plugin-format/src/community.ts) 从归档中生成带格式版本的审核记录。预览时先核对包内容和目标版本，再返回静态信息。

## 限界上下文与领域模型

**插件项目**以 `plugin.json` 所在的目录为根。作者可以在独立仓库与多包仓库之间移动这个目录。清单中的名称决定插件身份，版本号标识该插件的一次发布。源码工作区可以另用一个 npm 包名。

**发布版本**将 npm 包名、精确版本和一个压缩包的 SHA-512 完整性值绑定在一起。**收录记录**说明分发方审核过哪个包。**授权**由宿主和用户决定。发布、收录、运行各自独立。

## 所有权与边界

| 负责人 | 职责 |
| --- | --- |
| `@cherrystudio/plugin-sdk` | 提供公开类型和运行时 API，描述构建时允许导入的宿主模块及入口。 |
| `@cherrystudio/plugin-cli` | 创建项目、本地构建、静态校验、打包、回验和发布作者的压缩包。 |
| 作者或官方发布工作流 | 管理源码、版本决策、构建环境、npm 身份和凭据。只有官方工作流能更新签名目录。 |
| 社区注册表 | 在 `CherryHQ/cherry-studio-plugins` 独立检查、审核、锁定版本、构建索引和下架。 |
| Cherry Studio | 复核包内容与兼容性，管理预览、安装策略、隔离、权限和激活。 |

## 不变量

1. 两个渠道共用扩展契约、文件布局、大小限制、版本范围和入口校验。独立 CLI 面向社区作者。官方工作流在检查前显式选择官方策略。插件包无法自行选择信任级别，校验失败也不会切换渠道重试。
2. 只有作者的构建步骤运行项目代码。校验、打包、回验、发布和注册表检查都不加载插件入口、构建配置或包生命周期脚本。
3. 社区插件 `alice.notes` 映射为 `@alice/cherry-plugin-notes`。拒绝保留前缀 `cherry.`、`cherrystudio.`、`builtin.` 和 `@cherrystudio` 作用域。官方 Git 的 `cherry.git` 仍映射为 `@cherrystudio/official-git`，与源码目录 `plugins/vcs` 的名称无关。
4. SDK 包版本、CLI 版本、`engines.sdk` 指定的宿主 SDK 契约和插件发布版本分别演进。升级工具不会授予宿主能力。

## 生命周期、故障与恢复

```text
project -> build -> validate + pack -> verify archive
  community -> author's npm scope -> review PR -> pinned index -> static preview
  official  -> official npm scope -> signed catalog -> host admission
```

发布 `alice.notes@1.0.0` 时，CLI 输出精确的 npm 包名、版本和完整性值。npm 接受压缩包后，作者可以提交[注册表审核](../../../../scripts/official-plugins/registry.ts)。注册表独立获取并校验包内容。审核中或被拒绝的版本不影响上一个已收录版本。移动 `latest` 标签无法改变已经审核的版本。

检查失败就停止上传。上传成功后无需立即从公网重新下载。若结果不确定，保留原包。重试时，若相同版本已经存在，就比对包内容。一致则直接完成，无需再次上传。内容有差异必须换新版本。读取结果不确定时保持待确认状态。注册表提交可单独重试。

## 可证伪假设与重审条件

干净项目应能仅靠公开发布的依赖完成类型检查和构建。若测试仍需要工作区别名或私有类型声明，暂停发布工具包。若两个构建器产出完全相同的文件却需要不同的准入规则，先查清压缩包契约漏掉了什么输入，再决定是否按构建器增加规则。

## 考虑过的替代方案

- 直接分发仓库脚本会引入桌面端依赖，也会把官方仓库特有的发布假设带给第三方。
- 直接发布源码工作区可能把构建文件一起上传，绕过已经回验的压缩包。
- 社区继续单独定义入口会保留 Worker 校验失败的问题，也会要求作者重复描述动态注册的 MCP 服务。

## 决策

### 共用一套开发契约

CLI、注册表和桌面端使用[同一套解析器](../../../../packages/agent-plugin-format/src/manifest.ts)。[编辑器 Schema](../../../../packages/agent-plugin-format/src/schema.ts) 复用入口规则，分别校验各渠道的名称。桌面端直接使用解析器。文件暂存和签名留在 SDK 之外。宿主在激活时核对实际链接的导出和授权。

沿用 Server 入口 `native.server`、`engines` 和权限请求 `hostAccess`。可选的[插槽 Worker](2026-12-27-plugin-slot-web-worker.md) 需要相互匹配的 `workers` 声明和 v1 签名标记 `ui.worker`。官方包只为实际宿主操作请求用户授权。可选的 [WebView](../simplification/2026-12-30-official-plugin-page-entry.md) 使用一个资源内联的 `com.cherryai.studio/apps/index.html`。Server 在 `setup(ctx)` 中注册扩展能力，其中 [MCP 服务](2026-12-30-official-plugin-mcp-server.md) 通过 `ctx.registerMcpServer` 注册。新包移除 `native.ui` 和 `contributes.mcpServers`。

### 在独立仓库里开发

`cherry-plugin` 命令可以接收构建产物目录，也可以用可选的 [Vite 适配器](../../../../packages/plugin-cli/src/vite.ts) 构建。SDK 随包提供来自 `@cherrystudio/protocol` 的类型声明。开发者无需安装 Electron 或检出桌面端源码。[作者指南](../../../../docs/dev/references/plugin/authoring.md) 说明工具发布后如何创建项目和发包。

模板还提供 `pnpm run release`，一条命令完成从构建到上传的全部步骤。它调用项目中锁定版本的 CLI，不会把源码工作区发布出去。

| 命令 | 可观察结果 |
| --- | --- |
| `init` | 创建私有源码工作区，声明本地 CLI 和 SDK 依赖，提供 Server 示例和可选的 Worker 与页面，在 `plugin.json` 旁生成[中英文使用说明和版本记录](../feature/2026-12-30-official-plugin-discovery.md)（`README.md`、`README.zh.md`、`CHANGELOG.md`、`CHANGELOG.zh.md`）。 |
| `build` | 生成构建产物目录。模板的 `pnpm dev` 在本地监听改动并重新构建。其他构建器也可以直接提供产物目录。 |
| `validate` | 传入文件时检查清单。传入目录时还检查中英文使用说明，以及两份版本记录是否一致且以发布版本开头。报告出错的文件和字段。 |
| `pack` | 仅暂存允许的产物和生成的 npm 元数据。压缩包可复现，不含 Markdown、源码依赖或安装脚本。 |
| `verify` | 离线检查最终压缩包，核对调用方提供的摘要，输出身份、版本、文件清单和完整性值。 |
| `publish` | 比对包内清单与项目清单，检查文档版本，并用调用方提供的构建摘要核验压缩包。使用作者的凭据原样上传该包。`--dry-run` 只在本地检查，不写入 npm。 |

### 版本自动化

`init --changesets` 生成[版本脚本](../../../../packages/plugin-cli/templates/version-plugin.mjs)和 [GitHub 工作流](../../../../packages/plugin-cli/templates/release.yml)。每条 changeset 指定私有项目、语义版本升级幅度和双语说明。版本 PR 同步更新 `package.json`、`plugin.json` 和两份版本历史。推送到 `main` 可以准备版本 PR。只有合入同仓库机器人分支发起的版本 PR 才会触发构建。独立的发布作业核对所保留归档的摘要，确认插件身份与第一个父提交相同且版本号升高。只有上传步骤接收作者的 npm 令牌。

Git 和 GitHub 复用打包校验。[官方发布流程](https://github.com/CherryHQ/cherry-studio/pull/31246) 继续负责来源证明、可复现性检查、凭据、签名和撤销。社区模板无法使用这些任务或密钥。

## 兼容性与迁移

- [官方打包流程](2026-12-18-official-plugin-distribution-and-server.md) 明确选择渠道策略后调用共用打包器。已发布的 Schema 标签和版本保持不变。
- [社区审核](2026-12-26-community-plugin-distribution.md) 使用格式版本 2，锁定插件 ID、npm 包名、确切版本、完整性值、引擎要求、申请的权限及静态入口。无法通过归档统计动态服务，因此省去 `hostedServers`。旧记录原样保留，需要重新审核。解析器拒绝不支持的格式。
- 在[沙箱](2026-12-12-sandbox-plugin-process.md)落实隔离和授权前，社区包仅供预览。发布不会添加市场来源、自动收录插件或授予执行权限。

## 后果

打包测试需要在工作区外安装构建后的工具，才能发现无法解析的导出。保留归档后，即使 npm 没有明确返回上传结果，作者也能独立核对，无需重新提交注册表审核。已发布版本的内容如有变动，必须使用新版本号。

## 验证

- AC1 — `pnpm --filter @cherrystudio/plugin-cli test:package` 构建独立项目，加载 SDK 全部公开入口，并在修改 Worker 后检查重建产物。
- AC2 — `scripts/official-plugins/community.test.ts` 和 `officialArchive.test.ts` 覆盖有效入口、Worker 缺失、权限不符、额外页面和拒绝旧声明的场景。
- AC3 — 打包测试逐字节比较两次构建的产物。`community.test.ts` 和 `publish.test.ts` 拒绝替换包，含有故意抛错入口的归档仍能完成静态检查，项目脚本不会执行。
- AC4 — `publish.test.ts` 验证预演、版本冲突和响应丢失后的重试。`replay-release.mjs` 用记录上传内容的 npm 替身执行生成的 shell 步骤。本地触发条件检查确认普通合并会跳过发布。
- AC5 — `registry.test.ts` 核对精确版本，拒绝不支持的记录和篡改，并在下架时保留身份绑定。预览检查只返回静态数据。
- AC6 — 固定源码版本后，`scripts/official-plugins/reproduce.ts` 生成的 Git、GitHub 归档与原包逐字节一致。`publish.test.sh` 使用临时密钥和本地远端验证签名、重试和拒绝回滚。
