# Agent Note: 在独立仓库中开发和发布插件

Status: proposed

[English](2026-12-31-plugin-authoring-and-publication.md) | 中文

## 问题

`alice.notes` 的作者应当能在自己的仓库里使用与 Git 和 GitHub 插件相同的 Server、Worker 和 WebView 能力，独立完成发布。目前，作者打包时需要检出 Cherry Studio 源码。官方插件能构建的 Worker，换到社区渠道就无法通过校验。复制发布脚本又会让作者多维护一套契约。

## 现状与证据

- [plugin-cli](../../../../packages/plugin-cli/package.json) 是私有包，只导出 `./vite`，没有命令行入口。私有的 [SDK](../../../../packages/plugin-sdk/package.json) 还依赖私有的[协议包](../../../../packages/protocol/package.json)。在工作区内构建时，这两个问题都容易被忽略。
- [仓库内的 CLI](../../../../scripts/official-plugins/cli.ts) 已经能用 `--community` 校验 `alice.notes@1.0.0`，打包为 `@alice/cherry-plugin-notes@1.0.0` 并回验。[打包器](../../../../scripts/official-plugins/package.ts) 直接导入了桌面端代码。
- 将[社区示例](../../../../scripts/official-plugins/schemas.ts)的 UI 换成 Server 后，清单能通过校验。加上 [GitHub](../../../../plugins/github/plugin.json) 的概览 Worker 和 `ui.worker` 后，校验在 `/extensions/com.cherryai.studio/workers` 处失败。[社区清单](../../../../src/main/features/plugins/package/official/contracts.ts) 仍接受 `native.ui` 和 `contributes.mcpServers`。[审核记录](https://github.com/CherryHQ/cherry-studio/blob/ecee025d0eeeb7a1fa7229709727d7a98cece3a8/src/main/features/plugins/package/community.ts) 还会把这些声明写入 `entries` 和 `hostedServers`。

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

## 提案

### 共用一套开发契约

将现有数据定义和纯解析逻辑抽成一份可独立使用的实现，供 CLI、注册表和桌面端共用。编辑器 Schema 由同一份定义生成，各渠道在入口处应用自己的命名规则。桌面端直接使用解析逻辑，无需依赖 CLI、Vite 或 npm。文件暂存和签名逻辑留在 SDK 之外。宿主在激活时核对实际链接的导出和授权。

沿用 Server 入口 `native.server`、`engines` 和权限请求 `hostAccess`。可选的[插槽 Worker](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) 需要相互匹配的 `workers` 声明和 `ui.worker` 权限请求。可选的 [WebView](../../implemented/simplification/2026-12-30-official-plugin-page-entry.md) 使用一个资源内联的 `com.cherryai.studio/apps/index.html`。Server 在 `setup(ctx)` 中注册扩展能力，其中 [MCP 服务](../../implemented/architecture/2026-12-30-official-plugin-mcp-server.md) 通过 `ctx.registerMcpServer` 注册。新包移除 `native.ui` 和 `contributes.mcpServers`。

### 在独立仓库里开发

提供 `cherry-plugin` 命令，保留可选的 [Vite 适配器](../../../../packages/plugin-cli/src/vite.ts)。工具包发布可直接使用的 JavaScript 和类型声明，所有依赖都能从公开渠道解析。即使只引用类型，例如 `@cherrystudio/protocol`，也要通过已发布的依赖或随包提供的声明完成解析。开发者无需安装 Electron 或检出 Cherry Studio 源码。以下是拟议模板在空目录中的用法。

```sh
npx @cherrystudio/plugin-cli init
pnpm install
pnpm build
pnpm exec cherry-plugin validate .
pnpm exec cherry-plugin pack dist plugin.tgz
pnpm exec cherry-plugin verify plugin.tgz
pnpm exec cherry-plugin publish plugin.tgz
```

模板还提供 `pnpm run release`，一条命令完成从构建到上传的全部步骤。它调用项目中锁定版本的 CLI，不会把源码工作区发布出去。

| 命令 | 可观察结果 |
| --- | --- |
| `init` | 创建私有源码工作区，声明本地 CLI 和 SDK 依赖，提供 Server 示例和可选的 Worker 与页面，在 `plugin.json` 旁生成[中英文使用说明和版本记录](../../implemented/feature/2026-12-30-official-plugin-discovery.md)（`README.md`、`README.zh.md`、`CHANGELOG.md`、`CHANGELOG.zh.md`）。 |
| `build` | 生成构建产物目录。模板的 `pnpm dev` 在本地监听改动并重新构建。其他构建器也可以直接提供产物目录。 |
| `validate` | 传入文件时检查清单。传入目录时还检查中英文使用说明，以及两份版本记录是否一致且以发布版本开头。报告出错的文件和字段。 |
| `pack` | 仅暂存允许的产物和生成的 npm 元数据。压缩包可复现，不含 Markdown、源码依赖或安装脚本。 |
| `verify` | 离线检查最终压缩包，核对调用方提供的摘要，输出身份、版本、文件清单和完整性值。 |
| `publish` | 比对包内清单与项目清单，检查文档版本，并用调用方提供的构建摘要核验压缩包。使用作者的凭据原样上传该包。`--dry-run` 只在本地检查，不写入 npm。 |

### 版本自动化

初始化时可选配 Changesets 和 GitHub Actions。作者用 changeset 选定插件、指定语义版本升级幅度并提供双语说明。版本 PR 同步更新私有工作区版本、`plugin.json`、`CHANGELOG.md` 和 `CHANGELOG.zh.md`。只有合并版本 PR 才会从该次合并的提交发布版本号上升的插件。构建与回验不接触发布凭据。发布任务根据构建摘要核对保留的压缩包。单独合并源码不会发包。作者也可以不使用 Changesets，直接手动发布。

Git 和 GitHub 共用相同的构建、校验、打包和回验操作。[官方发布流程](https://github.com/CherryHQ/cherry-studio/pull/31246) 继续负责版本选择、可复现性检查、来源证明、发布凭据、签名和撤销。社区模板无法使用这些任务或密钥。

## 兼容性与迁移

- 将[官方打包流程](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)里仅限仓库使用的开发命令改为调用共用实现。切换前，用相同输入逐字节比对 Git 和 GitHub 的新旧压缩包。已发布的 Schema 标签与现有版本保持不变。
- 只有 CLI、注册表和预览端对带版本的新版 Schema 及审核记录格式达成一致时，才为新的[社区插件包](../../implemented/architecture/2026-12-26-community-plugin-distribution.md)替换旧入口模型。保留插件 ID、npm 包名、精确版本、完整性值和版本范围。从已核验的包中提取权限请求及 Server、Worker 和页面清单。新版审核记录省去 `hostedServers`，预览无法统计动态注册的服务。已有的审核记录原样保留。明确拒绝不支持的记录，绝不将旧入口转为可执行入口。
- 在[沙箱](../../implemented/architecture/2026-12-12-sandbox-plugin-process.md)能够落实隔离和用户授权前，社区插件只允许预览。本次不开放社区代码执行、自动收录或新的市场来源。

## 验收标准

- AC1 — 在空仓库中使用打包后的工具执行 `init`。生成的项目包含 Server、Worker 和页面，无需工作区链接、私有依赖或 Electron 即可通过类型检查并完成构建。编辑后监听模式会重新构建。 (verification: SDK 负责人，隔离的消费端项目)
- AC2 — 结构相同的官方和社区项目通过同一套入口校验。Worker 缺失、权限不匹配、额外页面或静态 MCP 声明在开发端和消费端均被拒绝。 (verification: 契约负责人，共用测试样本)
- AC3 — 相同输入构建两次得到相同的压缩包。篡改内容或跨渠道替换会失败。从校验、发布到注册表预览，全程都不会运行刻意设置为抛错的入口和生命周期脚本。 (verification: CLI 负责人，压缩包测试样本)
- AC4 — 手动试运行不上传。合并模板生成的版本 PR 后，只有已回验的压缩包会原样发布到作者的作用域。普通合并、双语历史不一致或摘要变化均无法发布。重试时复用相同内容，拒绝冲突内容。 (verification: 发布负责人，隔离的注册表和工作流回放)
- AC5 — 已审核版本的预览只展示核验过的静态信息。遇到不支持的记录会明确报错，现有审核记录保持不变。审核记录被篡改、更新未审核或插件下架，都无法获得官方身份或启动任何 Server、Worker 或页面。 (verification: 注册表和宿主负责人，审核及预览测试)
- AC6 — 输入相同时，Git 和 GitHub 的压缩包与原包逐字节一致，身份和签名发布流程保持不变。安装社区模板无法获得任何官方授权。 (verification: 官方发布负责人，不使用生产凭据的双包演练)

## 风险

工作区的依赖解析可能掩盖缺失的导出，直到首次独立构建才暴露。工具包发布前持续运行独立消费端测试。发布成功容易让用户误以为插件已获准运行。CLI 输出和文档需分别说明 npm 发布、注册表审核及仅可预览的状态。
