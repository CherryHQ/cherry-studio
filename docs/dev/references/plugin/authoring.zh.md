---
description: 在独立仓库中构建并发布社区插件
sources:
  - packages/plugin-cli/src/cli.ts
  - packages/plugin-cli/src/init.ts
  - packages/plugin-cli/src/project.ts
  - packages/plugin-cli/src/archive.ts
  - packages/plugin-cli/src/publish.ts
  - packages/plugin-cli/src/npmRegistry.ts
  - packages/plugin-cli/templates/version-plugin.mjs
  - packages/plugin-cli/templates/release.yml
  - packages/agent-plugin-format/src/schema.ts
  - packages/agent-plugin-format/src/community.ts
  - scripts/official-plugins/registry.ts
  - scripts/official-plugins/registryCli.ts
---

# 发布社区插件

[English](authoring.md) | 中文

使用 Node.js 24 和 pnpm 12。请选择你有权发布的 npm 作用域。例如，`plugin.json` 中的 `alice.notes` 对应 `@alice/cherry-plugin-notes`。源码项目的 `package.json` 保持私有。`cherry.`、`cherrystudio.` 和 `builtin.` 前缀由宿主保留。

## 创建项目

```sh
npx @cherrystudio/plugin-cli init notes --name alice.notes --worker --page
cd notes
pnpm install
pnpm run typecheck
pnpm dev
```

[模板](../../../../packages/plugin-cli/src/init.ts)始终包含服务端入口。省略 `--worker` 可跳过交互式摘要，省略 `--page` 可跳过隔离的 WebView。编辑器使用的 `community.schema.json` 与 CLI 共用同一套定义。`pnpm dev` 监听本地改动并重新构建，不会将插件载入桌面会话。打包前请先停止监听。

在 `extensions.com.cherryai.studio` 中声明宿主要求。`engines.sdk` 指定宿主契约版本范围，SDK 和 CLI 依赖指定开发工具版本。服务端导入和 Worker 声明见[插件依赖](README.md)。在 `setup(ctx)` 中注册插件功能，包括 MCP 服务。

## 校验插件包

```sh
pnpm build
pnpm exec cherry-plugin validate .
pnpm exec cherry-plugin pack dist notes.tgz
pnpm exec cherry-plugin verify notes.tgz
pnpm exec cherry-plugin publish notes.tgz --dry-run
```

也可以用其他构建工具生成 `dist`。只有构建阶段会运行项目代码。`validate plugin.json` 仅检查清单。`validate .` 还会检查同目录的[双语使用说明和版本历史](publishing.md)。两份版本历史应覆盖相同的版本，按版本号从新到旧排列，首条版本号须与清单一致。

`pack` 接收构建产物目录和一个新文件名，生成 npm 元数据，并拒绝额外文件。请将源码、生命周期脚本和 Markdown 文档放在构建产物目录之外。`verify` 离线输出包名、确切版本、文件清单和 SHA-512 摘要。校验或发布保留的产物时，可通过 `--integrity` 传入完整的 `sha512-…` 值。预演会逐字节核对源码和归档中的清单，不会上传。

## 发布或核对上传结果

先登录有权向目标作用域发布的 npm 账号。运行 `pnpm exec cherry-plugin publish notes.tgz` 上传已核验的文件。也可以运行 `pnpm run release`，构建后将归档保留在 `releases/alice.notes-1.0.0.tgz`，再上传。加上 `--dry-run` 可预演这一流程。稳定版使用 `latest` 标签，预发布版使用 `next`。

如果没有收到 npm 的响应，请保留原文件，按提示执行带有 `--retry` 和原始摘要的 `publish` 命令。该命令只核对 npm 上的确切版本。摘要相同即确认成功，内容不同就需要换新版本。查不到版本或无法确认时，结果仍为待确认。若已确认 npm 没有接受过该文件，可以去掉 `--retry`，再次提交同一份归档。

## 自动生成版本 PR

在独立 GitHub 仓库中，可给 `init` 加上 `--changesets`。提交 `pnpm-lock.yaml`，允许 Actions 创建拉取请求，配置有权向目标作用域发布的 `NPM_TOKEN`。参考 `.changeset/README.md` 创建变更记录。每条记录指定私有源码包名和 `patch`、`minor` 或 `major` 升级幅度。在 `## en` 下写英文说明，在 `## zh` 下写中文说明。

推送到 `main` 后，Changesets 可以创建或更新版本 PR。[版本脚本](../../../../packages/plugin-cli/templates/version-plugin.mjs)同步两份清单和两份版本历史。只有合入机器人从同仓库 `changeset-release/main` 分支创建的版本 PR，才会针对合并提交执行[发布流程](../../../../packages/plugin-cli/templates/release.yml)。构建任务不接收 npm 凭据，会保留校验过的归档。独立的发布任务核对摘要，再与第一个父提交比较，确认插件身份一致且版本升高。只有上传步骤能读取 npm 令牌。重新运行失败的发布任务时，会核对保留的产物。

## 申请审核

在 `CherryHQ/cherry-studio-plugins` 提交确切的 npm 包名和版本，申请审核。[社区注册表](../../../../scripts/official-plugins/registry.ts)会独立下载并校验发布包。格式版本 2 的审核记录包含身份、摘要、引擎版本范围、申请的权限和静态入口。旧格式记录需要重新审核。更新注册表时不能直接替换已审核版本的内容。

社区插件仅支持只读预览。发布或收录不会授予执行权限、添加官方签名或自动安装插件。
