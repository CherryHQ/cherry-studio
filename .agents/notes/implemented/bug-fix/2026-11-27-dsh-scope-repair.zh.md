# Agent Note: 修复缺失 dsh-scope 的截断托管 DeepSeek Harness 安装

Status: implemented

[English](2026-11-27-dsh-scope-repair.md) | 中文

## 问题

托管 `@deepseek-ai/dsh@0.1.1-rc.2` 在就绪前退出，报错 `ERR_MODULE_NOT_FOUND`，缺失被 `@deepseek-ai/dsh-agent-loop` 引入的 `@deepseek-ai/dsh-scope`。`dsh-scope` 只是传递性 peer 依赖，npm 可能在缺失时仍然报告成功。DSH 依赖图约 455 个包，仅解析就需要约 12 分钟，共享的 15 分钟安装预算在 Windows 加杀毒软件冷缓存下会被截断。 plain `mise use -g` 在版本已激活时直接 no-op，缺失的 peer 仍然存在。启动时仍会拉起已损坏的二进制，只报告 `exited before it was ready (code 1)`，没有缺失包名和修复入口。

## 决策

DSH 预设携带 `installTimeoutMs: 30 * 60_000`，经 `MISE_INSTALL_TIMEOUT_OVERRIDES` 与 `FIXED_CATALOG` 传入 `installWithMise` 与 `installPipxTool`。`runMise` 在 `shellOutNpm` 时设置 `NPM_CONFIG_LEGACY_PEER_DEPS=false` 以及 `FUND/AUDIT=false`；隔离 `HOME` 本来就屏蔽用户 `.npmrc`。必需 peer 探针基于文件系统，可在同一进程内观察到重装：`createRequire` 会缓存缺失结果（在 Node 24.22.2 上可复现）， peer 恢复后仍会报失败直到重启，因此 `hasRequiredRuntimeDependencies` 改用 `fs.existsSync` 沿 `node_modules` 逐层查找，起点同时覆盖 launcher 与顶层包入口（`resolvePackageDirViaFilesystem` 加 `resolvePackageDirFromTop`，覆盖 `<install>/node_modules/<pkg>`、`lib/` 变体与 launcher 父目录等基址），确认后才判定树健康。仅有 manifest 不算证明：截断可能留下 `dsh-scope/package.json` 却缺失其导出的 `lib/index.js`，因此 `hasPeerRuntimeEntry` 同样以文件系统探针验证 peer 的运行时入口（`main`/`exports` 加 `lib/dist/index` 回退）。仅在 peer 缺失被验证时，损坏的必需 peer 安装才做按版本清理重装（先准备 Node，再 `unuse -g --no-prune` 尽力执行以保留未被引用的缓存版本、`uninstall <tool>@<broken-version>`、仅在拿不到版本时回退 `--all`、`reshim`、重新 `use`），使 Install 真正修复依赖树。仅缺 shim 时保留原树并报通用 runnable 失败；截断同时带走 shim 与 peer 时，`isPeerMissing` 直接探查当前条目的 `install_path`，已验证的 peer 缺失仍在首次 Retry 时触发清理重装，不会每次重试都把 shim 重新指向同一棵缺 peer 的树。BinaryManager 安装后门禁（`getRecipeRunnabilityFailure`，经本地化 `after_install` 错误呈现）仅报本地化通用“必需运行时依赖缺失”原因，不点名 `dsh-scope`；点名经验证的 peer 是 DSH 启动检查的诊断（`DeepSeekHarnessService` 经 `BinaryManager.isToolPeerMissing`），而非安装后门禁。`BinaryManager.installByName` 拒绝所有 Code Mate CLI（包括 `dsh`）；托管修复是独立的、归 BinaryManager 所有 的 `repairBrokenManagedDsh` 操作，它在 mutation mutex 下重新核查实时的 `broken` application 事实，对健康、缺失或外部副本失败关闭。Code 页面 deepseek-harness 的 Install 仅在快照证明托管安装已坏（`application.status === 'broken'`）时，才经 `LocalAgentInstallService.performManagedDshInstall` 委托到该修复操作；首次安装（`absent`、无可用路径）保留在 Code CLI 系统安装契约上，以便 `dsh` 可在用户 shell PATH 中可用，npm 拥有的系统副本升级仍走所有权校验的系统 npm 路径，不经 BinaryManager 影子或拒绝，system-only 回退与 npm 拥有的系统升级（`runPackageUpgrade`）在官方源与区域镜像两次尝试中都携带同样的 30 分钟预算与确定性 peer 标志。委托修复与服务 abort 竞争，使 30 分钟重装期间退出仍可在5s 停止预算内收敛，不阻塞关闭。`BinaryManager.isToolPeerMissing` 向启动方暴露该验证；`DeepSeekHarnessService.findBinary` 仅对托管（`mise`）副本在 `broken`/`unknown`/`conflict` 时直接失败且不再拉起子进程，仅在 peer 缺失被验证时点名 `dsh-scope`，否则对损坏树给出同样带 Code → DeepSeek Harness → Install 指引的通用不可运行错误（未知态保留 Retry detection，这正是 Code 页面对未证实状态提供的动作）；可用的 `system` 副本会被保留，`source: 'none'` 但 peer 缺失已验证时仍给出 Install 修复入口。修复后对非 semver（`latest`）请求的验证会将选中的可执行文件与 abort 感知的托管版本查询结果对比；当该查询短暂丢失版本证据时，已选中带具体版本的托管（`mise`）副本仍视为成功，而系统或其它无法验证的选择则按 `unsupported` 失败关闭，避免在安装已变更后把成功修复误报为失败（#19313）。

## 考虑过的替代方案

- 全局提高 15 分钟超时会拖慢所有无关工具的失败反馈。
- 不清理直接重试 `mise use -g` 会在同版本已激活时 no-op。
- 启动时静默自动重装会掩盖故障，并与 Dependencies 操作竞态。
- 仅依赖用户 `.npmrc` 卫生不足，因为隔离安装 `HOME` 已屏蔽它，而未来 mise 配置透传仍可能重新引入 legacy peer 语义。

## 影响

DSH 安装最多可持有安装锁 30 分钟，其他工具保持 15 分钟预算。已验证损坏的 DSH 在 Node 准备好后只清理受影响版本，`unuse -g --no-prune` 使失败的下载不会删掉未被引用的缓存版本，Node 失败也不会删掉基线仍可用的版本；仅缺 shim 时保留原树并通过普通 `use` 重试。系统-only 的 DSH 回退与 npm 拥有的系统升级在两次注册表尝试中都携带同样的 30 分钟预算与确定性 peer 标志。损坏 DSH 的 Install 不能与另一个 DSH 变更并发执行（现有 mutation mutex 已串行化）。损坏的托管 DSH 不再拉起，只给出 Install 指引而非仅退出码 1，仅在 peer 缺失被验证时点名 `dsh-scope`，否则给出同样带 Install 指引的通用不可运行错误（未知态保留 Retry detection），可用的系统 DSH 仍可启动。系统来源的 DSH 因无托管 application 事实而绕过 peer 门禁。

## 验证

- 回归 — `src/main/services/binaryManager/__tests__/BinaryManager.test.ts`：文件系统 peer 探针将截断树判为 broken（Windows prefix 布局经文件系统顶层包查找解析），有 manifest 但缺运行时入口的 partial peer 判为 broken、有入口时保持 applied、host 包被挪走的重构配方保持 applied；`isToolPeerMissing` 在 shim 也缺失时仍从当前条目的 `install_path` 验证 peer 缺失，peer 完好但仅缺 shim 时返回 false 以保留原树；shell-out 设置 legacy-peer-deps 为 false（另带 fund/audit 为 false）；Code Mate 门禁经 `installByName` 拒绝所有 Code CLI（包括 `dsh`）；`repairBrokenManagedDsh` 对缺失/外部副本失败关闭（`is not broken`、不执行 apply），在损坏快照且 peer 缺失已验证时以 `forceCleanReinstall` 应用于损坏版本。托管修复其余内部机制（30 分钟超时接线、Node 优先的按版本清理重装与 `unuse --no-prune`、同版本探针恢复、修复后诊断）没有自动化测试覆盖：委托测试 mock 了 `repairBrokenManagedDsh`，启动测试 stub 了 peer 检查，因此这些内部机制仅经代码检查验证。
- 回归 — `src/main/services/deepSeekHarness/__tests__/DeepSeekHarnessService.test.ts`：托管损坏且 peer 已验证时直接失败并给出 dsh-scope 与 Install，且不拉起进程；托管未知状态同样直接失败；系统损坏与系统未知保留系统路径并可启动；无 fallback 但 peer 已验证的损坏仍给出 Code → DeepSeek Harness → Install 修复入口；仅缺 shim 与 peer 存在时的损坏报通用不可运行错误且不点名 dsh-scope；缺失 peer 指引经主进程 locale 渲染（zh-CN 回归断言包名原文保留、其余文案为译文）。启动测试 stub 了 peer 检查，仅断言门禁行为，不覆盖文件系统探针本身。
- 回归 — `src/main/services/cliHost/__tests__/LocalAgentInstallService.test.ts`：deepseek-harness 在托管坏时 Code Install 委托给 `BinaryManager.repairBrokenManagedDsh()` 并返回托管路径且无系统 npm 调用（修复操作被 mock，托管侧的超时接线与按版本清理重装在此并未执行）；首次 DSH（`absent`）保留在系统 npm 并安装 `@deepseek-ai/dsh`；npm 拥有的系统升级仍走系统 npm（`@deepseek-ai/dsh@<版本>`）而不调托管修复，且区域镜像与官方源两次尝试都携带 30 分钟预算与确定性 peer 标志；活动的委托修复在 abort 时可在停止预算内收敛；预检快照 pending 时 abort 返回类型化 `stopping` 且不调用托管修复；已完成的预检会释放其 abort 监听器；区域镜像的 DSH 尝试与官方源尝试携带同样的 30 分钟预算；system-only 的 DSH 回退经系统 npm 安装 `@deepseek-ai/dsh`；全局 `installCli` 入口在托管副本损坏时仍保持 system-only，因此全局请求不会仅经托管修复便报成功；`npm root --global` 所有权查询失败时，定向升级按 `unsupported` 失败关闭，不会进而授权托管修复；`latest` 修复会对 abort 感知的托管版本做对比并在一致时成功，影子系统副本在无版本证据时按 `unsupported` 失败关闭，验证短暂丢失版本证据但已选中托管 shim 时仍成功，版本查询 pending 时 abort 收敛为 `stopping`。
- 回归 — `src/shared/data/presets/__tests__/codeCliTools.test.ts`：预设形状与目录身份保持有效。
