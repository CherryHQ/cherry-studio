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

插件维护者用 `plugin.json` 提供名称和摘要，用 `README.md` 说明用法，用 `CHANGELOG.md` 记录版本历史。发布流程校验这些输入并单独签署展示资料。主进程选择兼容版本并校验对应资料。「发现」负责展示和发起用户操作。[宿主扩展](../../implemented/architecture/2026-12-28-plugin-host-extensions.md)继续负责入口与权限确认。[在线更新](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md)继续负责授权、版本准入与激活。

## Invariants

- 发布新版本时，必须在发布到 npm 之前提供可读的使用说明以及对应版本的非空更新记录。
- 展示资料必须匹配签名目录中的插件 ID、版本、源码提交和包完整性值。它不能增加版本、授予权限或指定下载地址。
- 读取 Markdown 不得执行 HTML、加载远程媒体、触发安装或启用插件。

## Lifecycle, failure, and recovery

发布流程在构建前检查两个文件，将已签名的展示资料和目录放进同一提交，再回读比对公开内容。重试同一版本时保留目录序号。续期与撤销不依赖当前 README。

「发现」向主进程请求已校验的版本。资料缺失、超限、过期或损坏时，仅展示已验证的版本信息。刷新可重试。目录校验失败时不提供安装操作。取消确认会丢弃预览凭据，即使预览在取消后才返回。

## Falsifiable assumptions and revisit conditions

当前官方插件很少。如果并发受限的详情读取影响浏览速度，先测量开销再考虑拆出摘要索引。若需长篇或多语言历史，单独调整文档大小和语言选择，保持代码准入规则不变。

## Alternatives considered

为了读取 README 提前下载压缩包会在用户选择前传输代码。默认分支的资料可能描述尚未发布的功能。将正文写入严格校验的目录会挤占撤销所需的空间，导致旧客户端无法读取目录。

## Proposal

在「发现」增加「插件」。用户可按名称、ID 或摘要搜索，从卡片阅读使用说明和版本历史。手动安装窗口保留网址、文件夹和文件入口。「插件」管理页保留管理功能和单项更新检查。

每次发布向分发分支写入一份有大小上限的签名文档。沿用现有签名密钥，以独立文档类型区分。文档包含清单展示字段和两份 Markdown。校验版本标题从新到旧排列，首条与清单版本一致。仅在浏览时获取资料。用户明确点击下载后，沿用现有权限确认流程。首次安装后保持禁用。

## Compatibility and migration

现有目录、安装包、审批文件、已安装数据和授权继续有效。Git 和 GitHub 从下次发布开始提供资料。旧版本无需重新打包。[分发契约](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md)继续负责安装包校验。

## Acceptance criteria

- AC1 — 缺少文档、更新记录为空或版本不匹配时在发布到 npm 前失败。Git 和 GitHub 自带的文档通过检查 (verification: release tests)
- AC2 — 发布和重试都生成可验证且绑定对应版本的展示资料。续期和撤销保留原有资料 (verification: isolated distribution rehearsal)
- AC3 — 无效资料无法冒充其他版本或改变准入结果。加载版本信息不会请求压缩包 (verification: main tests)
- AC4 — 「发现」可搜索插件卡片，安全展示所选 README 与版本历史。已安装的插件仍可查看。安装窗口只保留手动来源 (verification: renderer tests)
- AC5 — 用户能在新流程中取消、确认、安装、启用和更新。新增权限仍需审批 (verification: isolated Electron trial and renderer tests)

## Risks

镜像可能短暂返回旧资料。通过绑定所选版本和回退到已校验的基本信息，将影响限于文案暂时不可用。即使有签名，Markdown 渲染也必须阻止外部内容自动执行或加载。
