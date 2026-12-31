# Agent Note: 在「发现」下载前查看官方插件介绍与版本历史

Status: implemented

[English](2026-12-30-official-plugin-discovery.md) | 中文

## Problem

安装 GitHub 前，用户需要了解它的用途、是否依赖 GitHub CLI、请求哪些权限，以及相对已安装版本有哪些变化。

## Current behavior and evidence

[发现](../../../../src/renderer/pages/marketplace/MarketplacePlugins.tsx)列出兼容的官方版本。[安装插件](../../../../src/renderer/components/extensions/InstallExtensionDialog.tsx)接受手动来源。[清单预览](../../../../src/main/features/plugins/package/parser.ts)只读取展示字段，可以在安装包准入之前介绍插件。

## Bounded context and domain model

插件根目录就是 `plugin.json` 所在目录，既可以位于多包仓库中，也可以是独立仓库。清单描述插件，发布版本标识不可变的 npm 包，市场条目将版本与在线资料关联。本机安装状态决定可执行的操作。

## Ownership and boundaries

官方与社区作者都把中英文使用说明和版本历史放在清单旁，使用相同的目录检查。官方发布流程将实际源码目录写入 npm 仓库元数据。[社区分发](../architecture/2026-12-26-community-plugin-distribution.md)保留独立的审核和执行规则。[宿主扩展](../architecture/2026-12-28-plugin-host-extensions.md)负责权限确认。[在线更新](../architecture/2026-12-29-official-plugin-online-updates.md)负责版本准入、授权和激活。

## Invariants

- 发布新版本时，必须在发布到 npm 之前提供可读的使用说明以及对应版本的非空更新记录。
- 官方版本和源码提交只由签名目录确定。主进程核对 npm 的精确版本、身份和完整性标识后才使用插件相对目录。仓库、域名和文件名由宿主确定。
- 预览可以只读取一份清单，无需分发记录。它不能认定官方身份、加载代码、读取本地文件或授予权限。只有用户主动操作才能打开外部链接。安装器单独校验实际插件包并请求授权。

## Lifecycle, failure, and recovery

目录检查按渠道解析清单，校验旁边相同的四份文档。官方发布流程在构建前和发布到 npm 前都执行检查。版本包含源码目录和提交信息。Markdown 不写入安装包、签名载荷或分发分支。续期与撤销不依赖工作区的文档。

主进程在所选版本的同一提交读取对应语言的 README、`plugin.json` 和可选的 `src/assets/icon.svg`。清单名称或版本不匹配时隐藏清单预览。文档、清单和图标分别处理读取失败。README 仅提供纯文本，不加载内嵌媒体。刷新可重试。签名目录校验失败时不提供安装操作。取消安装确认会丢弃预览凭据，即使响应在取消后才到达。

## Falsifiable assumptions and revisit conditions

当前官方插件很少。如果逐项读取元数据和 README 影响浏览速度，先测量开销再考虑增加摘要索引。若其他发布者也能发布官方插件，再评估固定的源码仓库。

## Alternatives considered

提前下载压缩包会在用户选择前传输代码。默认分支的资料可能描述尚未发布的版本。集中存放文档会迫使作者在插件目录外维护文件。源码目录也不能由插件 ID 推断，例如 Git 的实现位于 `plugins/vcs`。

## Decision

在**发现 → 插件**中按名称、ID、摘要、开发者或关键词搜索。列表不按来源分组，每张官方插件卡片单独显示「官方」标签。点击卡片查看清单。[详情](../../../../src/renderer/pages/marketplace/MarketplacePluginDetails.tsx)可独立展示插件信息、版本要求和请求的权限，无需提供安装操作。手动安装窗口保留网址、文件夹和文件入口。

名称来自清单，README 提供备用标题和简介。中文界面使用 `README.zh.md` 和 `CHANGELOG.zh.md`，其他语言使用英文。每份文档可切换到另一语言。两份更新记录覆盖相同版本，从清单版本开始按版本降序排列。只有点击下载才获取插件包。权限确认优先显示下载包中的插件名称。新安装的插件保持停用。

## Compatibility and migration

现有目录、安装包、审批文件、已安装数据和授权继续有效。Git 和 GitHub 把资料保存在各自的清单旁边。旧版本无需重新打包。[分发契约](../architecture/2026-12-18-official-plugin-distribution-and-server.md)继续负责安装包校验。

## Consequences

作者在每次发布时更新两份版本历史。元数据读取限制时间和大小。卡片展示来源标签、版本和大小。仅在没有可用名称时，才使用插件 ID 作为标签。当前插件列表只展示官方版本。独立清单预览不增加订阅源或安装渠道。

## Verification

- AC1 — `scripts/official-plugins/reproduce.test.sh` 验证官方和独立社区插件根目录，拒绝缺少文档、空更新记录和版本冲突。
- AC2 — [分发演练](https://github.com/CherryHQ/cherry-studio/pull/31201/artifacts/1)分别构建两次 Git 和 GitHub，确认包内没有 Markdown。重试和续期后，npm 元数据与发布目录仍保留源码目录和提交。
- AC3 — `PluginManagerService.test.ts` 核对实际请求、已撤销版本过滤、身份不匹配以及资料缺失或超限。`parser.test.ts` 在没有安装包且引擎不兼容时读取第三方清单。
- AC4 — `MarketplacePage.test.tsx` 验证本地化详情、搜索、主动打开资料链接以及没有官方标识的只读预览。`ExtensionsCenter.test.tsx` 覆盖手动安装窗口。Electron 试跑核对两个图标与构建产物一致，打开详情时没有请求压缩包。
- AC5 — `scripts/official-plugins/trial.sh --verify` 和 `--updates` 覆盖取消、安装后停用、单独启用、在线更新和重启。渲染进程测试验证新增权限必须重新确认。
