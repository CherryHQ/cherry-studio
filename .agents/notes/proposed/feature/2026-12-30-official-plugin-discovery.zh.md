# Agent Note: 在「发现」下载前查看官方插件介绍与版本历史

Status: proposed

[English](2026-12-30-official-plugin-discovery.md) | 中文

## Problem

安装 GitHub 前，用户需要了解它的用途、是否依赖 GitHub CLI，以及与已安装版本相比有哪些变化。现有的手动安装窗口没有提供这些信息。

## Current behavior and evidence

在 `d868cebcf134`，[发现](../../../../src/renderer/pages/marketplace/MarketplacePage.tsx)列出技能、智能体和 MCP 服务器。[安装插件](../../../../src/renderer/components/extensions/InstallExtensionDialog.tsx)将官方版本与本地来源并列。[可安装版本](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts)只包含 ID、版本、字节数和可选的更新基线。插件清单在下载包内。

## Bounded context and domain model

发布版本标识不可变的 npm 包。展示资料向用户介绍该版本。可执行的安装或更新操作由本机状态决定。已安装 GitHub 的用户在没有更新时仍可阅读版本历史。只有满足准入条件的版本才能开始下载。

## Ownership and boundaries

维护者在源码仓库的 `plugins/marketplace/<pluginId>/` 下提供 README 和更新记录。发布流程在发布到 npm 之前检查两者。主进程根据签名目录中的 `sourceSha` 和插件 ID 读取 README 标题与摘要。「发现」展示纯文本，并提供指向 GitHub 完整文档的链接。[宿主扩展](../../implemented/architecture/2026-12-28-plugin-host-extensions.md)负责权限确认。[在线更新](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)负责版本准入、授权和激活。

## Invariants

- 发布新版本时，必须在发布到 npm 之前提供可读的使用说明以及对应版本的非空更新记录。
- 只用已校验的目录数据选择源码提交和插件 ID。仓库、文件名和跳转目标由宿主确定。
- 摘要只显示纯文本，不执行 HTML，不加载内嵌媒体，也不授予权限。仅在用户点击后打开外部文档。

## Lifecycle, failure, and recovery

发布流程在构建前检查两份文档。源码提交已经标识对应的文档。Markdown 不写入安装包、签名载荷或分发分支。续期与撤销不依赖工作区的文档。

「发现」向主进程请求兼容版本。介绍缺失、超限、格式异常或无法访问时，仅显示已校验的版本信息。刷新可重试。目录校验失败时不提供安装操作。取消确认会丢弃预览凭据，即使预览在取消后才返回。

## Falsifiable assumptions and revisit conditions

当前官方插件很少。如果逐项读取 README 影响浏览速度，先测量开销再考虑增加摘要索引。若今后从其他仓库发布插件，需重新评估 GitHub 链接。

## Alternatives considered

提前下载压缩包会在用户选择前传输代码。默认分支的资料可能描述尚未发布的版本。单独复制并签署文档会重复建设发布流程。源码目录不能由插件 ID 推断，例如 Git 的实现位于 `plugins/vcs`。

## Proposal

在「发现」增加「插件」。用户可按名称、ID 或摘要搜索，在线打开所选版本的 README 或版本历史。手动安装窗口保留网址、文件夹和文件入口。「插件」管理页保留管理功能与单项更新检查。

用 `README.md` 的标题和第一段作为简短介绍。`CHANGELOG.md` 按 `## <版本号>` 从新到旧排列，首条与清单版本一致。仅在浏览时读取介绍。用户明确点击下载后，沿用原有权限确认流程。首次安装后保持禁用。

## Compatibility and migration

现有目录、安装包、审批文件、已安装数据和授权继续有效。Git 和 GitHub 从下次发布开始提供资料。旧版本无需重新打包。[分发契约](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)继续负责安装包校验。

## Acceptance criteria

- AC1 — 缺少文档、更新记录为空或版本不匹配时在发布到 npm 前失败。Git 和 GitHub 自带的文档通过检查 (verification: release tests)
- AC2 — 安装包中没有市场文档。经过重试和续期，已发布目录仍标识准确的文档源码提交 (verification: isolated distribution rehearsal)
- AC3 — 主进程只为选定的版本读取介绍。文档不可用不影响准入结果。浏览不会请求安装包 (verification: main tests)
- AC4 — 「发现」可搜索插件卡片，链接指向所选提交的 README 和版本历史。已安装的插件仍可查看。安装窗口只保留手动来源 (verification: renderer tests)
- AC5 — 用户能在新流程中取消、确认、安装、启用和更新。新增权限仍需审批 (verification: isolated Electron trial and renderer tests)

## Risks

GitHub 可能暂时不可用。此时仍显示 ID、版本和包大小。即使有介绍也要同时展示插件 ID，以免显示名称掩盖实际下载目标。
