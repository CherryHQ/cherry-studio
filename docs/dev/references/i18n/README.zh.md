---
description: 国际化（i18n）领域契约 — 语料目录归属权、扁平键与复数模型、校验不变量、反模式与导航
sources:
  - src/renderer/i18n
  - src/main/i18n/locales
  - scripts/i18n-sync.ts
  - scripts/i18n-check.ts
  - scripts/i18n-renderer-keys.ts
  - scripts/i18n-key-format.ts
  - scripts/i18n-plurals.ts
  - scripts/i18n-glossary.json
---

# 国际化（i18n）参考

[English](README.md) | 中文

Cherry Studio 通过渲染进程与主进程各自独立的扁平 JSON 语料目录管理面向用户的本地化文案，以 `en-us.json` 为唯一真源，并由仓库 i18n 脚本进行确定性校验。

## 归属权与防腐边界

- **渲染进程与主进程语料目录（`src/renderer/i18n/locales/`、`src/main/i18n/locales/`）**：两套独立语料目录，均默认以 `en-us.json` 作为规范源语言（仅在显式校验不同基准时设置 `TRANSLATION_BASE_LOCALE`），并以 `zh-cn.json` 为译者提供语义上下文。
- **同步、检查与复数工具（`scripts/i18n-sync.ts`、`scripts/i18n-check.ts`、`scripts/i18n-key-format.ts`、`scripts/i18n-plurals.ts`、`scripts/i18n-renderer-keys.ts`）**：负责各语种键同步脚手架、字典序排序、键格式校验、复数形式校验、未使用键扫描与硬编码文案扫描。
- **术语注册表（`scripts/i18n-glossary.json`）**：手工维护的权威术语表，定义 `doNotTranslate` 受保护产品/协议名（由 `pnpm i18n:check` 强制校验）与各语种推荐译名 `terms`。
- **静态标签映射（`src/renderer/i18n/label.ts`）**：将有限动态值映射到静态翻译键，使编辑器插件与未使用键扫描器能够追踪每一个引用键。

## 领域模型

- **扁平点分语料**：每个语种文件均为按完整点分键路径字典序排列的扁平 JSON 对象（i18next 配置 `keySeparator: false`），便于 `grep` 检索与无冲突合并。
- **CLDR 复数形式**：`en-us.json` 携带 `<key>_one` 与 `<key>_other`；其他语种可按自身语言的 `Intl.PluralRules` 规则声明额外后缀（如 `_few`、`_many`），而 `COMPLETE_PLURAL_LOCALES`（`scripts/i18n-plurals.ts`）中的语种必须补齐该语言的全部复数类别。
- **独立使用分析**：渲染进程键会在 renderer、main、shared 与 packages 源码中联合扫描（因为主进程可发出渲染进程翻译键）；主进程键仅统计生产主进程源码中从 `@main/i18n` 导入的字面量 `t()` 调用。

### Pull Request 中的翻译补全

凡新增或修改面向用户文案的 PR 都必须在两套语料中一并提交同步且翻译完成的语种文件（CI 不会自动执行翻译）：

1. 在对应目录的 `en-us.json` 中添加规范英文文案，并在 `zh-cn.json` 中补充准确中文参考。
2. 在英文和中文环境下确认新文案显示正常。
3. 运行 `pnpm i18n:sync`，以 `[to be translated]` 占位符补齐其余语种键并排序。
4. 翻译所有语种中的 `[to be translated]` 条目，严格保留 `{{interpolation}}`、`<Trans>` 标签、`$t()` 引用及 `scripts/i18n-glossary.json` 中的受保护术语。
5. 提交前运行 `pnpm i18n:check` 与 `pnpm i18n:unused:check`。完整 CI 门禁与翻译提示词见[i18n 工作流与工具指南](./workflow-and-tooling.md#translation-completion-in-pull-requests)。

## 不变量

- `INV-I18N-01` — 所有渲染进程与主进程语料均为扁平 JSON 对象，每个键至少包含两个不含空白字符的非空点分段并按字典序排列。（执行保障：`scripts/__tests__/i18n-key-format.test.ts`、`scripts/i18n-check.ts`）
- `INV-I18N-02` — 所有语种必须与 `en-us.json` 保持同步（`pnpm i18n:sync` 无未提交差异），且每条译文必须完整保留 `{{interpolation}}` 插值变量、`<Trans>` 标签与属性、`$t()` 引用及 `doNotTranslate` 术语，不得残留占位符或译者注释。（执行保障：`scripts/__tests__/i18n-check-values.test.ts`、`scripts/i18n-check.ts`）
- `INV-I18N-03` — 复数键遵循各语种的 `Intl.PluralRules` 类别：拒绝该语言不支持的形式，要求完整复数语种具备全部必需类别，并在删除英文 `_other` 键时同步移除其语种专属兄弟键。（执行保障：`scripts/__tests__/i18n-plurals.test.ts`）
- `INV-I18N-04` — 生产代码中的 `t()` 调用避免动态模板字符串，且渲染进程与主进程语料中的每个键均须被源码静态引用，否则 CI 失败。（执行保障：`scripts/lint/i18n.mjs`、`scripts/__tests__/i18n-check-unused.test.ts`、`scripts/__tests__/i18n-main-keys.test.ts`）
- `INV-I18N-05` — 面向用户的 UI 文案必须外置到语料目录中，不得硬编码在源码字面量里。（执行保障：`scripts/__tests__/i18n-check-hardcoded-strings.test.ts`）

## 已废弃与反模式

- **禁止嵌套 JSON 语料对象**：语料 JSON 绝不嵌套；运行时 `keySeparator: false` 仅按完整点分键字面量查找。
- **禁止在 `t()` 中使用模板字符串**：绝不传入 `` t(`prefix.${key}`) ``——请改用显式静态值到键映射（`src/renderer/i18n/label.ts`），以便 i18n Ally 与未使用键扫描器解析。
- **禁止未经审查使用 `i18n:extract` / `i18n:lint` 重写语料**：二者不属于规范工作流，未经范围审查切勿用于批量改写语料文件。
- **禁止残留未翻译占位符或翻译后的标记**：绝不在语料值中遗留 `[to be translated]`、被译改的占位标记或解释性备注。

## 文档地图

| 文档 | 覆盖范围 |
| --- | --- |
| [i18n 工作流与工具指南](./workflow-and-tooling.md) | i18n Ally 配置、扁平键与静态映射示例、完整脚本命令表、未使用键清理流程、复数规则与 PR 翻译提示词 |
| [双语文档契约](../../i18n/README.md) | 仓库 Markdown 文档的英中配对契约（`.md` / `.zh.md` / `.i18n.yaml`） |
| [文档术语表](../../i18n/terminology.md) | 与 `scripts/i18n-glossary.json` 同步生成的英中双语术语表 |
| [i18n 术语词汇表](../../../../scripts/i18n-glossary.json) | 权威 `doNotTranslate` 列表与各语种术语译名指引 |
