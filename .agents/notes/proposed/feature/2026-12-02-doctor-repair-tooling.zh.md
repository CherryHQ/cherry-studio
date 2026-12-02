# Agent Note：为无法启动的 Cherry Studio 提供体外 Doctor 修复工具

Status: proposed

[English](2026-12-02-doctor-repair-tooling.md) | 中文

## 问题

Cherry Studio 现有的恢复路径都假设进程能启动。`DoctorService` 运行在 `WhenReady` 阶段，只能从已打开的窗口进入。启动配置失败对话框只覆盖启动配置不可读一种情况。备份还原入口需要应用本身、界面以及一个能同步打开的数据库。`DbService` 失败时，致命服务对话框只提供退出和重启，顶层 catch 记录日志后退出。当用户的数据库损坏、SQLite 文件被截断或迁移已无法应用时，产品内没有任何出路：他们看到的只是一个退出对话框或崩溃循环，唯一的选择是手工改文件或重装，而重装会丢弃数据。

帮助这些用户还需要一个智能体。为损坏的 schema、残留锁、半途中断的还原日志或坏掉的偏好数据选择修复方式属于判断型任务，把所有修复都写死在代码里只会交付臆测性的修补。因此工具必须能在没有应用的情况下调用模型，同时保证用户数据可恢复，并且模型不能悄悄把它毁掉。

## 方案

交付一个独立的 `packages/doctor/` 包，在 Electron 之外运行：经过校验的引导脚本、由 Bun 运行时执行的 TypeScript CLI，以及执行修复的 Crush 智能体。CLI 是围绕三条不变量构建的状态机：没有经过验证的备份就不做任何修改；模型验证不通过就不修复；每一步破坏性操作都写入账本，由账本决定能否回滚。该包按平台发布归档，供在线一行命令入口使用，同时复制进应用资源，使能运行的应用可以把它交给用户。

### 交付与引导

`packages/doctor/` 是私有 ESM 包，用 tsdown 构建为单个 `dist/doctor.mjs`。仓库脚本为每个受支持的目标组装一个归档：`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`、`win32-x64`、`win32-arm64`。每个归档包含 `doctor.mjs`、`crush/` 提示词资产、取自 `resources/binaries/<platform>-<arch>/` 的该平台 Bun，以及各平台入口脚本。组装器在归档旁写出 `checksums.txt` 与 `manifest.json`。上传到托管主机属于发布步骤，不在本 PR 内；基础 URL 是构建期输入，每个入口都接受 `CHERRY_DOCTOR_BASE_URL` 和版本覆盖以便测试。

在线入口为 `doctor.sh`（macOS、Linux，`curl -fsSL <base>/doctor.sh | sh`）、`doctor.ps1`，以及一个双击即可运行且无需修改执行策略的 `doctor.cmd` 包装。入口检测操作系统与架构，建立临时目录，下载 `manifest.json` 与对应归档，解压前逐个校验 SHA-256，解压后执行 `bun doctor.mjs`。下载只允许 HTTPS，仅测试时接受回环地址的明文 HTTP。不需要预装 Node、Python、`sqlite3` 或 WSL，因为 Bun 随包提供并内置 `bun:sqlite`。

Crush 本身不随包分发。修复开始时，Doctor 从 `charmbracelet/crush` 官方 GitHub Release 下载当前目标的固定版本资产，按 SHA-256 白名单校验，解压到会话的 `downloads/` 目录，并在同一会话的后续尝试中复用这份已校验的二进制。这样归档与应用内置资源都保持很小，二进制的再分发交由上游发布主机。下载失败或校验不通过会在账本离开 `backup` 之前停止，此时没有做任何修改，也无需回滚。

### 阶段一 —— 只读预检

Doctor 以交互模式打开终端，stdin 不是 TTY 时拒绝运行。任何写入之前：

1. **定位用户数据。** 便携版在设置 `PORTABLE_EXECUTABLE_DIR` 时使用 `<exe 目录>/data`。否则复现 `bootConfigService` 的约定：读取 `~/.cherrystudio/boot-config.json` 的 `app.user_data_path[规范化可执行文件路径]`。再否则使用平台默认值：macOS 为 `~/Library/Application Support/Cherry Studio`，Windows 为 `%APPDATA%\Cherry Studio`，Linux 为 `~/.config/Cherry Studio`。若存在多个数据库候选，Doctor 逐一报告大小与修改时间，优先匹配已解析的用户数据目录，并让用户选择而不擅自猜测。数据库为 `<userData>/Data/cherrystudio.sqlite`；日志在 macOS 为 `~/Library/Logs/Cherry Studio`，其余平台为 `<userData>/logs`。
2. **检测运行中的实例。** 应用持有单实例锁；Doctor 检测到后提供“退出并继续”或“中止”，因为在活动 SQLite 文件上修复不安全。
3. **诊断。** `PRAGMA quick_check`，失败时再执行 `PRAGMA integrity_check`；零字节数据库；孤立的 `-wal`/`-shm`；`__drizzle_migrations` 与随包迁移列表不一致（缺失或超前）；`Data/restore-journal.json` 不可读或残留还原暂存目录；`app-error.*.log` 中的致命记录与最近崩溃时间；数据目录不可用或只读，以及磁盘余量。
4. **报告。** 每个发现都有稳定分类、证据路径，以及将要求智能体遵循的修复策略。预检从不写入用户数据。

### 阶段二 —— 服务商与模型发现

对 `user_provider` 与 `user_model` 做只读查询：

- 至少有一个启用密钥的启用服务商；密钥值只留在内存；
- 每个服务商的有效 base URL：优先使用 `endpoint_configs['openai-chat-completions']` 中的用户覆盖，其次按 `providerId` 或 `presetProviderId` 匹配随附的 `packages/provider-registry/data/providers.json`（按当前版本渠道）；
- 与提供方关联的启用聊天模型，含能力、上下文窗口、价格，以及是否为用户新增；
- 可读取偏好来源时，用户当前默认模型。

Doctor 只对 v1 可验证的候选排序：具备可用密钥的 OpenAI 兼容 `chat/completions` 端点。排序为：用户当前默认，其次同时具备函数调用、推理、长上下文能力，其次输入加输出价格更低，其次非用户新增，最后按服务商顺序。Doctor 打印所选模型、服务商，并提示使用该模型修复可能产生服务商费用。手动模式下提供同一清单。若没有可验证的候选，Doctor 在备份前停止并说明缺什么；它绝不退回未验证的模型，因为一次无效模型会浪费唯一的修复机会。

验证先 `GET /models`（尽力而为），再发一次 `POST /chat/completions`，temperature 0、`max_tokens: 8`，要求精确回复 `OK_CHECK`；去除空白后，任何其他内容都算失败。候选链受单次请求超时与总尝试次数限制，每个失败都带 HTTP 状态或传输错误上报。需要 Anthropic、Gemini、OAuth、IAM 或 Cherry 托管认证的服务商在 v1 中排除；报告会说明这一点，而不是假装已完成验证。

### 阶段三 —— 备份、风险闸门与 Crush 修复

备份在智能体启动前由 Doctor 生成，而不是由模型生成。默认 `full` 模式归档 `Data`、`Runtime` 与 `Local Storage`（排除还原暂存与还原会话），加上最新日志与 `boot-config.json`；`db` 模式只归档数据库、`boot-config.json` 与最新日志；`minimal` 只归档数据库。归档中的数据库是 `VACUUM INTO` 快照，包含已提交的 WAL 内容，且不触碰活动数据库。归档写在数据目录之外，记录其 SHA-256，并且只有在重新打开归档并校验内部数据库后，账本才进入 `backup`。

随后 Doctor 打印修复可能做出的具体改动、文件级范围，以及 Crush 将以两级 yolo（`-yy`）运行——即允许执行该用户账户能运行的任何命令——并声明风险由用户自担（“风险自担”）。用户键入明确确认后才继续；若用户放弃 `full` 而选择 `db` 或 `minimal`，需要第二次确认。

只有在该确认之后，Doctor 才下载并校验 Crush 到会话的 `downloads/` 目录。二进制就绪前账本停留在 `backup`，随后在进程启动前立即转入 `running`。

Crush 的运行方式：

```
crush run --cwd <userData> -D <sandbox data dir> -y -y \
  --prompt <crush/AGENTS.md> --prompt <crush/skills/cherry-doctor/SKILL.md> --prompt <generated context>
```

同时设置 `CRUSH_GLOBAL_CONFIG` 指向一个权限 `0700` 的临时目录，内含生成的 `crush.json`（服务商与模型条目、权限），`CRUSH_SKILLS_DIR` 指向随包技能，`CRUSH_DISABLE_PROVIDER_AUTO_UPDATE=1`、`CRUSH_DISABLE_METRICS=1`。用户的全局 Crush 配置与技能从不读写；临时目录在运行结束后删除。

提示词定义契约：基于证据诊断，做恢复启动所需的最小改动，绝不删除用户行或会话数据，绝不打印或持久化 API 密钥，绝不修改备份，把每个操作及结果追加到 `PROGRESS.md` 与 `COMMANDS.md`，把发现写入 `FINDINGS.md`，证据不足时停止并报告而不是猜测。Doctor 监视账本从 `running` 到 `succeeded`/`failed` 的迁移；若 Crush 退出或终端在 `running` 状态下中断，结果记为 `failed`，即回滚触发条件。

### 阶段四 —— 验证、回滚、清理

账本状态为 `preflight`、`backup`、`running`、`succeeded`、`failed`、`rolled_back`，并记录预检安装指纹（解析后的数据路径、SQLite 文件标识与大小）和备份摘要。Crush 退出后，Doctor 验证启动：退出任何运行中的实例，重新启动应用，等待有限时间，要求进程存活且没有新的致命日志。

- 成功：打印改动与备份位置报告，然后询问是否删除沙箱数据目录、临时 Crush 配置与下载临时目录；备份默认保留，仅在用户明确第二次回答后删除。
- 失败：回滚，但仅当账本为 `running` 或 `failed`。若当前数据库标识与预检指纹不同（用户重装并产生了新数据库），Doctor 不覆盖它，而是把备份还原到隔离目录并解释两条路径。否则在单个 `ATTACH` 事务中把备份数据库放回（对快照账户范围执行 `INSERT OR REPLACE`，然后删除该范围内的新增行），任何语句失败都会自动回滚；活动数据库损坏到无法打开时改为整文件替换。启动配置从备份恢复，应用重新启动，账本变为 `rolled_back`。
- 任何结果下，备份始终是可恢复的凭据。

API 密钥值绝不进入账本、报告、`FINDINGS.md`、生成的 Crush 配置（除生成的服务商条目外）或终端输出；所有打印与持久化文本在构造时就做脱敏，并有单元测试扫描报告与账本中的密钥材料。

### 应用打包

`scripts/packaging/before-pack.js` 把构建产物（Bundle、提示词、技能、服务商注册表、入口脚本）复制到 `resources/doctor/`，`electron-builder.yml` 在 `extraResources` 中加入 `resources/doctor → doctor`。因此已打包的应用无需额外安装即可运行同一个 Doctor。启动发生致命失败时——由 Application 对话框处理的 `ServiceInitError`，或进入顶层 catch 的意外错误——错误对话框在退出与重启之外提供 **运行 Doctor**。选择后会在新的交互式终端中启动随包的 `bun doctor.mjs --user-data <当前用户数据> --executable <应用可执行文件> --locale <en|zh>`（macOS 使用 Terminal、Windows 新开控制台、Linux 探测终端模拟器），随后退出应用，因为 Doctor 需要 TTY 且必须在没有活动 SQLite 句柄的情况下运行。产物缺失时（例如未完成引导的开发检出）隐藏该按钮，顶层 catch 仅在 Electron 就绪后显示“退出/运行 Doctor”对话框。

## 备选方案

- 扩展应用内 `DoctorService`：进程无法启动时它无法运行，而这正是全部目标人群。
- 第二个 Electron 二进制或极简 Node 运行时：数百 MB，仍需原生 SQLite，也没有解决托管问题。
- 纯 Node 加 `node:sqlite`：需要用户自装运行时，且该模块仍属实验性并受版本限制。
- Shell 加 `sqlite3` CLI：Windows 默认不带 `sqlite3`，且用 shell 从服务商行提取 JSON 非常脆弱。
- 在 `ELECTRON_RUN_AS_NODE` 下复用应用自带的 `better-sqlite3`：原生模块绑定 Electron ABI，而重装首先删除的正是它，无法作为恢复路径。
- 下载并运行 Claude Code 而非 Crush：为同样的单一修复任务引入更大的二进制，没有偏好理由。
- 让模型输出 SQL、由 Doctor 执行：更安全，但剥夺了智能体检查日志、schema 与文件状态的能力，而多数非数据库故障恰恰在那里。
- 把服务商凭据写入用户全局 Crush 配置：在另一处持久化一份 API 密钥副本，并会与既有配置冲突。
- 通过重跑迁移或修复逻辑来回滚：先前状态未知，只有快照可信。
- 本地 Web UI：代码更多、安全面更大，用户步骤也比终端会话更多。

## 验收标准

- AC1 — 在每个受支持目标上，在线入口通过 HTTPS 下载清单与归档，拒绝 SHA-256 与清单不符的归档，并在无需预装 Node、Python、`sqlite3` 或 WSL 的情况下用随包 Bun 启动 Doctor。(verification: packaged artifact, owner: release/tooling implementer)
- AC2 — Doctor 能解析便携、启动配置重定位与默认用户数据位置，在多个数据库候选时报告大小与修改时间而不擅自选择，并在找不到用户数据或数据库时不写任何内容即退出。(verification: unit, owner: preflight implementer)
- AC3 — 预检能报告损坏数据库、零字节数据库、孤立 WAL/SHM、迁移漂移、中断的还原日志、只读或空间耗尽的数据目录以及致命日志，每项带分类与证据路径，且不修改用户数据。(verification: unit + Electron fixture, owner: diagnosis implementer)
- AC4 — 服务商与模型发现能报告带可用密钥的启用服务商，以及带有效 base URL（用户覆盖或随包注册表）的启用聊天模型，且终端输出、报告与任何持久化产物都不含密钥值。(verification: unit, owner: discovery implementer)
- AC5 — 自动模式选择确定性的推荐模型并打印费用提示；手动模式列出同一候选；不存在 OpenAI 兼容候选时，Doctor 在备份前退出并说明缺失的能力。(verification: unit, owner: selection implementer)
- AC6 — 验证只接受精确的 `OK_CHECK` 回复，失败时按有限候选链迭代并记录每次尝试的原因，全部失败时停止且不修复。(verification: unit + packaged artifact with a local mock server, owner: validation implementer)
- AC7 — Crush 启动前，所选备份模式生成包含一致 SQLite 快照的归档，其 SHA-256 记入账本，Doctor 重新打开归档与数据库完成校验；备份失败会阻断修复。(verification: unit, owner: backup implementer)
- AC8 — 风险闸门打印修复范围、`-yy` 语义与风险自担提示，要求键入确认，降低备份模式时要求第二次确认，且无 TTY 时拒绝运行。(verification: unit, owner: run-gate implementer)
- AC9 — Crush 以随包提示词与技能、仅含所选服务商与模型的临时 `0700` 全局配置、沙箱数据目录和 `-yy` 启动；用户全局 Crush 配置不变，运行后临时配置被删除。(verification: unit, owner: agent integration implementer)
- AC10 — Crush 失败或中断，或重启后仍无法存活或出现新的致命日志时，还原备份数据库与启动配置，校验完整性，重启应用，并将账本标记为 `rolled_back`。(verification: unit + Electron, owner: rollback implementer)
- AC11 — 数据库标识与预检指纹不同时，回滚拒绝覆盖，改为还原到隔离目录并报告两个位置。(verification: unit, owner: rollback implementer)
- AC12 — 成功修复后重启应用，确认其存活且无新的致命记录，打印含备份位置的报告，并且仅在用户回答清理提示后删除沙箱与临时文件，默认保留备份。(verification: Electron, owner: verification implementer)
- AC13 — `pnpm --filter @cherrystudio/doctor build` 为每个受支持目标产出一个归档及 `checksums.txt`、`manifest.json`，且打包后的 Cherry Studio 含的 `resources/doctor` 使用自带 Bun 运行，无需预装 Node、Python 或 `sqlite3`。(verification: packaged artifact, owner: release/tooling implementer)
- AC14 — 该包具备双语用户修复指南，且本 Agent Note 三件套通过文档门禁。(verification: docs gate, owner: documentation implementer)
- AC15 — 致命启动失败时显示含 **运行 Doctor**（顶层 catch 仅退出）的对话框，在交互式终端中针对当前用户数据目录、携带应用可执行文件与语言启动随包 Doctor，随后退出应用；无法解析产物时不显示该操作。(verification: unit + packaged artifact, owner: startup launcher implementer)
- AC16 — Crush 不随归档或应用资源分发；备份与风险确认之后，Doctor 下载当前目标的固定版本资产，拒绝校验和不匹配，把二进制解压到会话的 `downloads/` 目录，在同一会话内复用已校验副本，并在下载失败时于进入 `running` 前明确报错停止。(verification: unit, owner: agent integration implementer)

## 风险

- `-yy` 让模型以用户权限执行任意命令。备份、账本门控的回滚、独立工作数据与明确风险提示只能降低而无法消除该风险；本 Spec 不声称提供沙箱。模型若破坏了备份范围之外的文件，无法完全恢复，因此默认使用 `full`，缩减模式需要第二次确认。
- 修复模型会读取服务商凭据，也可能读取数据库中的会话内容。除发往所选服务商端点外，密钥不离开本机，提示词也禁止打印；但发送出去的内容适用模型服务商的数据处理规则。
- 大型 `Data` 目录的备份可能达数 GB。预检报告预估大小与可用空间；空间紧张的机器可选 `db` 模式，代价是还原范围更窄。
- 回滚恢复的是修复前状态，因而会丢弃备份与回滚之间的合法写入，包括应用短暂运行期间的用户操作；指纹守卫可防止覆盖全新安装。
- Crush 在修复时从官方发布主机下载，按版本与 SHA-256 白名单固定；下载失败或校验不匹配会在任何修改之前阻断修复。二进制不再随 Doctor 分发，因此修复依赖该主机可达。
- v1 的服务商覆盖仅限 OpenAI 兼容的密钥认证。仅支持 Anthropic、仅支持 Gemini、OAuth、IAM 或 Cherry 托管服务商的用户，在后续适配器验证其端点之前无法运行修复；Doctor 会报告这一点，而不是执行未经验证的修复。
- 在线引导脚本本身是供应链面。它限制为 HTTPS、清单校验和与固定基础 URL，但主机被攻破仍会下发恶意 Doctor；对清单签名可作为后续改进。
- Linux 支持面向 glibc；musl 发行版与不受支持的架构不在 v1 覆盖范围内。
