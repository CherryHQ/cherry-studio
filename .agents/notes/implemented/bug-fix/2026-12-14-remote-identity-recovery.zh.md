# Agent Note: 桌面配对身份无法读取时如何恢复设备互联

Status: implemented

[English](2026-12-14-remote-identity-recovery.md) | 中文

## Problem

在 [#27460](https://github.com/CherryHQ/cherry-studio/issues/27460) 中，Windows 上的 `safeStorage` 能完成初始化，却无法解密 `Runtime/remote-identity.enc`。[#22779](https://github.com/CherryHQ/cherry-studio/issues/22779) 在将便携版移到另一台电脑后遇到了类似现象。前一个报告没有查明解密失败的原因。无论是否发生过迁移、密钥变更或文件损坏，用户都应该能恢复设备互联。Cloud 模型同步另有报错，本方案不处理该问题。

[RemoteAccessService](../../../../src/main/services/remoteAccess/RemoteAccessService.ts) 使用同一份 Ed25519 身份发布局域网广播、派生 Relay 主机密钥和创建配对邀请。身份加载失败时，客户端还没向官方 Relay 申请授权。刷新二维码只会重读同一份文件，解除配对会撤销手机授权，桌面密钥保持原样。[移动端修复旧连接](https://github.com/CherryHQ/cherry-studio-app/blob/8fef7a97f02d8056cc56efe4213bab82018410f3/src/backend/services/desktopConnections/DesktopConnectionRuntime.ts#L115-L169)时，若桌面身份发生变化，手机会在提交配对申请前拒绝连接。

## Decision

### 优先重试，更换身份须由用户确认

正常加载沿用[现有存储策略](../../archived/bug-fix/2026-11-07-remote-identity-keystore.md)。由 `RemoteAccessService` 内的身份管理组件读写文件，串行处理当前数据目录的加载、重试和重置。服务负责连接管理，分别发布身份、局域网发现和 Relay 的状态。即使两个通道都离线，设备互联设置页仍能读取身份状态。仅本机设置页可通过 IpcApi 发起重试或提交已确认的重置请求。远程请求无权重置身份。

| 检测结果 | 处理方式 |
| --- | --- |
| 身份文件均不存在，且没有生效的 Noise 授权，也没有待完成的重置 | 沿用首次创建策略。 |
| 只有一份有效的明文身份 | 直接读取，无需探测系统密钥库。 |
| 密钥库不可用、系统服务暂时异常、文件访问被拒或发生未知 I/O 错误 | 保留所有文件和授权，只提供重试。 |
| 密文无法解密、解码后的密钥无效，或Noise 授权仍生效但两份身份文件均缺失 | 保留现场。提供重试，系统安全存储可用时允许用户确认重置。密文解密失败时，禁止改用同目录下的明文密钥。 |
| 重试后能读取原密钥 | 保留所有授权，恢复已启用的通道并清除提示。 |
| 重置已在磁盘上留下提交记录 | 完成这次重置后再接受连接。重试时不得再次生成密钥。 |

在设备互联设置页持续提示“无法读取本机设备身份”，首次引导尚未完成时也要显示。提供**重试**，满足条件时再提供**重置本机身份**。确认框统计至少有一项有效授权的设备数，说明所有手机都需要重新添加这台电脑。聊天记录、智能体会话、提供商设置、Cloud 登录状态和 Relay 偏好保持不变。取消后不做改动。即使没有已配对设备，或已经超时、多次失败，也不能自动覆盖已有密钥。

### 让一次重置可以在中断后继续

1. 独占当前数据目录的身份操作，暂停新握手、配对审批和邀请。在锁内重新检查用户确认时的文件快照、配对集合和密钥库状态。如果原密钥恢复可读，直接恢复连接。如果输入发生变化，刷新提示并要求重新确认。忽略上一轮连接迟到的异步结果。
2. 停止局域网广播和 Relay，关闭直连、Relay 和 P2P 数据流，清空配对申请、邀请和令牌。在原文件旁暂存加密的新身份，回读、解密并比对派生的公开身份。每个数据目录最多保留一份仅本机用户可读的旧密文备份，禁止新增明文备份。准备失败时，丢弃候选密钥，保留原文件和持久化授权，允许重试。
3. 在变更授权前，将预期的新公开身份和固定暂存位置写入当前数据目录的重置日志并确保持久化。此处为提交点。每次启动必须先检查重置日志，再走常规身份加载流程。由 `ApiGatewayPairedDeviceService` 在同一个同步 `withWriteTx` 事务中清空所有 Noise 对端的两项授权 ID。将已撤销的记录移出有效配对列表，通知 DataApi 订阅者。保留旧版设备记录和删除设备行时会被级联删除的[命令回执](../../../../src/main/data/db/schemas/remoteCommand.ts)。再次批准配对时签发新的授权 ID。
4. 当前 SQLite 使用 WAL 和 `synchronous=NORMAL`，事务返回后断电仍可能回滚撤销操作。提交事务后必须执行并确认 WAL 检查点已完成，即使重试时没有行需要更新。若检查点被读事务阻塞、未完成或报错，保留重置日志和暂存密钥，拒绝远程连接并允许重试。只有确认撤销已落盘，才能原子替换身份文件，移除过时的明文副本，校验正式文件中的身份，再删除重置日志并确保删除操作落盘。操作中断后，重复执行撤销步骤，并用同一份暂存或已发布的密钥完成重置。两者均无法匹配时，继续关闭远程访问并提示恢复失败，本地聊天仍可使用。禁止通过备份恢复旧授权。
5. 重新加载身份，按最新设置发布局域网广播并连接 Relay。用户请求配对且通道就绪后，才显示新的二维码。后续网络或订阅权益错误单独展示，不能再次触发重置。

重试成功时，桌面身份不变。更换身份后，引导现有版本的移动端用户从**添加电脑**入口扫描新二维码。原连接不会信任新密钥。移动端可以单独迭代，在遇到 `identity-mismatch` 时提供**作为新电脑添加**，不携带 `connectionId` 发起新的配对申请，保留原连接直至用户自行移除。禁止根据电脑名称、IP 地址或 Cloud 账号继承原权限。

### 参考实现与范围

[DS Harness Remote](https://github.com/liguobao/ds-harness-remote/blob/266583c2c0d40cf26b303ad27ff0345630802d70/packages/plugin/src/identity-store.ts#L249-L275) 在同一把锁内检查授权版本和设备身份，清除凭据和可信设备后再生成新身份。[配对会话](https://github.com/liguobao/ds-harness-remote/blob/266583c2c0d40cf26b303ad27ff0345630802d70/packages/plugin/src/host-pairing.ts#L114-L120) 在写入前复查授权版本，防止重置前的请求恢复旧授权。Cherry 在用户确认和异步操作返回时都需要检查状态是否仍然有效。

[Cindy](https://github.com/makecindy/cindy/blob/f1c3078470f9a3b2f9521f20973146810d854def/apps/desktop/src/main/device-link/agentNetOfficial.ts#L131-L157) 在锁内复查凭据是否仍不可读，再执行备份。[Orca](https://github.com/stablyai/orca/blob/fc5f4019882417156834a15ad3826e04d460c46e/src/main/runtime/host-instance-identity.ts#L119-L261) 先暂存身份和授权变更，支持重启后继续。Cherry 需要协调文件与 SQLite 的变更。保留现有 Noise 协议、二维码格式和官方 Relay 准入机制。局域网与自建 Relay 仍可脱离 Cloud 使用。

## Alternatives considered

自动换密钥会让一次临时故障导致所有手机失去连接。新密钥加解密自检成功只能证明当前存储可用。Windows 直接使用 DPAPI 能减少对 Chromium 状态的依赖，但无法找回已经解不开的旧密钥。采用 [T3 Connect](https://github.com/pingdotgg/t3code/blob/9bfa86e7d8d9e07893a865b1ef6b2d0ef9ddd53f/docs/user/remote-access.md) 的账号重新注册或 [DSH Remote 的网关令牌换发](https://github.com/JochenYang/dsh-remote/blob/56afe3f78390c41d37f55a62e4068b8a4b22e44f/relay-server/src/store.ts#L199-L220)，会改变谁有权确认桌面身份。

## Verification

- AC1 — `src/main/services/remoteAccess/deviceIdentity.ts`、`src/main/services/remoteAccess/identityFiles.ts` 与 `src/main/services/remoteAccess/RemoteAccessService.ts` 在 Relay 准入前报告密文不可读状态并保留文件、授权与纯明文配置；由 `src/main/services/remoteAccess/__tests__/deviceIdentity.test.ts` 与 `src/main/services/remoteAccess/__tests__/identityFiles.test.ts` 覆盖。
- AC2 — `src/main/services/remoteAccess/deviceIdentity.ts` 与 `src/main/services/remoteAccess/RemoteAccessService.ts` 将临时/锁定存储错误限制为仅重试，原密钥恢复可读时沿用原授权并拒绝过期确认；由 `src/main/services/remoteAccess/__tests__/deviceIdentity.test.ts` 与 `src/main/services/remoteAccess/__tests__/RemoteAccessService.test.ts` 覆盖。
- AC3 — `src/main/ipc/handlers/apiGateway.ts` 与 `src/renderer/pages/phoneRemote/__tests__/PhoneRemotePage.test.tsx` 提供重试与确认重置（含独立窗口支持，PR #29451），不静默轮换或回退明文；由 `src/main/ipc/handlers/__tests__/apiGateway.test.ts` 与 `src/renderer/pages/phoneRemote/__tests__/PhoneRemotePage.test.tsx` 覆盖。
- AC4 — `src/main/services/remoteAccess/deviceIdentity.ts` 与 `src/main/data/services/ApiGatewayPairedDeviceService.ts` 协调暂存、重置日志落盘、同步 `withWriteTx` 撤销授权与 WAL 检查点恢复；由 `src/main/services/remoteAccess/__tests__/deviceIdentity.test.ts` 与 `src/main/data/services/__tests__/ApiGatewayPairedDeviceService.test.ts` 覆盖。
- AC5 — `src/main/data/services/ApiGatewayPairedDeviceService.ts` 清除 Noise 授权 ID 同时保留命令回执及无关数据；由 `src/main/data/services/__tests__/ApiGatewayPairedDeviceService.test.ts` 与 `src/main/services/remoteAccess/__tests__/pairing.test.ts` 覆盖。
- AC6 — 桌面身份恢复实现已合入 `src/main/services/remoteAccess/deviceIdentity.ts`、`src/main/services/remoteAccess/RemoteAccessService.ts`、`src/main/ipc/handlers/apiGateway.ts` 与 `docs/dev/references/api-gateway/README.md`（PR #27742、#29451）；本次校验未重新执行 Windows 真机配置人工验收。
- AC7 — `src/main/services/remoteAccess/__tests__/pairing.test.ts` 与 `src/main/services/remoteAccess/__tests__/deviceIdentity.test.ts` 覆盖桌面端身份不匹配拒绝与重新配对签发新授权；本次校验未重新执行移动端真机联调。

## Consequences

重置会中断原有配对。只有原来的解密条件恢复后，密文备份才可能帮助找回密钥。日常刷新二维码不得触发重置，诊断信息不得包含密钥、密文、邀请密钥或原始错误。重置日志必须防止路径被替换，并阻止并发写入。旧版桌面端可能忽略未完成的重置日志，降级前必须先完成恢复。移动端快捷入口可独立于桌面恢复功能发布。
