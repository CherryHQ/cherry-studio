# @cherrystudio/memory 接口与使用说明

这个包负责读取、写入、提炼、整理和恢复记忆。移动端需要提供文件存储、聊天历史、模型、授权和后台唤醒。应用为同一存储后端创建一个引擎，各会话通过它打开自己的访问范围。

## 安装与接入

桌面主进程直接依赖工作区里的包。移动端把指定版本的压缩包放到应用目录，在移动端 PR 中升级版本和锁文件。安装命令如下：

```sh
npm install ./cherrystudio-memory-0.1.1.tgz
```

从 `@cherrystudio/memory` 导入公开接口。包提供 ESM、CommonJS 和 React Native 入口，以及 TypeScript 类型声明。

| 宿主提供的接口 | 接入要求 |
| --- | --- |
| `MemoryEnginePorts.scope(key)` | 每个作用域返回自己的 `storage` 和 `backup`。共享范围使用 `shared`，Agent 私有范围使用宿主分配的稳定且隔离的键。 |
| `MemoryStorage` | 列出有序的逻辑路径，限量读取字节，区分空文件与缺失文件。在同一次最终替换中核对文件身份、哈希、文件集版本和依赖，并复核授权。记录执行写入的批次，以便重启后确认结果。 |
| `MemoryBackupStorage` | 在活动文件之外持久保存备份。提供毫秒时间、新 UUID 和原始字节的 SHA-256 小写十六进制摘要。 |
| `extraction`、`organization`、`context` | 分别持久保存提炼进度、整理进度和会话保护记录。每个状态存储按键原子执行 `update` 回调。 |
| `conversations` | `window` 提供选中分支上指定轮次的版本化快照。实现 `range` 后可预览指定区间。`validate` 和 `assertCurrent` 负责复核快照与权限。受保护的会话首次缺少历史记录时，宿主可用 `isHistoryIsolated` 确认对话全新或旧历史已经隔离。 |
| `model(access)`、`now()` | 按权限选择维护模型，提供上下文预算、token 计数和可取消的文本生成。时钟返回毫秒时间戳。 |

用 `engine.open(access)` 打开会话。`ScopedAccess` 包含 `scope`、`owner`、`conversationId`、`kind`（`chat` 或 `agent`）和 `assertAuthorized()`。这些值来自宿主已验证的身份。权限失效时，授权检查应抛错。更换 Assistant 时保留话题原有的 `conversationId`。

## 读取并保存一项用户编辑

下面的函数接收应用已创建的引擎和审批回调，把一条偏好追加到主题文件。审批回调向用户展示包给出的实际修改，批准后返回一个可在最终写入时再次核对授权的函数。用户拒绝时应抛错。

```ts
import { createMemoryEngine, type MemoryApproval, type ScopedAccess } from '@cherrystudio/memory'

export async function appendPreference(
  engine: ReturnType<typeof createMemoryEngine>,
  access: ScopedAccess,
  approve: MemoryApproval
) {
  const session = engine.open(access)
  const file = await session.modelRead('.memories/preferences.md')
  if (!file.receipt) throw new Error('当前记忆视图不可编辑')
  const previous = file.content ?? ''
  const separator = previous && !previous.endsWith('\n') ? '\n' : ''
  return session.commit(
    [{ kind: 'write', receipt: file.receipt, content: previous + separator + '- 偏好简短回答。\n' }],
    approve
  )
}
```

`commit` 返回 `batchId`、逐文件结果 `files`，以及可选的 `error`。调用者需检查每个文件的 `outcome`。同一批次可能既有 `applied`，也有 `unchanged`、`conflict` 或 `pending`。发生冲突时重新读取并让用户确认新提案；中断后可预览恢复。读取或提交本身也可能抛错。

## 按场景调用

0.1.1 能读取 v1 和 v2 恢复清单，新备份写为 v2。回退到只支持 v1 的版本后，旧程序无法打开新清单。清空并完整撤销后，如果重做会超过备份额度，包会在最旧可回收清单的位置原子写入新清单。请从清单正文读取批次 ID。宿主可用 `write` 或 `remove` 收到的旧批次 ID 回收对应写入凭证。

| 场景 | 接口与行为 |
| --- | --- |
| 给对话注入记忆 | 调用 `session.context()`，使用返回的 `content` 和 `truncated`。保护指纹变化时会拒绝续用旧历史。需要展示入口摘要时调用 `entry()`。 |
| 查看或编辑文件 | `read(path)` 返回完整正文、哈希和编辑凭据；`modelRead(path)` 返回适合模型的当前视图。文件缺失时完整读取的正文为 `null`。逻辑路径为 `MEMORY.md` 或 `.memories/<主题>.md`。清空后重新打开会话，编辑前获取新的当前视图凭据。 |
| 登记提炼来源 | 用户提交时调用 `recordSubmission(userId, inputVersion)`。回复成功后调用 `admit(turn, selectedUserIds)`，传入选中分支上的用户消息 ID 集合。`TurnRef` 记录用户与回复的 ID、双方版本和创建时间。自动提炼使用共享范围。 |
| 预览提炼 | 调用 `previewExtraction({ fromUserId, throughResponseId })`。包核对区间内已登记的轮次与记忆文件，返回候选；预览不会保存候选或推进队列。 |
| 运行后台维护 | 宿主唤醒时调用 `runMaintenance({ extraction: true, organization: true })`，两个开关可分别控制。提炼累计八个合格轮次，余下轮次在当地 21:00 后的唤醒处理。单个文件累计十次受控修改、变化满七天或触及容量预警时可自动整理。一次调用执行一轮，返回值可用于区分 `busy`、`idle`、`extracted`、`organized` 等结果。 |
| 清空或恢复 | 先用 `previewClear()` 展示受影响文件，再调用 `clear(preview.token, approve)`。恢复时先调用 `previewRecovery()`；返回 `undefined` 表示没有可恢复的批次。有预览时检查冲突，再调用 `recover(preview.token, approve)`。操作生效后通过引擎重新打开会话。 |
| 检索对话历史 | 宿主注册 `memorySearchDefinition`。每次回答创建一个 `createMemorySearchTurn(access, currentInputIds, history)` 函数，并在本次回答中复用。传 `{ query }` 搜索用户消息，传 `{ conversationId, messageId }` 展开命中。两种调用合计最多四次。宿主用 `MemoryHistorySource` 提供同一 owner 选中分支的历史，并在交付时同时复核历史版本与记忆保护状态。 |
| 中断和关闭 | 前台活动可以调用 `engine.interrupt()` 中止在途维护。撤销某个范围的访问时，宿主先撤权，再调用 `await engine.invalidate(scope)`。引擎支持 `pause()`、`resume()` 和 `await drain()`；释放后端资源前调用 `await engine.dispose()`。 |

例如，用户曾说“我目前更喜欢喝茶”，后来又修正了这条偏好。再次提炼旧消息时，如果补上原消息日期后的文字与已撤回的记录完全相同，预览会将这条候选的 `action` 标为 `insufficient`。后台提炼会跳过它，同批其他有效的新增和修正仍可保存。

完整参数和返回类型可从包根入口查看。宿主原子写入、备份持久性与召回保护契约详见 [README](./README.md#host-contracts)。
