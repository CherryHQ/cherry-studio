# Agent Note: 企业版与社区版对比

Status: implemented

[English](2026-12-14-enterprise-community-editions.md) | 中文

## Problem

用户在看到企业版信息时，会追问它与标准产品有何区别。非企业版的名称不一致（Issue 里写“Personal edition”，`README.md` 许可部分写 `Community Edition`），且企业版触点（设置关于页企业版行、`README.md` 企业版小节）没有权威对比入口。

## Decision

非企业版统一使用`社区版（Community Edition）`，商业版本使用`企业版（Enterprise Edition）`。权威详细对比放在网站文档 `docs/website/content/contact-us/editions-comparison.md`（中文）与 `docs/website/content/i18n/english/contact-us/editions-comparison.md`（英文），并在中英文 `SUMMARY.md` 的关于分组注册。

对比用三列表格覆盖部署模式、管理与身份、数据边界、支持、许可与费用、更新策略、兼容性。未知或随协议而定的格子明确写“以协议为准 / 待公布”，并提示未列出的能力不代表不可用。

触点均链接到该页：`AboutSettings.tsx` 在企业版行旁新增 `settings.about.editions.title` 行（`Scale` 图标），按语言打开对应文档地址（中文 `/docs/zh-cn/...`，其他 `/docs/en/...`）；`README.md` 增加摘要表并链接中英文页面。本次不定义新的企业版能力，不改动定价。

## Alternatives considered

- **把“个人版（Personal edition）”作为正式名：** 已拒绝。`README.md` License 与 AGPL 的 `Community Edition` 表述是现有约定，新增“个人版”会引入第三个名称。
- **权威页只放在外部企业版官网：** 已拒绝。网站文档同步目录（`docs/website/content/`）可保持中英文配对、可评审，并能被应用与 README 同时引用。
- **在应用内放宽表对比：** 已拒绝。新增一个 `AboutLinkRow` 即可保持桌面与移动布局，详细对比集中在一页。

## Consequences

- 设置关于页出现“社区版与企业版对比”，`README.md` 出现摘要，两者指向同一权威页。
- `settings.about.editions.title` 已进入 18 个 renderer 语言包并完成翻译（英文与中、日文已本地化，其余 14 个语言包按各自企业版表述完成翻译）。
- 文档改动只在可同步的 `content/` 与 `SUMMARY.md` 内，未删除移动端指南，未编辑生成产物。

## Verification

- AC1 — `pnpm vitest run src/renderer/pages/settings/AboutSettings/__tests__/AboutSettings.test.tsx`：12 项通过，包含各语言下官网、企业版与本地化对比地址的矩阵断言，每次点击后立即断言。
- AC2 — `pnpm i18n:check`：通过（141580 条翻译），新 key 在所有语言包中有序存在。
- AC3 — `pnpm test:scripts scripts/websiteDocs/content.test.ts`：15 项通过；新页面在中英文树与两侧 SUMMARY 中均存在。
- AC4 — `git diff --check` 干净；相关 TSX 的 `pnpm exec oxlint` 干净；表格对未知项显式标注，并有未列出能力提示。
- AC5 — 设置关于页桌面与 360px 宽度的 Electron 前后截图待补（草稿缺口）；布局复用 `SettingsContentColumn`/`SettingGroup`，应用内无宽表。
