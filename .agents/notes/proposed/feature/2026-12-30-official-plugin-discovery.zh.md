# Agent Note: 在「发现」下载前查看官方插件介绍与版本历史

Status: proposed

[English](2026-12-30-official-plugin-discovery.md) | 中文

## Problem

安装 GitHub 前，用户需要了解它的用途、是否依赖 GitHub CLI，以及与已安装版本相比有哪些变化。现有的手动安装窗口没有提供这些信息。

## Current behavior and evidence

在 `d868cebcf134`，[发现](../../../../src/renderer/pages/marketplace/MarketplacePage.tsx)列出技能、智能体和 MCP 服务器。[安装插件](../../../../src/renderer/components/extensions/InstallExtensionDialog.tsx)将官方版本与本地来源并列。[可安装版本](../../../../src/main/features/plugins/package/official/OfficialInstaller.ts)只包含 ID、版本、字节数和可选的更新基线。插件清单在下载包内。

## Bounded context and domain model

插件根目录就是 `plugin.json` 所在目录，既可以位于多包仓库中，也可以是独立作者的仓库根目录。发布版本标识不可变的 npm 包，在线说明介绍该版本。本机安装状态决定可执行的操作。用户无需发起更新即可查看已安装插件的资料。

## Ownership and boundaries

官方与社区作者都把中英文使用说明和版本历史放在清单旁，使用相同的目录检查。官方发布流程将实际源码目录写入 npm 仓库元数据。[社区分发](../../implemented/architecture/2026-12-26-community-plugin-distribution.md)保留独立的审核和执行规则。[宿主扩展](../../implemented/architecture/2026-12-28-plugin-host-extensions.md)负责权限确认。[在线更新](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)负责版本准入、授权和激活。

## Invariants

- 发布新版本时，必须在发布到 npm 之前提供可读的使用说明以及对应版本的非空更新记录。
- 官方版本和源码提交只由签名目录确定。主进程核对 npm 的精确版本、身份和完整性标识后才使用插件相对目录。仓库、域名和文件名由宿主确定。
- 摘要只显示纯文本，不执行 HTML，不加载内嵌媒体，也不授予权限。仅在用户点击后打开外部文档。

## Lifecycle, failure, and recovery

目录检查按渠道解析清单，校验旁边相同的四份文档。官方发布流程在构建前和发布到 npm 前都执行检查。版本包含源码目录和提交信息。Markdown 不写入安装包、签名载荷或分发分支。续期与撤销不依赖工作区的文档。

「发现」向主进程请求兼容版本。介绍缺失、超限、格式异常或无法访问时，仅显示已校验的版本信息。刷新可重试。目录校验失败时不提供安装操作。取消确认会丢弃预览凭据，即使预览在取消后才返回。

## Falsifiable assumptions and revisit conditions

当前官方插件很少。如果逐项读取元数据和 README 影响浏览速度，先测量开销再考虑增加摘要索引。若其他发布者也能发布官方插件，再评估固定的源码仓库。

## Alternatives considered

提前下载压缩包会在用户选择前传输代码。默认分支的资料可能描述尚未发布的版本。集中存放文档会迫使作者在插件目录外维护文件。源码目录也不能由插件 ID 推断，例如 Git 的实现位于 `plugins/vcs`。

## Proposal

在「发现」增加「插件」。用户可按名称、ID 或摘要搜索，在线打开所选版本的 README 或版本历史。手动安装窗口保留网址、文件夹和文件入口。「插件」管理页保留管理功能与单项更新检查。

用 `README.md` 的标题和第一段作为介绍。`CHANGELOG.md` 按 `## <版本号>` 从新到旧排列，首条与清单版本一致。中文界面使用 `README.zh.md` 和 `CHANGELOG.zh.md`，其他语言使用英文。每份文档可切换到另一语言，两份更新记录覆盖相同版本。仅在浏览时读取介绍。用户点击下载后，沿用原有权限确认流程。首次安装后保持禁用。

## Compatibility and migration

现有目录、安装包、审批文件、已安装数据和授权继续有效。Git 和 GitHub 从下次发布开始提供资料。旧版本无需重新打包。[分发契约](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)继续负责安装包校验。

## Acceptance criteria

- AC1 — 官方和社区插件根目录通过相同的双语检查。缺少文件、更新记录为空或版本冲突时，官方 npm 发布提前失败 (verification: release and community tests)
- AC2 — 安装包中没有市场文档。经过重试和续期，官方仓库元数据与发布目录仍标识准确的源码目录和提交 (verification: isolated distribution rehearsal)
- AC3 — 主进程只为选定的版本读取介绍。文档不可用或 npm 数据不匹配不影响准入结果。浏览不会请求安装包 (verification: main tests)
- AC4 — 「发现」可搜索插件卡片，根据界面语言链接到所选提交的 README 和版本历史。已安装的插件仍可查看。安装窗口只保留手动来源 (verification: renderer tests)
- AC5 — 用户能在新流程中取消、确认、安装、启用和更新。新增权限仍需审批 (verification: isolated Electron trial and renderer tests)

## Risks

npm 元数据和 GitHub 可能暂时不可用。展示内容不能决定安装权限。限制读取开销，始终展示已校验的 ID、版本和包大小，以免显示名称掩盖实际下载目标。
