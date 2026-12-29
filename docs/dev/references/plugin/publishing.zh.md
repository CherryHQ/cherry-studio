---
description: 从受保护的主分支发布不可变 Schema、npm 插件包和签名目录，并验证中断后的重试
sources:
  - .github/workflows/plugin-release.yml
  - .github/workflows/plugin-schemas.yml
  - scripts/official-plugins/publish.sh
  - scripts/official-plugins/publish.test.sh
  - scripts/official-plugins/release.ts
  - scripts/official-plugins/reproduce.ts
  - src/main/features/plugins/package/official/distribution.json
---

# 发布官方插件

[English](publishing.md) | 中文

两个工作流都从 `CherryHQ/cherry-studio` 受保护的 `main` 分支上已评审的提交运行。[分发配置](../../../../src/main/features/plugins/package/official/distribution.json)指定公开仓库和 Schema 标签。两个环境都只允许从 `main` 部署，并要求发布审批。

## 配置发布权限

- `official-plugin-npm` 使用 OIDC。在 [npm 可信发布](https://docs.npmjs.com/trusted-publishers/)中，允许 `CherryHQ/cherry-studio` 的 `plugin-release.yml` 工作流从 `official-plugin-npm` 环境执行 `npm publish`。每个包单独配置。[npm 要求包已存在](https://docs.npmjs.com/cli/v11/commands/npm-trust/)，首次注册需与作用域所有者协调。即使只[暂存新包](https://docs.npmjs.com/staged-publishing/)，也会公开发布 `0.0.0-stage` 占位版本。
- `official-plugin-catalog` 保存 `PLUGIN_DISTRIBUTION_TOKEN`（仅对分发仓库有 Contents 写权限）和 `PLUGIN_CATALOG_SIGNING_KEY`（Ed25519 PEM）。将对应的 PEM 公钥写入仓库变量 `PLUGIN_CATALOG_PUBLIC_KEY`。只有发布者可以推进 `catalog` 或创建 `schema-v*` 标签。禁止强推或删除 `catalog`，禁止修改或删除已发布的标签，也禁止创建同名分支。

npm 和目录任务各自在发布或签名前核对公钥与[宿主固定公钥](../../../../src/main/features/plugins/package/official/trust.ts)是否一致。仅需导出公钥变量，即可在本地运行 `pnpm plugin:release verify-pin`。公钥不一致时停止发布。更换公钥需发布经过评审的宿主版本。上线前先演练密钥轮换和紧急撤销。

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

## 发布顺序

发布移除内置 Git 的桌面版之前，请验证搭载宿主 SDK `1.0.0` 的候选桌面版本能从公开目录安装两个已评审的版本。每个插件分别执行第 2、3 步。用户可单独安装任意一个包。

1. 运行 [Official plugin schemas](../../../../.github/workflows/plugin-schemas.yml)，选择 `verify` 可在运行器上执行本地检查。已有 `main` 和 `catalog` 分支时，选择 `publish` 添加不可变标签。只有空仓库才需要用 `bootstrap` 一次性创建两个分支和标签。检查三个 Schema 和两个示例的匿名回读结果。契约变化时，需使用新标签并更新清单引用。
2. 运行 [Publish official plugin](../../../../.github/workflows/plugin-release.yml)，选择 `operation=append`，填写清单中的确切名称，例如 `plugin_id=cherry.github`。仅首次发布签名目录时勾选此工作流独立的 `bootstrap` 选项。构建任务检查公开契约和目录历史，在两个全新的输出目录中分别执行插件的 `build`，然后比较压缩包。
3. 审批将已测试的压缩包发布到 npm（`@cherrystudio/official-git@1.0.0` 或 `@cherrystudio/official-github@1.0.0`）。单独审批目录任务。该任务会再次读取当前检查点，逐字节比对 npm 公开压缩包后才签名。检查公开的 `catalog.json`，确认兼容的宿主已提供手动安装入口。发布中断时用同一提交重试。压缩包字节变化时，必须使用新版本。

## 续期与撤销

在 30 天有效期结束前执行 `renew`。执行 `revoke` 或 `floor` 时均需填写 `plugin_id`，并在 `value` 中分别填写准确的 npm 完整性值或已发布的最低版本号。这些操作跳过构建和 npm 发布。若签名序号与 `catalog.json` 的变更次数不符，需先排查分支历史再重试。
