# Agent Note: 宿主安装 Claude Code 与 Pi 原生 RPC

Status: implemented

[English](2026-12-22-runtime-cli-delivery.md) | 中文

## 问题

在 macOS arm64 上全新安装 0.1.0 版 Claude 适配器会引入 314 MiB 的可执行文件，即使宿主已有安装。Pi ACP 桥以 RPC 模式启动 Pi，却只保存 MCP 配置，没有转发给 Pi。通过 HTTP MCP 服务提供的知识库因此无法使用。

## 决策

Claude 适配器随包提供打过补丁的 SDK JavaScript 并保留上游许可说明。宿主提供可执行文件并负责安装。档案读取和模型探测继续使用同一版本的 SDK。

MIT 包 `@cherrystudio/agent-runtime-pi` 为每个句柄启动一个已安装的 Pi CLI。直接使用 Pi JSONL 协议，关联请求与响应，区分输入受理和运行结束。通过 Pi 扩展接入 HTTP MCP 工具，支持每个服务独立的请求头。配置仅在当前会话使用，工具发现失败时明确报错。保留现有 ACP 适配器以兼容旧调用方。外部宿主接入和已有桌面会话切换另行迁移。

进程级客户端提供 Pi 1.7.0 全部 33 条命令。客户端负责会话切换，避免改变存活线程句柄的身份。执行 Bash、终止 Bash 和导出 HTML 必须由宿主显式调用，文本和图片输入不会选择这些操作。

公共 stdio 入口负责本地 Node 启动、进程树终止和退出等待。ACP、Codex、Pi 和 CLI 登录使用这个入口。Claude 使用原始子进程接口，保留 SDK 和桌面宿主的退出跟踪与诊断。宿主仍可替换启动器。

Pi 直接接受官方 RpcCommand 对象，从 RpcResponse 推导返回数据。传输层分配请求 ID 并透传其余字段。声明构建会移除无关的供应商 JSON 目录。Pi 1.7.0 的 RpcClient 内部自行启动 Node 进程，因此适配器保留支持宿主注入的传输实现。

## 考虑过的替代方案

移除全部可选依赖会影响无关的原生包。仅把 SDK 改为对等依赖会把安装问题转给消费者。升级到 pi-acp 0.0.36 仍然无法传递 MCP 配置。内嵌 Agent 会失去复用宿主 CLI 的能力。

## 影响

宿主提供可执行文件并保留随包分发的 worker 和扩展。Pi 内置 MCP 注册在后台连接，文件配置可以覆盖注册项。会话扩展通过新增的 MCP 客户端等待工具发现，发现失败时拒绝启动。CLI 进程在切换会话时保留服务配置。宿主需要为不同的服务配置启动独立进程，并负责会话列表和删除操作。

## 验证

- AC1 — 在隔离宿主中安装适配器压缩包并执行 `pnpm --filter host deploy --prod deployed`。部署目录没有 Claude 平台包，可读取 JSONL 档案并探测宿主安装的 Claude CLI。
- AC2 — `packages/agent-runtime-pi/tests/rpc.test.ts` 验证受理、重试、取消、失败和确认前后断连。会话测试使用 Pi 子进程运行实时对话。
- AC3 — `packages/agent-runtime-pi/tests/session.test.ts` 使用本地模拟模型与 HTTP 知识库工具运行 Pi，校验返回结果并拒绝错误请求头。释放时等待进程结束。
- AC4 — 隔离部署目录无需 pi-acp 即可加载两个 Pi 入口。部署的适配器与未打补丁的 Pi 1.7.0 通过相同的 HTTP 测试。原 ACP 包构建与测试通过。
- AC5 — 类型检查对照 Pi 命令联合类型核对原生测试覆盖范围。原生测试记录全部 33 条命令，验证图片传输、队列控制、模型选择、压缩、会话恢复和显式终止 Bash，并读取导出的对话。普通线程输入不会发送 Bash 或导出请求。
- AC6 — 在仓库外安装五个包的压缩包。严格模式 TypeScript 客户端无需安装 Pi SDK 即可解析 RPC 声明。无需注入进程回调即可启动 Pi 并探测 Claude。使用本地测试子进程连接 ACP 和 Codex。公共启动器测试验证可执行文件缺失、并发关闭和强制退出。
