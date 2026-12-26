# Agent Note: 从文件来源重新同步系统技能

Status: implemented

[English](2026-11-10-system-skill-resync.md) | 中文

## Problem

系统导入会把来源目录复制到托管库中，因此当 `~/.claude/skills` 中的来源仓库执行 `git pull` 后，已安装的副本就会过时。`checkRemoteUpdate` 对所有非市场技能一律返回 `not_remote`，而 `importSystem` 对已导入的目录直接报错 `System skill is already imported`。唯一的变通办法是先卸载再重新导入，但这会硬删除数据行、级联删除全部 `agent_skill` 行，并插入新的技能 id——所有启用过该技能的智能体都会被静默关闭。

## Decision

来源为本地目录的系统技能现在成为可更新来源，且更新过程保持其身份不变：

- `hasSkillLocalUpdateProvenance`（`src/shared/utils/skillMarketplace.ts`）把 `source === 'system'` 且 `sourceUrl` 为 `file:`、内容哈希为目录哈希的技能视为更新来源，与原有的市场规则并存。
- `checkRemoteUpdate` 与 `applyRemoteUpdate`（`src/main/features/plugins/skills/PluginSkillDistribution.ts`）通过本地读取支持 `system` 技能：对 `file:` URL 做 `realpath` 解析，若指向托管库或镜像根目录内部、或不是目录则拒绝，并像市场拉取一样计算哈希。市场更新经 `SkillService.applyVerifiedRemoteUpdate` 在技能变更锁内提交；旧系统文件更新在 `skillService.runSkillMutationExclusive` 内校验并发布。插件承载的系统更新先在技能锁内校验（来源、基线、包树哈希、修订号、含嵌套 `.git` 的本地修改、覆盖标志、快照哈希），再在不持有技能锁的情况下经插件管线发布以避免 skill->plugin->skill 死锁，并以 `allowUpgrade`、`expectExistingInstallation`/`expectedSkillIds` 保证安装与技能身份，且经 `expectedSkillContentHashes` 在插件提交锁内复核所检查基线，使重叠的过期应用以 `REMOTE_STALE` 中止（界面随即重新检查）而非回退更新后的目录。在插件提交锁内，稳定的 `beforeSwapGuard` 重读数据行，并以两次一致的单遍哈希+`.git` 检查（`computeContentHashInspection`）检查托管树，因此在哈希过程中其文件被读完后落地的外部编辑保存会改变第二遍结果并以过期中止，而不是被静默丢弃；`afterSwapGuard` 随后在任何数据库提交前复查备份目录中被隔离的旧树，因此守卫最后一次读取与重命名之间落地的保存会随备份恢复，而不是随备份被删除，回滚时插件管理器还会把保存进已发布替换树、与暂存包不一致的文件合并进被隔离的备份（`preservePostSwapEdits`），因此备份守卫运行期间落地的第二次保存也会在安装路径恢复，而不是随被拒绝的树一起删除。所检查的快照摘要由投影事务本身直接持久化为基线（先与暂存包树校验，`expectedContentHash`），从不采用从磁盘重算的摘要，也不存在发布后纠正写入，因此投影对安装树计算摘要之前保存的编辑会在下一次检查时表现为本地修改，而不是被采纳为基线——即使纠正性 `update` 写入会失败，因为根本不存在这样的写入。裸 `SKILL.md` 包的 `author` 前言仅在对已注册包的暂存刷新中不被视为包身份，因此仅作者变更的来源更新可正常应用，而普通预览安装中不同作者仍不能替换已注册的包。修订号、`localChanges` 与显式覆盖语义与市场更新完全一致，同一数据行 id、`agent_skill` 行与镜像均保持不变。基线自愈（`healBaselineIfManagedMatches`）在变更锁内重读数据行与托管哈希，仅当原始基线仍一致时才持久化，因此旧检查不会覆盖新提交的基线。
- `importSystem` 对已注册的同源目录不再抛错，而是就地重新同步（`resyncSystemSkill`）：校验持久化的来源仍解析到被发现的同一目录，替换托管文件，刷新名称、描述、版本、标签、内容哈希、规范 `sourceUrl` 与命名空间，然后重新链接镜像并通知投影，并在技能变更锁内重验注册关系以防并发卸载重建；插件承载路径以 `expectExistingInstallation`/`expectedSkillIds` 在插件提交锁内保证安装与技能身份。显式重新导入会无条件覆盖托管副本的编辑；而检查/应用路径在存在本地修改时仍要求覆盖标志。快照递归排除所有 `.git`（与打包清理一致），投影事务直接持久化经暂存树校验的快照摘要为基线（不采用发布后重算的磁盘摘要，也不存在发布后纠正写入），因此嵌套 `.git` 不会污染基线，发布后落地的编辑也会保留为本地修改；托管侧新增的 `.git` 被视为本地修改，应用上游更新时需显式覆盖。
- 快照不可变且带漂移校验（`snapshotLocalSkillSource`）：以 `strict:true` 复制实时 `file:` 来源，把快照描述符从 `skill.md` 规范为 `SKILL.md`，再比对快照哈希与实时来源哈希，最多重试三次。持续漂移则中止并保留上一次安装，绝不发布不完整目录。
- 内容哈希感知可执行位且描述符规范化（`src/main/ai/skills/SkillInstaller.ts`）：新安装持久化 `directory-sha256-v2:`（顶层 `skill.md`/`SKILL.md` 一律按 `SKILL.md` 计算哈希，可执行文件额外计入 `:exec:` 标记并记录确切执行位；不可执行文件哈希 hex 与旧版 `directory-sha256:` 一致，但前缀不同）。当托管树与来源一致而基线过期时（`remoteHash == currentHash != baseline`），`checkRemoteUpdate` 自愈基线并返回 `up_to_date` 且 `localChanges:false`。迁移前的 `directory-sha256:` 基线可通过旧指纹识别一次，使未改动的旧安装无需显式覆盖即可更新；新的 `directory-sha256-v2:` 基线永远不会命中旧指纹，因此之后的模式编辑仍会被标记为脏并要求显式覆盖。当旧格式来源与 `directory-sha256:` 基线一致但托管树已被编辑时，`checkRemoteUpdate` 按基线格式比对并返回 `up_to_date` 且 `localChanges:true`（`applyRemoteUpdate` 则以 stale 拒绝），而不会提供会用原始上游文件覆盖编辑的破坏性更新。仅大小写重命名（对账把 `skill.md` 改为 `SKILL.md` 而来源保持小写）会导致 v2 一致而旧指纹不一致，此时跳过旧基线提前返回、走 v2 自愈路径，避免误报覆盖提示。旧基线对可执行位不可见，来源仅改模式而托管树同时被编辑时，保持为 `up_to_date` 且 `localChanges:true`，直到基线自愈为 v2（显式重新导入仍可刷新），因为旧摘要没有模式历史，无法判断是哪一侧改了模式。`directory-sha256-v2:` 前缀判断已显式排除旧前缀重叠。
- 外部导出绝不删除自占来源（`setExportEnabled`）：当导出目标正是该技能自身的 `file:` 来源（例如 `~/.agents/skills/<folder>`）时跳过导出、保留用户拥有的来源目录，仅刷新托管副本与内部镜像。
- 崩溃恢复按基线选择（`recoverInterruptedInstallWithBaseline`）：启动时保留与持久化 `contentHash` 相匹配的完整目录——新基线保留新树、旧基线回滚旧备份/清理目录，使恢复后的文件始终与记录哈希一致。当没有任何目录命中基线时（如 `.bak` → `.cleanup` 暂存失败后用户又编辑了新树），保留已存在的目标目录，不再用已过时的 `.bak` 覆盖编辑；仅当目标完全缺失或描述符明确缺失时才恢复，以避免裁剪目录行及其智能体启用状态。目标描述符读取失败（EACCES/EIO）则同时保留两棵树待重试，既不恢复也不删除。不命中基线的过时标记仅在目标与标记文件集合字节完全一致（路径、文件字节与执行位均相同）时才删除；`SKILL.md` 存在但辅助文件缺失或辅助文件被截断的替换会保留唯一完整备份，而不是删除它。下一次已验证发布（`prepareInstall`）会把保留的 `.bak` 暂存到一旁以腾出回滚槽，仅在新安装提交后删除暂存，重试失败时再恢复为 `.bak`，因此保留的备份不会阻塞重新导入的修复。已标记过时的 `.bak` 在复用槽位前会被退役（而非暂存），其 `<backup>.obsolete` 记录会经 `ensureObsoleteMarkerCleared` 验证清除，因此从 `dest` 移入的新 `.bak`（已编辑树）不会继承陈旧标记，退役或验证清除失败则在 `rename(dest, .bak)` 之前直接中止；在 `rename(dest, .bak)` 后崩溃会恢复编辑而非删除。obsolete 记录另有定长哈希伴随文件（`.<sha1(basename)>.obsolete`）：旧兄弟文件写入失败为 `ENAMETOOLONG` 时 `markObsolete` 回退写入伴随文件，所有检查同时查询旧记录、当前按基名哈希的伴随文件以及此前按绝对路径哈希的旧伴随文件，`ensureObsoleteMarkerCleared` 把 `ENAMETOOLONG` 视为不存在而非致命错误，因此 ext4 长目录名仍可导入与重新同步，而存活的伴随记录继续提供保护。一旦有目录命中已提交基线，superseded 的 `.bak.stash-*` 会被移出可恢复命名空间后清理，使后续扫描不会用陈旧副本覆盖新的编辑或在卸载后复活技能；退役列表排除以 `.bak` 结尾的条目，因此更长技能名的备份永远不会被当作另一技能的退役标记误删；退役重命名与直接删除双双失败时会留下持久的 obsolete 记录，后续扫描永不提升已过时的标记、而是重试删除；`uninstall` 会连同托管副本一起删除 `.bak`/`.cleanup`/`.bak.stash-*`。通用恢复（`recoverInterruptedInstall`）区分真正的描述符缺失（两种大小写均为 ENOENT）与瞬时读取失败（EACCES/EIO）：读取失败保留备份待重试；已标记过时的 `.bak` 会被删除而不是恢复；无已验证替换物时即使备份不完整也恢复，以保留辅助文件与注册关系，避免裁剪。
- 界面侧：技能详情页的“检查更新”入口同样面向 `system` 技能开放，`useSystemSkills.importSkill` 接受已注册候选项，系统技能对话框的导入操作可对已导入技能重新同步。只有文件夹名冲突仍被阻止。

## Alternatives considered

- 改为引用注册而不复制（见 #21202）能彻底省去同步步骤，但改动更大，且仍需要“来源已变更”的提示，因此不能覆盖本次需求。
- 用文件监听器对账数据库与磁盘（见 #14233）比显式更新路径更深入地改变归属模型。
- 把“卸载再重装”作为唯一路径，会在每次来源变更时永久丢失按智能体的启用状态。

## Consequences

无需新增 IPC 路由、Schema 或 `SkillRemoteUpdateCheck` 变体；`not_remote` 现在只适用于既非市场也非系统的来源。本地路径只能覆盖其持久化 `file:` 来源解析到同一目录的技能行对应的托管副本，绝不触及托管库或镜像根目录内部的路径。重新同步保持技能 id，因此来源变更后已有的智能体启用状态无需逐个修复。自占导出目标的来源会被保留（跳过导出），托管副本与内部镜像仍会刷新。并发的来源变更要么重试到完整快照，要么中止并保留上一次安装。干净树上的仅模式来源变更会报告 `available`，托管侧的模式编辑需要显式覆盖，崩溃恢复始终保留与记录基线一致的目录。旧版 `directory-sha256:` 安装在来源未变但托管副本已被编辑时保持 `up_to_date` 且 `localChanges:true`，绝不提供破坏性覆盖。仅大小写改名会自愈而非提示，已编辑旧基线上仅改模式的来源保持 `up_to_date` 且 `localChanges:true` 直到基线自愈（显式重新导入仍可刷新），暂存失败后的再次扫描保留中间编辑且仅在目标与过时标记字节完全一致时才清理，`SKILL.md` 存在但辅助文件缺失或被截断的替换会保留唯一完整备份，保留的备份由下一次已验证发布暂存后提交清理、不会阻塞重新导入重试，已标记过时的备份在复用槽位前退役（而非暂存）并验证标记已清除（旧记录加按基名哈希的定长伴随及绝对路径旧伴随回退，`ENAMETOOLONG` 视为不存在），清除不可验证时在重命名前中止，因此中断重试会恢复编辑而非删除，按基名哈希的伴随文件在配置搬迁/复制后仍可被发现，因此启动恢复会退役过时备份而不是用它覆盖托管编辑，目标描述符瞬时读取失败时同时保留两棵树，无目标时的不完整备份会被恢复以保留启用状态，目标命中已提交基线后 superseded 暂存会被移出可恢复命名空间后清理而不会覆盖后续编辑或在卸载后复活，退役列表排除 `.bak` 后缀因此更长技能名的备份不会被误删，双失败退役留下持久 obsolete 记录因此后续扫描永不提升已过时标记，卸载会连同恢复标记一起删除。

## Verification

- AC1 — `src/main/features/plugins/skills/__tests__/PluginSkillRemoteUpdate.test.ts`：脏技能报告 `available` 与 `localChanges`，未显式覆盖时以 `REMOTE_LOCAL_CHANGES` 拒绝，显式应用后保持技能 id 与 `agent_skill` 行；旧版 `directory-sha256:` 基线在托管已编辑但来源未变时报告 `up_to_date` 且 `localChanges:true`；系统 `file:` 来源报告 `available` 并就地应用且保持技能 id，任意深度的嵌套 `.git` 不计入基线，任意深度新增的 `.git` 需显式覆盖。`src/main/features/plugins/skills/__tests__/PluginSkillDistribution.test.ts` 以真实 `PluginManagerService` 与 `SkillService` 锁覆盖插件承载的系统路径：检查后应用不会死锁、过期修订被拒绝、嵌套 `.git` 需要覆盖、技能 id 保持不变，且重叠的过期应用（旧修订停留在发布步骤、新修订先提交）会被插件提交锁以 `REMOTE_STALE` 拒绝而非回退新目录，最终校验后落地的外部编辑保存会被插件提交锁内稳定的替换前文件系统复验拒绝，编辑与基线均保留，守卫与包替换之间落地的保存会被替换后备份检查捕获并随备份恢复，发布后落地的保存不会被采纳为基线（下一次检查以投影持久化的所检查摘要报告 `up_to_date` 且 `localChanges:true`）。两个最新竞态测试的故意故障证据：禁用回滚合并会使第二次保存保留测试失败（第二次编辑丢失），在投影中忽略 `expectedContentHash` 会使投影前编辑测试失败（被编辑的摘要成为基线）；恢复后两者均通过，且投影前编辑测试还故意让基线写入失败（`update` 抛错）仍能通过，因为不需要纠正写入。
- AC2 — `src/main/features/plugins/skills/__tests__/PluginSkillRemoteUpdate.test.ts`：插件归属技能返回 `unsupported`，非文件系统 URL 与本地来源返回 `missing_provenance`/`not_remote` 且不访问网络；系统归属先于来源校验，因此系统行返回 `missing_provenance`。
- AC3 — `src/main/features/plugins/skills/__tests__/PluginSkillDistribution.test.ts`：经 `PluginManagerService` 导入已发现的系统技能不启用智能体、阻止重复并可干净卸载；插件承载的重新导入在来源内容与作者变更后可成功执行（`allowResync` 加期望技能 id），保持技能 id、插件 id 与按智能体启用状态并刷新基线，且未带显式意图与期望 id 的重新导入被拒绝。
- AC4 — `src/renderer/hooks/__tests__/useSkills.test.ts` 与 `src/renderer/components/resourceCatalog/dialogs/skill/__tests__/SystemSkillDialog.test.tsx`：已注册的系统技能可从 Hook 与对话框重新导入，文件夹名冲突仍被阻止；所触及文件的 `npx tsc --noEmit` 与 `npx eslint` 均通过。
- 健壮性 — `src/main/ai/skills/__tests__/SkillInstaller.test.ts`（备份保留、截断覆盖、暂存提升、过时退役、定长伴随标记、搬迁存活、卸载清理）与 `PluginSkillRemoteUpdate.test.ts`（脏应用、发布/镜像失败回滚、编辑写入串行化、过期修订拒绝、旧基线已编辑未变 `up_to_date`、系统文件更新身份保持与并发保护、嵌套 `.git` 排除与本地仓库覆盖保护）；系统文件更新使用不可变快照与漂移重试、模式感知的 `directory-sha256-v2:` 基线与旧版 `directory-sha256:` 比对、递归 `.git` 排除、自占导出保留与按基线恢复。
