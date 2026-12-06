# Agent Note：为无法启动的 Cherry Studio 提供带本地界面的体外 Doctor 服务

Status: proposed

[English](2026-12-02-doctor-repair-tooling.md) | 中文

## 问题

Cherry Studio 现有的恢复路径都假设进程能启动。`DbService` 失败时，致命服务对话框只提供退出和重启，应用内恢复入口不可达。当用户的数据库损坏、SQLite 文件被截断或迁移已无法应用时，他们看到的只是一个退出对话框或崩溃循环，唯一的选择是手工改文件或重装，而重装会丢弃数据。

该工具的第一版是由 Bun 在终端里执行的 TypeScript CLI，驱动外部 Crush 智能体。修复本身正确，但界面就是智能体的原始推理流：英文长文、没有步骤结构、没有进度，也无法中止或理解正在发生什么。帮助这些用户需要具备判断能力的智能体，但把它的私有推理当作产品界面是错误的形态。

## 方案

用单一自包含的 Go 服务取代 CLI，由它承担整个修复过程：预检、备份、模型校验、进程内修复智能体、验证、回滚，以及由内嵌资源提供的本地 Web 界面。服务从独立仓库 `CherryHQ/cherry-studio-doctor` 发布。它不依赖 Electron，也不依赖运行时：每个目标一个静态链接的二进制，不需要 Bun、Node，也不下载智能体。

服务放在独立仓库中，以便单独进行版本管理、测试与发布。Electron 应用只增加一个启动器，用于拉起分离进程后退出；打包流程下载固定版本的发布产物；`src/main/` 里不再有 Doctor 逻辑。

### 包边界

```
cherry-studio-doctor/         # standalone repository
  main.go                     # serve (default) | run
  internal/
    preflight/                # user data discovery, diagnosis, fingerprints
    backup/ archive/          # tar.gz snapshot, verify, restore
    ledger/                   # state machine, atomic persistence
    providers/                # DB discovery, registry, ranking, validation
    agent/                    # in-process tool-calling repair loop
    verify/                   # relaunch, liveness, log scan
    report/ redact/           # markdown report, redaction
    server/                   # 127.0.0.1 HTTP, token, SSE, actions
      ui/                     # embedded HTML/CSS/JS, zh/en
  .github/workflows/          # CI (gofmt/vet/test/build) and tag releases
  docs/                       # bilingual repair guide
packages/doctor/              # monorepo glue
  scripts/fetch-doctor.cjs    # download and verify the release asset
  bin/<platform>-<arch>/      # development binary (gitignored)
```

独立仓库是唯一实现；TypeScript 引擎、Bun 载荷、Crush 资产、shell 入口与 tsdown 配置全部从 monorepo 删除。

### 交付

`CGO_ENABLED=0` 加上 `go build -trimpath -ldflags="-s -w"` 为每个目标产出单个二进制：`darwin-arm64`、`darwin-amd64`、`linux-amd64`、`linux-arm64`、`windows-amd64`。SQLite 使用纯 Go 的 `modernc.org/sqlite` 驱动，交叉编译不需要 C 工具链。UI 产物、智能体提示和提供商注册表通过 `go:embed` 内嵌，载荷只有一个可执行文件。Doctor 仓库的 CI 运行 `gofmt`、`go vet`、`go test` 与构建矩阵；推动版本标签会发布 `cherry-studio-doctor-<goos>-<goarch>[.exe]` 原始产物与 `checksums.txt`。

应用是主要入口：启动失败对话框以分离方式拉起内置二进制，二进制在默认浏览器中打开本地界面。无法启动应用的用户也可以用 `--user-data`、`--executable`、`--locale` 直接运行同一个二进制，不安装任何运行时。

### 阶段一 —— 只读预检

1. **定位用户数据。** 显式 `--user-data` 优先。否则复现 `bootConfigService` 的约定：`PORTABLE_EXECUTABLE_DIR/data`，然后 `~/.cherrystudio/boot-config.json` 的 `app.user_data_path[规范化可执行文件路径]`，最后是平台默认值。存在多个数据库候选时在界面中列出大小与修改时间，由用户选择。
2. **等待故障进程退出。** 启动器传入 `--parent-pid`；服务轮询直到该 PID 退出（有上限）后才打开数据库，因为应用持有单实例锁，并且 `app.exit` 会留下 SQLite WAL。独立运行没有可等待的父进程，因此用户需要在开始修复前自行关闭 Cherry Studio。
3. **诊断。** `quick_check`，失败时 `integrity_check`；零字节数据库；孤立的 `-wal`/`-shm`；`__drizzle_migrations` 缺失或超前；不可读的 `Data/restore-journal.json`；`app-error.*.log` 中的致命条目；数据目录可写性与剩余空间。每条结论都带稳定分类与证据路径；预检绝不写入。
4. **先确认能否启动。** 能正常启动的安装不需要修复。预检之后，应用若正在运行则直接判定正常；若已关闭，则通过 `--executable`（或平台安装位置）真实启动一次，并要求它在探测窗口内保持存活且没有新的致命日志。两种情况都会在调用模型、备份或修复之前以 `healthy` 结束，界面提供显式的“仍然检查并修复”操作。由启动失败对话框拉起时传入 `--skip-boot-check`，因为重放同一次失败无法证明应用健康。

### 阶段二 —— 提供商、模型与智能体就绪

对 `user_provider`、`user_model`、`preference`、`endpoint_configs` 做只读查询：

- 拥有可用密钥的启用提供商；有效 base URL 先取用户端点覆盖，再取内嵌的提供商注册表；
- 启用的对话模型及其能力、上下文窗口、价格、是否为用户添加；
- 用户的默认模型。

排序沿用现有顺序：默认 → function-calling 能力 → 价格 → 非用户添加 → 提供商顺序。校验要证明端点能运行智能体，而不只是能对话：发起一次 `POST /chat/completions`，强制 `tool_choice` 指向 `report_ready` 工具。只有收到匹配的 tool call 才算通过；401/403 将该提供商标记为失效并跳过其余模型；其他失败按脱敏后的原因逐条报告，并在有界候选链中继续。不能调用工具的模型无法用于修复，直接跳过。界面展示提示、模型与费用说明，用户明确选择后才开始修复。

### 阶段三 —— 备份、风险确认与修复智能体

备份由引擎在智能体启动前完成：用 `VACUUM INTO` 生成数据库快照，再按 `full`/`db`/`minimal` 收集 `Data`、`Runtime`、`Local Storage`、最新日志与 `boot-config.json`。归档写在数据目录之外，记录 SHA-256，并在账本离开 `backup` 之前重新打开并做完整性校验。

界面随后展示确切的修复范围、智能体可以修改用户数据目录内的数据库与文件、备份是恢复路径、风险由用户承担。用户输入确认文字后才开始；使用缩减备份模式时需要第二次确认。

智能体是针对所选提供商的进程内 Go tool-calling 循环，不是外部二进制。它的工具都是引擎方法，schema 固定：

| 工具 | 范围 |
|---|---|
| `list_files`、`read_file` | 仅用户数据目录与会话目录；有大小与截断上限；输出脱敏 |
| `search_logs` | Cherry Studio 日志；匹配数量有上限 |
| `sqlite_read` | 对只读快照执行单条 `SELECT`/`PRAGMA`/`WITH`；行数上限；凭据列脱敏 |
| `sqlite_exec` | 仅沙箱数据库副本；每条语句都记入日志 |
| `write_sandbox_file` | 仅沙箱目录 |
| `commit_fix` | 用户在界面确认后，由引擎把验证过的沙箱数据库与文件应用到活动数据目录；`quick_check` 作为切换门槛 |
| `finish` | 汇总与证据列表 |

没有 shell 工具。需要工具集无法表达的修复时，停止并报告缺失能力。路径做规范化并限制在允许范围，SQL 只允许单条语句，工具结果截断，工具调用上限 30 次并限制迭代轮数，提供商行永远不会把密钥值交给模型。每次调用、结果摘要与引擎决策都写入会话目录的 `agent-trace.jsonl`，并做脱敏。

自动换模型在移植后保留：数据库尚未被修改时某个模型失败，会继续验证并切换到下一个候选（最多 3 次）；一旦数据库已改动，则进入回滚而不是切换。

### 阶段四 —— 验证、回滚、清理

账本保持 `preflight → backup → running → succeeded/failed → rolled_back` 的严格转换，记录预检指纹与备份摘要。`commit_fix` 与智能体结束后，引擎通过传入的可执行文件重启应用，等待有界时间，要求进程存活且没有新的致命日志。

- 成功：报告列出改动、模型、备份路径与日志证据；沙箱与会话文件的清理需要界面操作，备份默认保留。
- 失败：仅在 `running`/`failed` 状态下回滚；数据库指纹已变化时还原到 `quarantine-<ts>/` 而不覆盖；否则用备份数据库替换活动库（并恢复启动配置），重启应用，账本变为 `rolled_back`。

### 本地界面与服务安全

服务绑定 `127.0.0.1` 的临时端口，并打开默认浏览器。所有 `/api` 请求都需要 32 字节随机 token，通过 URL fragment 交付（页面读取后从历史记录移除，仅保存在内存，以 `Authorization: Bearer` 发送）。服务严格校验 `Host`，只接受自身来源（不发送 CORS 头），拒绝未知方法，绝不记录 token，静态资源只读。事件通过同样鉴权的 SSE 推送；页面使用 `fetch` 流而不是 `EventSource`。

界面是用 `go:embed` 内嵌的手写 HTML/CSS/JS 页面，遵循 DESIGN.md 的令牌，提供中英文：

- 步骤条：诊断 → 模型 → 备份 → 修复 → 验证；
- 结论列表带分类与证据，不倾倒原始数据；
- 模型列表带逐项校验结果与费用说明；
- 实时活动以工具调用卡片呈现，一行结果，模型文字默认折叠（不展示思维链）；
- 风险门槛使用输入确认，未确认前无法继续；
- 结果页展示报告、备份路径、重启状态，以及回滚与清理操作。

服务在界面点击退出、页面失联超过空闲时限、或智能体结束且无待处理操作时停止，绝不会静默地长期驻留。

### 应用集成与打包

`doctorLauncher.ts` 解析二进制（打包态为 `resources/doctor/cherry-studio-doctor[.exe]`，开发态为 `packages/doctor/bin/<platform>-<arch>/cherry-studio-doctor`），以分离方式启动，并传入 `--parent-pid <pid> --skip-boot-check --user-data … --executable … --locale … --open`，随后应用按现有逻辑退出。二进制缺失时隐藏按钮。Go 进程在应用退出后继续运行，打开浏览器，并在碰数据库前等待父 PID 退出。

`before-pack.js` 下载对应目标的固定版本发布产物（`packages/doctor/scripts/fetch-doctor.cjs`），按发布 `checksums.txt` 校验后暂存到 `out/doctor`；`electron-builder.yml` 保留 `out/doctor → doctor` 的 `extraResources`。`@electron/osx-sign` 会随整个 bundle 签名 `Resources` 下的嵌套 Mach-O 二进制；Windows 的嵌套 `.exe` 与其他内置工具同样处理。打包工作流不再安装 Go，但需要能访问 GitHub Releases。配置 Apple secrets 时，发布的 macOS 二进制还会用 Developer ID 签名并公证，覆盖独立下载场景。

构建过程不再下载 Crush，任何修复路径也不下载任何东西：二进制自包含。

## 考虑过的替代方案

- 保留 TypeScript/Bun CLI 只加 Web 界面：最快得到友好界面，但仍要携带 Bun、仍需终端启动，并在交付物中保留第二套运行时；既然服务要重建，放弃。
- 把 Crush 随应用分发并继续作为智能体：无需运行时下载，但增加约 105 MB 的第三方二进制、FSL 许可审查、面向 TUI 的输出以及无法结构化的进度；改为使用工具可控的进程内智能体。
- 嵌入 Go 智能体框架（ADK-Go、Eino、cagent）：提供循环与工具 schema，但为一个固定的窄工具集引入框架依赖与抽象。工具面扩大后再评估。
- 把 Crush 当作 Go 库导入：其内部实现不是受支持的嵌入 API，且仍然带来许可与体积成本。
- 用 Electron 窗口承载界面而不是浏览器：让故障中的应用负责自己的恢复界面，并在必须释放数据库时继续持有它；浏览器能让服务独立于 Electron。
- Electron 与服务之间改用 stdio/JSON-RPC 而不是 HTTP：比开端口更安全，但失去独立浏览器模式，也无法在应用退出后继续验证。
- 在确认后给智能体一个 shell 工具：复现 Crush 的能力与影响面；等出现确实需要它的修复类别再考虑。

## 验收标准

- AC1 —— Doctor 发布为每个受支持目标产出一个 `CGO_ENABLED=0` 的静态链接二进制，内嵌 UI、提示与提供商注册表；运行它不需要 Node、Bun、`sqlite3` 或网络下载；应用下载匹配的产物并在暂存前校验 SHA-256。（验证：发布工作流 + 打包产物，负责人：构建实现者）
- AC2 —— 用户数据定位与现有约定一致（覆盖参数、便携版、启动配置重定位、平台默认值），多个数据库候选会被展示，绝不静默选择。（验证：单元测试，负责人：预检实现者）
- AC3 —— 预检报告损坏、零字节、WAL 孤立、迁移漂移、还原日志、致命日志、只读与低空间问题，并带证据路径，全程不写入。（验证：单元 + 固定样例，负责人：预检实现者）
- AC4 —— 提供商与模型发现按原规则解析 base URL 与排序；界面、追踪、账本与报告中都不出现密钥值。（验证：单元测试，负责人：发现实现者）
- AC5 —— 校验要求强制 `report_ready` tool call，401/403 后跳过该提供商，在有界候选链中迭代，并以脱敏原因报告每次失败。（验证：带 mock 服务器的单元测试，负责人：校验实现者）
- AC6 —— 每种备份模式都生成一致快照、记录摘要、重新打开并做完整性校验，失败时阻止修复。（验证：单元测试，负责人：备份实现者）
- AC7 —— 只有在输入风险确认（缩减备份需第二次）且应用进程已退出后才开始修复；服务在读写数据库前等待 `--parent-pid`。（验证：集成测试，负责人：运行门槛实现者）
- AC8 —— 智能体只使用文档化的工具，限定在允许的路径与数据库内，结果脱敏，调用有上限，所有动作记入日志；模型永远拿不到凭据值，也没有任意 shell 执行。（验证：单元 + 对抗性 mock，负责人：智能体实现者）
- AC9 —— `commit_fix` 只在用户确认后由引擎把验证过的沙箱数据库与文件应用到活动数据，并以 `quick_check` 把关，可从已校验备份恢复。（验证：集成测试，负责人：智能体实现者）
- AC10 —— 修复失败或中断、或重启后进程不存活/出现新的致命日志时，还原备份与启动配置、重启应用、账本标记 `rolled_back`；指纹变化时还原到隔离目录而不是覆盖。（验证：单元 + Electron 夹具，负责人：回滚实现者）
- AC11 —— HTTP 服务只绑定回环地址，所有 API 请求都需要 token，校验 Host 与 Origin，不发送 CORS 头，不记录 token，并在退出、页面空闲断开或会话结束时停止。（验证：Go httptest + 手动，负责人：服务实现者）
- AC12 —— 界面以中英文呈现步骤、结论、模型选择、实时工具活动、风险门槛与结果（含回滚/清理），不依赖终端，也不暴露模型思维链。（验证：浏览器 E2E，负责人：UI 实现者）
- AC13 —— macOS 打包时暂存二进制随应用签名，Linux 与 Windows 包包含该二进制，打包应用可离线完成一轮修复。（验证：打包产物，负责人：打包实现者）
- AC14 —— 致命启动失败时以 parent/user-data/executable/locale 分离启动服务，二进制缺失时隐藏操作；Electron 无法启动时服务可独立运行。（验证：Electron 夹具 + 独立运行，负责人：启动器实现者）
- AC15 —— 移除 TypeScript 引擎、Bun 载荷、Crush 下载与 Crush 资产；包内只有一套实现，双语文档齐全，Agent Note 三件套通过文档门禁。（验证：仓库门禁，负责人：文档实现者）
- AC16 —— 在调用模型、备份或修复之前先识别可用的安装：应用正在运行，或已关闭的应用在探测窗口内保持存活且没有新的致命日志，会话即以 `healthy` 结束；继续修复需要界面上的显式操作并跳过探测；由启动失败对话框拉起时跳过探测。（验证：Go 单元测试 + 浏览器 E2E + 独立二进制，负责人：启动检查实现者）

## 风险

- 进程内智能体在开放式修复上不如 Crush 强。缓解：确定性诊断、固定工具集、沙箱演练、引擎侧应用提交与回滚；工具面随证据扩展。
- 移除 shell 会让部分修复在 v1 无法完成。缓解：明确报告“不支持的修复”并导出会话供手工处理，而不是悄悄放松门槛。
- 提供商覆盖限于 OpenAI 兼容的 tool calling。Anthropic、Gemini、OAuth、IAM 与 Cherry 托管提供商在适配器出现前无法修复；界面如实说明，不做未校验的修复。
- 能修改用户数据的本地 HTTP 服务是攻击面。回环绑定、每次启动的 token、Host/Origin 校验、无 CORS、不记录 token 可降低风险，但拥有同等权限的本地恶意软件不在防护范围内。
- 浏览器页面会比应用存活更久，陈旧标签页只有仍持有该会话 token 时才能操作；token 不持久化，服务空闲即退出。
- Doctor 独立仓库带来第二个项目与发布节奏：其 Go 工具链、交叉编译矩阵、校验和、签名验证以及 `modernc.org/sqlite` 行为（WAL、`VACUUM INTO`）都需要在所有目标上验证，打包也因此依赖对 GitHub Releases 的网络访问。在打包验收通过前，无 Docker 的交叉编译只是构建能力，不是运行时保证。
- 自研归档写入器改为 Go 的 tar/gzip。TypeScript 版本产生的旧备份必须仍然可读，需要兼容性样例。
- 验证会重启用户应用，因此会在修复后写入活动数据目录；致命回归只能在那次启动后才发现。备份与指纹守卫限制了损害范围。
- 启动探测会在应用关闭时真实启动它；健康的实例随后保持运行，用户会看到应用被打开。从 `healthy` 继续修复会有意跳过该探测。
- 智能体已经修改数据库后不能再换模型重试；现有规则（改动前才切换，否则回滚）必须在新循环中保留。
