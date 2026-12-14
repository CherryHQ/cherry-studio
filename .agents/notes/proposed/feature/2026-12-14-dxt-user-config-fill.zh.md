# Agent Note: DXT `user_config` 占位符的补填路径

Status: proposed

[English](2026-12-14-dxt-user-config-fill.md) | 中文

## Problem

`.dxt` / `.mcpb` 清单声明 `user_config` 段(如 `apiKey`、`token`、`apiSecret` 等字段,各带 `type`、`title`、`description`、`required`、`sensitive`、`default`),server 块在 `args`、`env`、`headers` 中携带 `${user_config.*}` 占位符。安装流程应当收集这些值并在服务器运行前完成替换。

自 [#27289](https://github.com/CherryHQ/cherry-studio/pull/27289)(插件迁移,[#27591](https://github.com/CherryHQ/cherry-studio/issues/27591) 在 main `1fa4611dbb` 上验证)起,安装改走 `PluginManagerService` 与新的 package 层:

1. `parser.ts` 中的 `stripUnsubstitutedUserConfigArgs` 会静默删除内联的 `--flag=${user_config.x}` 参数,服务器根本无从得知该参数存在;而独立的 `${user_config.apiKey}` 参数和 `API_SECRET="${user_config.apiSecret}"` 环境变量被**原样**写入投影的 `mcp_server` 行。
2. `parseDxtOrMcpbPackage` 完全丢弃 `manifest.user_config`:声明永远到不了 `ParsedPluginMcpServer`、投影或 UI。
3. 迁移引入的 ownership 守卫在 MCP 设置页锁定了包管理的连接字段(command/args/env),用户也无法在设置中修复这些值。带必填占位符的服务器会用字面占位符当凭据启动、失败,而唯一的补救办法是卸载插件。

迁移前,投影出的服务器是普通可编辑行,同样的占位符至少可以在设置中手动修复。迁移说明已把安装时交互式收集 `${user_config.*}` 列为暂缓的后续项,并否决了对插件所属行的原地编辑;因此补填路径必须是一个受控例外,而不是整体解锁。

## Proposal

保留声明的结构,单独存储填写的值,并在启动时解析:

1. **解析时保留声明与占位符。** 把 `manifest.user_config` 解析进 `ParsedPluginMcpServer.userConfigFields`(key、type、title、description、required、sensitive、default)。移除 `stripUnsubstitutedUserConfigArgs`:`${user_config.*}` 占位符在投影的 `args`/`env`/`headers` 中完整保留,任何参数都不会静默消失,占位符也不会被误认为已替换的真实值。
2. **填写的值只存一个新列。** 在 `mcp_server` 上新增 `userConfig`(JSON 对象,key -> value),配套 SQLite migration、drizzle schema 与 DataApi schema。投影不读也不写这一列,因此插件升级重新投影 `args`/`env` 不会覆盖已填的值;插件所属服务器也照旧不参与 JSON 导出。
3. **占位符在启动时解析,绝不写回存储行。** 扩展 MCP 启动解析(stdio 的 `command`/`args`/`env`,SSE/streamableHttp 的 `baseUrl`/`headers`),用 `src/main/utils/mcpPackageManifest.ts` 中共享的 `performVariableSubstitution` 从该行的 `userConfig` 替换 `${user_config.*}`——legacy 的 `getResolvedMcpConfig(dxtPath, userConfig)` 路径用的正是这套基座。敏感值只存在于专用列,绝不进入投影的 `args`/`env`。
4. **必填未填时禁止启用。** 声明的必填 key 缺少值的服务器无法被打开;开关会报出一个本地化的"缺少配置"状态并列出缺失的 key。字面占位符因此永远不会到达运行中的服务器。
5. **锁之下的可编辑 Configuration 区。** 插件所属服务器的设置页保持 command/args/env 锁定,但渲染一个 Configuration 区,每个声明的 key 一个输入框(`sensitive` 时掩码,用 `default` 预填),只持久化 `userConfig` 映射。这是 ownership 锁唯一的受控例外;运行时字段照旧可编辑。
6. **安装时提示仍是后续层。** 迁移暂缓了安装时的交互式提示;本 Spec 的设置页路径已经能让每次安装无需卸载即可修复,提示层可以之后叠加。

## Alternatives considered

- **剥离所有占位符(把现有剥离扩展到独立参数与 env)。** 否决:issue 已经指出 `--token=${user_config.token}` 被静默删除的问题;剥得更多只会扩大信息丢失,且不留任何可补填的东西。
- **继续写入字面量、让服务器失败。** 否决:这正是被报告的 bug。
- **允许原地编辑投影的 command/args/env。** 迁移已否决:独立编辑会与 `plugin_installation` 漂移,并被升级覆盖。本 Spec 只编辑值映射,投影从不触碰它。
- **投影时替换进存储行。** 否决:敏感值会被复制进 `args`/`env`,每次改值都要重新投影;启动时解析与 legacy `getResolvedMcpConfig` 的先例一致,且只有一个敏感值存储点。
- **仅以安装时交互提示作为补填路径。** 暂缓:迁移已将其排除在范围外,它无法修复已安装的插件,而且日后修改值同样需要设置页区域。

## Acceptance criteria

- AC1 — 安装声明了 `user_config` 的 `.dxt` 后,投影行中的 `${user_config.*}` 占位符完整保留,字段声明记录到解析出的服务器上,不丢失任何 args/env/headers 条目(verification: unit,`parser.test.ts`、`PluginManagerService.test.ts`)
- AC2 — `mcp_server` 通过 migration 新增 `userConfig`,drizzle 与 DataApi schema 可往返;插件升级重新投影时保留已填的值(verification: unit,`db:migrations:check`、`McpServerService` 测试)
- AC3 — 启动解析从 `userConfig` 替换 `args`、`env`、`headers` 中的占位符;必填 key 未填的服务器无法启用,并显示本地化的缺失 key 状态(verification: unit,启动/`McpRuntimeService` 测试)
- AC4 — 插件所属服务器的设置页渲染可编辑的 Configuration 区(sensitive 字段掩码、default 预填),command/args/env 保持锁定,保存只持久化 `userConfig`(verification: renderer,`McpSettings` 测试)
- AC5 — #27591 场景:安装声明 apiKey/token/apiSecret 的 DXT,在设置中填值,启动后服务器以替换后的值运行;在 base 构建上,同样的安装会留下字面占位符并被静默删除 `--token` 参数(verification: unit + Electron,base/head)
- AC6 — 新 UI 字符串覆盖全部 18 个 locale,本 Spec 笔记、中文配对与 pairing 记录通过 docs gate(verification:`i18n:check`、docs gate)

## Risks

- **敏感值存储。** `userConfig` 把敏感值存在本地数据库,正如用户自有服务器的 `env` 现状;插件所属服务器依旧不参与 JSON 导出,填写的值不会随导出泄漏。
- **占位符可见性。** 投影行在锁定字段中显示原始 `${user_config.*}` 字符串。接受:它们准确标明了服务器需要什么,Configuration 区就在旁边,且必填未填的值到不了运行中的服务器(AC3)。
- **非 stdio 传输。** SSE 与 streamableHttp 服务器的 header/baseUrl 占位符走同一个 helper;AC3 覆盖。
- **范围蔓延到安装时提示。** 本 Spec 覆盖声明保留、存储、启动解析、启用守卫与设置页区域。安装时交互提示与 legacy `dxtPath` 行不在范围内,可各自后续成文。
