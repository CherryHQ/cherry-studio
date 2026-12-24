# Agent Note: 使用本地密钥库加密存储的凭据

Status: implemented

[English](2026-12-24-vault-encrypted-storage.md) | 中文

## 问题

SQLite 存储提供商、MCP 服务器、偏好设置、智能体通道和插件的凭据。数据库副本或备份可能泄露这些凭据。常规设置读取也会把部分凭据带到渲染进程，而常规展示和编辑无需读取凭据值。

## 决策

在一个数据库事务中把五域凭据移入本地密钥库，在业务行中保存不透明引用，并用 AES-256-GCM 和每条秘密独立的数据密钥加密。将密文和封装后的数据密钥绑定到秘密的地址、结构及版本。使用前按存储的指纹校验密钥库主密钥。如果密钥库元数据缺失，但仍有密钥库数据或引用，则保持锁定并保留原记录。

如果系统密钥存储可用，则用它自动解锁。Linux 拒绝不安全的密钥存储后端及密文格式。添加可选的 scrypt 保护口令槽和恢复码槽，以便跨机恢复。新密钥库没有可用的系统密钥存储时，允许用口令初始化。跨机恢复时，即使绑定新机系统密钥存储失败，有效的恢复凭据也能解锁密钥库。变更恢复保护后需要重新备份。

常规操作将明文保留在主进程，向渲染进程返回脱敏结果。允许显式查看或复制符合条件的单条凭据。插件秘密与提供商 OAuth 令牌始终保留在主进程。编辑区分保留、替换和删除。安全设置页显示加密保护状态和跨设备备份恢复操作。密钥库锁定时暂停依赖其凭据的任务，解锁后恢复。确认重置后，在一个事务中清除密钥库数据和依赖引用。

### 密钥层级与存储机制

密钥库建立在成熟的平台原生能力之上：系统钥匙串托管复用 Electron `safeStorage`（Chromium `OSCrypt`，对接 macOS Keychain、Windows DPAPI、Linux Secret Service 或 KWallet），密码学运算复用 Node.js `node:crypto`（OpenSSL 实现的 `AES-256-GCM`、`scrypt` 与 `HMAC-SHA256`），不引入第三方加密库或新的原生编译依赖。

```text
Plaintext secret (provider API key, MCP env/headers, backup/integration token, channel secret, plugin secret)
  |  AES-256-GCM (12B random IV, 16B auth tag, deterministic AAD) with per-secret 32B random DEK
  v
vault_secret (ciphertext + 60B wrapped_dek + non-secret masked_hint / display_name)
  ^  AES-256-GCM wraps each DEK; plaintext DEK is zeroed in memory after use
  |
VMK (32B random Vault Master Key; memory-only in main process, zeroed on stop)
  ^  Unwrapped by any active slot in vault_key_slot (all slots wrap the same VMK)
  |-- os-keychain   (default, automatic): sealed with Electron safeStorage
  |-- passphrase    (optional, portable): wrapped with scrypt(N=131072, r=8, p=1, keylen=32, maxmem=256MB)
  +-- recovery-code (optional, portable): 24 random bytes (192 bits of entropy, 32 Base64URL characters) wrapped with the same fixed scrypt parameters
```

- **业务表行**：用不透明引用（`__cherry_vault_v1__:<partition>/<encoded-key>`）替换原有明文凭据，使业务表不再保存原始密钥。
- **`vault_secret`**：存储载荷密文、60 字节封装后的数据密钥，以及非敏感展示元数据（`masked_hint`、`display_name`），列表查询无需解密。
- **`vault_key_slot`**：按槽位类型（`os-keychain`、`passphrase`、`recovery-code`）保存同一把 `VMK` 的加密副本，`VMK` 永不以明文落盘。
- **`app_state['vault:meta']`**：保存 `HMAC-SHA256(VMK, 'cherry-vault-vmk:v1')` 指纹用于校验解封出的 `VMK`（不可反推 `VMK`），并记录一次性迁移完成标记。

### 忘记口令或恢复码的处理机制

密钥库锁定不会阻断用户访问聊天记录、话题、助手、知识库或常规设置。

| 场景 | 是否可解开 | 处理路径 |
| --- | --- | --- |
| 本机正常使用，但忘记恢复口令 | 可正常使用 | 本机 `os-keychain` 槽自动解锁 `VMK`；直接修改需提供当前口令。系统槽验证成功后，可先移除旧口令，再设置新口令。密钥库解锁后也可重新生成恢复码。 |
| 换新电脑或重装系统后恢复备份，忘记恢复口令 | 仅持有恢复码时可解 | 输入创建时保存的恢复码（生成时展示一次，可重复用于对应备份恢复）即可解封 `VMK` 并尝试绑定新机系统钥匙串。若未设恢复槽或两样均遗失，密文在密码学上不可恢复。 |
| 全部解锁方式均丢失 | 不可解 | 在安全设置页经二次确认后执行密钥库重置：单事务清理 `vault_*` 表和所有依赖业务引用，事务完成后重新初始化。聊天记录、知识库和常规设置保持完整，用户重新填写各平台 API Key 即可。 |

### 安全保障与边界

- **认证加密与防篡改**：每条凭据使用独立随机 32 字节 DEK、12 字节随机 IV 与 AES-256-GCM，并绑定确定性 AAD（`v`、`partition`、`secretKey`、`schemaType`、`version`）；跨行或跨分区挪用密文将直接触发认证失败。口令与恢复码槽在代码中固定 v1 `scrypt` 参数（`N=131072, r=8, p=1, maxmem=256MB`），不信任数据库读取运行参数。
- **进程隔离与最小暴露**：`VMK` 与加解密仅驻留 Electron 主进程并在退出时内存清零。常规列表、写响应、偏好设置广播、渲染层缓存和日志均只传递脱敏摘要。单条按需查看（`vault.secret.reveal`）由主进程白名单授权，永久禁止查看 `plugins` 与 `provider.oauth`；写入路径拒绝归属其他实体或字段的 `vaultRef`。
- **备份与跨机安全**：迁移后，WebDAV、S3 和坚果云备份中的密钥库载荷仍为密文。此机制不加密归档中的其他内容。备份连接测试仅在目标地址和账号与已保存配置完全一致时复用已存凭据，更换目标时绝不自动发送旧密码。
- **防覆盖指纹锁与跨平台守卫**：当 `vault:meta` 缺失但库中存在槽位、密文或业务引用时，密钥库保持锁定而不静默重建 `VMK`。Linux 拒绝 `basic_text` 后端并强校验 `v11` 密文前缀以拦截 Chromium 硬编码 `v10` 回退；无安全系统钥匙串环境拒绝明文落盘降级，引导使用口令初始化。
- **威胁模型边界**：本设计防得住第三方云盘备份泄露、SQLite 文件外泄或误分享、无钥匙串权限的本机文件扫描，以及渲染层缓存与日志明文暴露；防不住同登录用户态下已获取系统钥匙串授权或直接注入主进程内存的本机恶意软件（交互式应用锁或生物识别门禁留作后续扩展）。

`src/main/data/vault` 下的 VaultService 协调迁移和重置。各表所属服务在同一事务内更新自己的记录。重置保留混合偏好中的普通字段。主进程为健康检查和 DeepSeek 搜索同步解析已保存的密钥。首次初始化和后续解锁完成前暂停远端备份。渲染进程通过 `useVaultSecretReveal` 显示已保存的值，查看时保留编辑草稿。

## 考虑过的替代方案

| 方案 | 典型代表 | v1 取舍 |
| --- | --- | --- |
| Electron `safeStorage` + SQLite 应用层信封加密与多槽位 `VMK`（当前方案） | VS Code、Cursor、Postman | 对齐 Electron 事实标准的 `SecretStorage` 模式，零新增原生依赖，并扩展便携的 `scrypt` 恢复槽以支持离线跨机备份恢复。 |
| 整库加密（`SQLCipher`） | Signal Desktop、Joplin | 虽可一并加密聊天内容，但须替换 `better-sqlite3` 原生构建与 ABI 链，数据库密钥仍依赖系统钥匙串，且密钥故障时可能锁死全部聊天历史。 |
| 每条凭据直接写入系统钥匙串（`keytar`、`@napi-rs/keyring`） | 早期 Electron 应用 | `keytar` 已停止维护，Windows 凭据管理器存在 2560 字节单条上限（会破坏 Vertex GCP JSON），macOS 更新易触发连环弹窗，且无法随备份迁移。 |
| 外部专业密钥库（1Password、Bitwarden、OpenBao） | 企业级或高阶用户 | 绝大多数社区版用户未部署外部密钥库，不适合作为默认方案，更适合作为后续可选后端。 |

- 仅使用系统密钥存储可简化本机解锁，但备份仍依赖原设备。
- 自定义命名秘密和 Shell 注入会扩大使用范围，需要单独设计授权和运行时。本版本覆盖现有 SQLite 凭据字段。

## 影响

- 现有的数据库副本和备份可能仍含明文凭据。没有可用恢复槽的备份依赖原系统密钥存储。
- 系统密钥存储不可用时，用户需要先设置口令才能写入凭据。丢失所有可用解锁方式后，需要重置密钥库，受保护凭据会被删除。
- 迁移范围是 SQLite 凭据字段。聊天内容和独立配置文件仍可能包含秘密。

## 验证

- AC1 — VaultService 和五域服务测试在真实 SQLite 中验证迁移、重复执行、凭据写入和事务回滚。
- AC2 — IPC 和 PreferenceService 测试验证查看白名单、拒绝跨字段引用及缓存脱敏。VaultSecretInput 测试验证留空保留、替换、清除及按需查看。
- AC3 — 自动备份测试覆盖锁定和不可用时暂停远端任务及解锁后恢复。手动备份测试验证凭据不可用时不会创建远端备份归档。
- AC4 — VaultService 测试使用可控的系统密钥存储验证重启、跨设备恢复、重绑失败、Linux 后端限制、指纹拒绝及重置。LegacyBackupManager 测试单独验证版本 7 归档的读写。
- AC5 — 重置测试确认保留非秘密配置。IPC 测试验证敏感请求拒绝空窗口身份。omlx、设置弹窗、密钥列表和 Vertex AI 测试验证查看密钥不会保存。
- AC6 — 本轮主进程 29 个文件共 902 项、渲染进程 38 个文件共 418 项、共享 IPC 1 个文件共 9 项测试通过。仓库、翻译、类型、lint、格式检查和应用构建通过。

未在真机上验证 macOS 钥匙串、Windows DPAPI 或 Linux Secret Service 的交互，也未运行打包后的应用。
