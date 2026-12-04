# Agent Note: 分离本地智能体连接身份与授权

Status: proposed

[English](2026-12-04-agent-provider-authorization.md) | 中文

## 问题

同一条 provider 记录同时保存本地智能体的稳定连接身份和用于授权的加密环境。多个智能体可以共用连接，最后一个智能体改绑之后，已保存的上下文仍可能引用该连接。如果凭据与上下文同时保留，就会留下已无绑定的凭据。如果通过移除 provider 撤销凭据，则会一并移除已保存的上下文所需的连接身份。

本 Spec 对应 [Issue #26438](https://github.com/CherryHQ/cherry-studio/issues/26438)，并修订 [桌面智能体运行时能力 Spec 的 AC44](./2026-11-26-desktop-agent-runtime-capabilities.md#acceptance-criteria) 中有关不兼容账号的行为。

## 提案

- `agent_provider` 持有连接身份及非秘密的启动与账号元数据。每个 provider 最多有一条 `agent_provider_authorization` 记录。无记录时沿用 CLI 的常规认证行为。有密文的记录提供 Cherry 当前管理的授权。密文为 `NULL` 的记录表示已撤销，下次接收需要授权的输入、启动或恢复时，必须重新登录或配置。
- 追加迁移并保留 provider 和智能体 ID、绑定、已保存的上下文及原生线程 ID。只有仍有智能体绑定的 provider 才迁移旧密文。曾有密文但已无绑定的 provider 保留空授权记录。原本无密文的 provider 继续保持无记录状态。
- 兼容的登录和凭据轮换原地更新所选 provider 的授权。不兼容的账号或启动身份会创建新连接。后续输入启动新的原生线程，并从所选分支交接参考历史。历史上下文保留原有的 provider 和原生线程归属。
- 现有的智能体服务设置提供确认操作，用于清除所选连接保存的凭据。共用该 provider 的所有智能体都会读到已清除状态。受信任的渲染进程可以按 provider ID 请求撤销，并且只收到布尔值。CLI 自管登录继续由 CLI 控制。撤销更新 SQLite 中的授权状态，不承诺擦除存储介质。
- 改绑和现有后台孤儿回收复用同一个 prune 操作。最后一条绑定移除时，prune 清除受管理的授权。会话上下文也释放该 provider 后，才删除 provider。

## 备选方案

- 全局账号图谱或跨连接凭据去重会耦合无关连接，并扩大轮换与撤销的作用范围。
- 版本列、失效总线或单独的状态机会增加协调成本，而现有输入准入路径已经可以依据当前授权作出判断。
- 第二个清理定时器会重复现有孤儿回收任务的生命周期和清理职责。
- 历史连接管理页会在现有设置操作和自动回收之外增加产品入口。

## 验收标准

- AC1 — 升级已有数据的数据库会保留所有 provider ID、绑定、上下文和原生线程 ID。有绑定的 provider 保留原密文，曾有密文但已无绑定的 provider 记录撤销状态。(verification: unit)
- AC2 — 兼容的轮换保留 provider 与原生线程。不兼容的账号使用新连接，并向新原生线程交接一次参考历史。(verification: unit and Electron)
- AC3 — 在设置中确认后，所选 provider 的密文置空，所有绑定保留。即使 CLI 探测显示已登录或未检测到可执行文件，仍显示需要重新登录或配置。取消会保留授权。CLI 自己的登录文件保持不变。(verification: unit, renderer and Electron)
- AC4 — 撤销后，在连接重新获得授权之前，新的输入和需要授权的启动或恢复会被拒绝。已经执行的回合可以完成。(verification: unit and Electron)
- AC5 — 最后一条绑定消失时，同一个 prune 操作清除授权。仍被上下文引用的 provider 会保留，最后一处引用消失后才会删除。(verification: unit)

实现负责人记录迁移、服务、输入准入、IPC 和渲染进程的测试证据。桌面端 reviewer 在隔离配置中验证确认操作、共享连接状态、重新授权及原生线程交接。文档 reviewer 检查 AC44 和两组双语文件。

## 风险

撤销以输入准入为界。已经执行的回合可以完成。仅由历史记录保留且已无绑定的 provider，再次运行前可能需要重新授权。
