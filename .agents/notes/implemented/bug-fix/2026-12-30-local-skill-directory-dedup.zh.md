# Agent Note: 本地目录重复导入同一技能时原地去重更新

Status: implemented

[English](2026-12-30-local-skill-directory-dedup.md) | 中文

## Problem

从本地目录重复导入同一技能时，可能持续在 `PluginsPackages` 下新增包并在 `agent_global_skill` 中产生重复记录：

- `installSkillFromDirectory` 依据 `(canonicalPath, meta.name)` 生成 `pluginId`，因此拷贝/移动目录后再次导入，或同目录修改 `SKILL.md` 名称后重导，都会新增 `skill-local-*` 包。
- `previewInstall({ kind: 'local_dir' })` 依据 `meta.name` 生成 `pluginId`，未与既有 `skill-local-*` / `skill-system-*` 包装包互相匹配，导致跨入口导入同一技能会并存多个包。
- 未声明 frontmatter `name` 的根目录 `SKILL.md` 在 `parsePluginPackage` 中会回退到暂存目录名 `package`，破坏跨入口名称匹配。

## Decision

在 `PluginManagerService` 中新增 `findMatchingLocalStandaloneSkillPluginId`，在生成新 `pluginId` 前先在已安装的本地独立单技能包装包（`source === 'local'`、`manifestSource === 'SKILL.md'`、单技能无 MCP、非内置且作者兼容）中按顺序匹配：

1. 优先按规范化后的本地源路径匹配（兼容 `file://` URL 与原始文件系统路径），覆盖同目录改名后重导以及跨入口导入同一目录。
2. 其次按规范化技能名（`NFC` + 去首尾空白 + 小写）匹配，覆盖从拷贝或移动后的目录重新导入同一技能。

`installSkillFromDirectory` 与 `previewInstall({ kind: 'local_dir' })` / `confirmInstall` 统一复用匹配到的 `pluginId` 原地升级，不再于 `PluginsPackages` 下新增包；`PluginManagerService.installSkillFromDirectory` 通过 `localSkillInstallLock` 串行化以消除并发重复建包；`parseSkillMetadata` 新增可选 `fallbackName`，使 `parsePluginPackage` 在根目录 `SKILL.md` 缺少 `name` 时回退到原始目录名而非 `package`。

## Alternatives considered

- 检测到重复技能时直接报错拦截：未采用，因为用户重复导入本地目录技能通常期望原地覆盖刷新，而非先手动卸载再导入。
- 跨所有来源匹配（含 `plugin.json` 多组件插件、远程/市场或内置插件）：未采用，以守住所有权边界，防止本地目录导入误覆真实插件或破坏远程来源归属。

## Consequences

- 若用户从两个不同本地目录导入两个不同内容但 `SKILL.md` 同名（且未区分 `author`）的独立技能，后者会原地覆盖前者，而不再并存。
- `installSkillFromDirectory` 通过 `localSkillInstallLock` 串行执行；单技能本地目录导入耗时极短且加锁顺序固定（`localSkillInstallLock` 始终先于单插件锁），无死锁风险。

## Verification

- Regression — 运行 `pnpm exec vitest run --project main src/main/features/plugins/skills/__tests__/PluginSkillDistribution.test.ts src/main/features/plugins/__tests__/parser.test.ts src/main/features/plugins/__tests__/PluginManagerService.test.ts src/main/utils/__tests__/markdownParser.test.ts`，覆盖跨路径同名技能重导、同目录改名重导、`installSkillFromDirectory` 与 `previewInstall`/`confirmInstall` 双向跨入口复用、并发导入去重、真实 `plugin.json` 插件隔离以及无 `name` 根目录 `SKILL.md` 回退命名。
