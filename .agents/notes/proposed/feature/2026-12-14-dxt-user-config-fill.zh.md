# Agent Note: DXT `user_config` 占位符的补填路径

Status: proposed

[English](2026-12-14-dxt-user-config-fill.md) | 中文

## Problem

`.dxt` / `.mcpb` 清单声明 `user_config` 段(如 `apiKey`、`token`、`apiSecret` 等字段,各带 `type`、`title`、`description`、`required`、`sensitive`、`default`),server 块在 `args`、`env` 中携带 `${user_config.*}` 占位符。安装流程应当收集这些值并在服务器运行前完成替换。

自 [#27289](https://github.com/CherryHQ/cherry-studio/pull/27289)(插件迁移,[#27591](https://github.com/CherryHQ/cherry-studio/issues/27591) 在 main `1fa4611dbb` 上验证)起,安装改走 `PluginManagerService` 与新的 package 层:

1. `parser.ts` 中的 `stripUnsubstitutedUserConfigArgs` 会静默删除内联的 `--flag=${user_config.x}` 参数,服务器根本无从得知该参数存在;而独立的 `${user_config.apiKey}` 参数和 `API_SECRET="${user_config.apiSecret}"` 环境变量被**原样**写入投影的 `mcp_server` 行。
2. `parseDxtOrMcpbPackage` 完全丢弃 `manifest.user_config`:声明永远到不了 `ParsedPluginMcpServer`、投影或 UI。
3. 迁移引入的 ownership 守卫在 MCP 设置页锁定了包管理的连接字段(command/args/env),用户也无法在设置中修复这些值。带必填占位符的服务器会用字面占位符当凭据启动、失败,而唯一的补救办法是卸载插件。

损害已经随版本发出:用当前解析器安装的服务器已经丢失了内联参数模板(被剥离的 `--token=${user_config.token}` 无法从投影行重建),且不携带任何声明。`PluginManagerService` 重新解析目录元数据时不会恢复投影行,因此仅有补填功能无法修复它们;修复路径必须来自磁盘上的包。

迁移前,投影出的服务器是普通可编辑行,同样的占位符至少可以在设置中手动修复。迁移说明已把安装时交互式收集 `${user_config.*}` 列为暂缓的后续项,并否决了对插件所属行的原地编辑;因此补填路径必须是一个受控例外,而不是整体解锁。

## Proposal

保留声明的结构,单独存储填写的值,在启动时解析,并从磁盘修复已安装的服务器:

1. **解析时保留声明与占位符。** 把 `manifest.user_config` 解析进 `ParsedPluginMcpServer.userConfigFields`(key、type、title、description、required、sensitive、default)。移除 `stripUnsubstitutedUserConfigArgs`:`${user_config.*}` 占位符在投影的 `args`/`env` 中完整保留,任何参数都不会静默消失,占位符也不会被误认为已替换的真实值。
2. **填写的值存一列,声明存另一列。** 在 `mcp_server` 上新增 `userConfig`(JSON 对象,key -> value)与 `userConfigFields`(声明的 JSON 数组,使设置页无需重新解析包即可渲染字段),配套 SQLite migration、drizzle schema 与 DataApi schema。两列归属不同:`userConfigFields` 由包派生,归投影所有,在安装、升级与修复时刷新;`userConfig` 是用户数据,投影不读也不写。插件升级增删声明时,刷新后的 `userConfigFields` 反映新清单,已填的 `userConfig` 值按字段名保留;被删除声明的值留在映射中但不再渲染。插件所属服务器照旧不参与 JSON 导出。
3. **从磁盘上的包修复已安装的服务器。** 在应用升级时(以及插件所属服务器的包目录仍存在于 `Data/PluginsPackages/<pluginId>` 时),重新解析已安装的清单,把行的 `args`/`env` 模板与 `userConfigFields` 声明重新投影,恢复旧解析器剥离的内联参数。已填的 `userConfig` 值按字段名保留;清单中已不存在的声明保留其已存值但不再渲染。无需重新安装。
4. **占位符在启动时解析,绝不写回存储行。** 扩展 stdio 启动解析(`command`/`args`/`env`),用基于 `src/main/utils/mcpPackageManifest.ts` 共享占位符 helper 构建的类型化解析器替换 `${user_config.*}`。每个 key 的解析顺序:已填的 `userConfig` 值,然后声明的 `default`,然后未设置。标量类型(`boolean`、`number`)用 `String(value)` 转换,因此 `false` 与 `0` 是真实值而不是缺失。未设置的处理:整条目占位符(等于 `${user_config.x}` 或 `--flag=${user_config.x}` 的参数,或等于 `${user_config.x}` 的 env 值)若对应未设置的可选 key,则从启动配置中省略;当占位符是前一个选项的独立操作数时(`["--database", "${user_config.database_path}"]`),该组合原样保留,并由下面的未解析占位符规则阻止启用。manifest 只携带字符串参数、不携带选项的取值元数,因此该组合同样可能是一个布尔开关加一个可选的位置参数:两者一起删除会静默关闭该开关,只删除操作数又会留下悬空的选项。无歧义的形式是合并写法(`--database=${user_config.database_path}`),它作为整条目被移除。未设置的必填 key 阻止启用(见下)。此轮之后仍未解析的任何占位符——包括嵌在更长字符串中的,如 `Bearer ${user_config.token}`——无论可选与否都阻止启用,字面量因此永远不会到达传输层。
5. **必填未填或存在未解析字段时禁止启用。** 必填 key 缺少值的服务器,或启动配置在解析后仍含 `${user_config.*}` 字面量的服务器,无法被打开;开关会报出一个本地化的"缺少配置"状态并列出缺失的 key。
6. **锁之下的可编辑 Configuration 区。** 插件所属服务器的设置页保持 command/args/env 锁定,但渲染一个 Configuration 区,每个声明的 key 一个输入框(`sensitive` 时掩码,用 `default` 预填),只持久化 `userConfig` 映射。这是 ownership 锁唯一的受控例外;运行时字段照旧可编辑。
7. **安装时提示仍是后续层。** 迁移暂缓了安装时的交互式提示;本 Spec 的设置页路径已经能让每次安装无需卸载即可修复,提示层可以之后叠加。

范围:DXT/MCPB 解析器目前只产生 stdio 服务器,因此本 Spec 只覆盖 stdio 包。远程(SSE/streamableHttp)包服务器保持不变:其解析器会对 `baseUrl` 做 URL 规范化,把 `${...}` 模板百分号编码,本 Spec 不对其做替换声明;远程声明处理留给后续笔记。

## Alternatives considered

- **剥离所有占位符(把现有剥离扩展到独立参数与 env)。** 否决:issue 已经指出 `--token=${user_config.token}` 被静默删除的问题;剥得更多只会扩大信息丢失,且不留任何可补填的东西。
- **继续写入字面量、让服务器失败。** 否决:这正是被报告的 bug。
- **允许原地编辑投影的 command/args/env。** 迁移已否决:独立编辑会与 `plugin_installation` 漂移,并被升级覆盖。本 Spec 只编辑值映射,投影从不触碰它。
- **投影时替换进存储行。** 否决:敏感值会被复制进 `args`/`env`,每次改值都要重新投影;启动时解析与 legacy `getResolvedMcpConfig` 的先例一致,且只有一个敏感值存储点。
- **启动时直接重写数据库来修复而不重新解析。** 否决:被剥离的内联参数只存在于磁盘上的清单中,任何行里都没有,只有重新解析才能恢复。
- **仅以安装时交互提示作为补填路径。** 暂缓:迁移已将其排除在范围外,它无法修复已安装的插件,而且日后修改值同样需要设置页区域。

## Acceptance criteria

- AC1 — 安装声明了 `user_config` 的 `.dxt` 后,投影行中的 `${user_config.*}` 占位符完整保留,字段声明记录到解析出的服务器并写入 `userConfigFields`,不丢失任何 args/env 条目(verification: unit,`parser.test.ts`、`PluginManagerService.test.ts`)
- AC2 — `mcp_server` 通过 migration 新增 `userConfig` 与 `userConfigFields`,drizzle 与 DataApi schema 可往返;投影在安装、升级与修复时拥有并刷新 `userConfigFields`,且从不覆盖 `userConfig`;插件升级新增声明后可在设置中渲染,删除声明后停止渲染,两者都按字段名保留已填的值(verification: unit,`db:migrations:check`、`McpServerService` 测试)
- AC3 — stdio 服务器的启动解析从 `userConfig` 替换 `command`/`args`/`env` 中的占位符,应用声明的 `default` 并对 `boolean`/`number` 做 `String()` 转换;未设置的可选整条目占位符被省略;未设置的必填 key 或任何未解析的内嵌占位符阻止启用并显示本地化的缺失 key 状态;在所有情况下,没有任何 `${user_config.` 字面量到达传输层;合并写法情形在 key 未设置时把 `["--database=${user_config.database_path}", "--timeout", "30"]` 解析为正好 `["--timeout", "30"]`,而独立操作数情形 `["--database", "${user_config.database_path}", "--timeout", "30"]` 在 key 未设置时阻止启用并指出 `database_path`,而不是丢弃其中任何一个 token(verification: unit,启动/`McpRuntimeService` 测试,覆盖必填已填、可选未填、必填未填、内嵌未解析、`false`、`0`、合并条目省略与独立操作数阻止八种情形)
- AC4 — 插件所属服务器的设置页渲染可编辑的 Configuration 区(sensitive 字段掩码、default 预填),command/args/env 保持锁定,保存只持久化 `userConfig`(verification: renderer,`McpSettings` 测试)
- AC5 — #27591 场景:安装声明 apiKey/token/apiSecret 的 DXT,在设置中填值,启动后服务器以替换后的值运行;在 base 构建上,同样的安装会留下字面占位符并被静默删除 `--token` 参数(verification: unit + Electron,base/head)
- AC6 — 新 UI 字符串覆盖全部 18 个 locale,本 Spec 笔记、中文配对与 pairing 记录通过 docs gate(verification:`i18n:check`、docs gate)
- AC7 — 升级修复:用当前(剥离式)解析器安装的插件数据库,在应用升级时从磁盘上的包重新解析其投影行,恢复被剥离的 `--token=${user_config.token}` 参数模板与声明,且不触碰已填的值;用户随后在设置中填值并成功启动,无需重新安装包(verification: unit,`PluginManagerService` 修复测试)

## Risks

- **敏感值存储。** `userConfig` 把敏感值存在本地数据库,正如用户自有服务器的 `env` 现状;插件所属服务器依旧不参与 JSON 导出,填写的值不会随导出泄漏。
- **独立操作数的占位符改为阻止启用。** 若 manifest 把 `--flag ${user_config.x}` 写成两个条目而 `x` 未设置,则在该 key
  填写前或 manifest 改为合并写法前无法启动。接受:另一种做法是猜测该选项是否取值,而任何猜测都会静默改变服务器的参数。
- **占位符可见性。** 投影行在锁定字段中显示原始 `${user_config.*}` 字符串。接受:它们准确标明了服务器需要什么,Configuration 区就在旁边,且未解析的占位符到不了运行中的服务器(AC3)。
- **修复性重新解析的漂移。** 升级时的重新解析信任磁盘上的包,这与最初投影所用的是同一来源;如果目录缺失,该行保持原状,服务器停留在当前(损坏但不活动的)状态,直到重新安装。
- **范围蔓延到安装时提示或远程包。** 本 Spec 覆盖 stdio 的声明保留、存储、修复、启动解析、启用守卫与设置页区域。安装时交互提示、远程包占位符处理与 legacy `dxtPath` 行不在范围内,可各自后续成文。
