# Agent Note：聊天通知默认不进入通知中心

Status: implemented

[English](2026-12-24-chat-notification-center-default.md) | 中文

## Problem

每次助手回复完成、Agent 运行结束或对话任务失败都会以 `system` 通知写入通知记录并展示在通知中心。聊天完成的频率远高于备份、知识库或版本公告，导致通知中心被对话结果占满，未读红点也反映的是噪音而不是需要处理的事项。

现有的 `system` 类别开关无法单独解决：关闭它同时会隐藏备份、知识库和其他系统通知，而且它控制的是持久化与投递，而不是对通知中心历史做展示过滤。系统弹窗设置是独立的，必须继续独立生效。

## Decision

`app.notification.center.chat.enabled` 是一个布尔偏好项，定义在 `scripts/data-classify/data/target-key-definitions.json` 中，并生成到 `src/shared/data/preference/preferenceSchemas.ts`，默认值为 `false`。

通知中心设置分组在 System、Usage、Official 之前提供独立的 **聊天** 开关，该行也注册到设置搜索。所有 locale 都提供 `notification.center.chat` 的翻译。

DataApi 的 `/notifications` 和 `/notifications/unread-count` 处理器读取这个偏好项，并在聊天关闭时向 `NotificationRecordService` 传入 `excludeConversationTargets`。过滤会从通知中心列表和未读计数中排除存储目标类型为 `conversation` 的记录，但记录本身仍然保留。因此默认值生效后已有对话记录会立即隐藏，用户开启聊天开关后，保留期内的记录会重新出现。偏好项变化时，通知中心 Provider 会重新获取未读数。

对话通知仍然沿用现有投递路径：`system` 通知中心类别继续控制持久化，系统弹窗和完成提示音仍由各自的弹窗偏好控制，已存储的对话记录仍可用于弹窗激活和已读状态跟踪。备份等非对话系统记录不受聊天开关影响。

## Alternatives considered

- 把 `app.notification.center.system.enabled` 默认改成 `false` 被否定，因为它也会把备份、知识库和其他系统通知从通知中心移除。
- 完全不创建对话记录被否定，因为系统弹窗和 toast 激活都需要存储的记录及其目标，关闭聊天开关不应悄悄禁掉系统或应用内弹窗。
- 只在渲染层过滤被否定，因为分页会出现不足一页的空洞，而且未读红点仍会统计隐藏记录。
- 新增持久化的通知类别被否定，因为那需要数据库迁移和 schema 变更，只为了一个展示偏好。

## Consequences

新旧配置默认都会在用户主动开启前隐藏聊天完成和任务结果通知，仅由聊天通知产生的未读红点也会默认消失。隐藏记录仍会占用保留期存储直到每日清理，用户开启开关后可能以未读历史重新出现；这是在同一个 30 天保留窗口内保留旧通知的有意取舍。该偏好项是标准生成键，无需自定义存储即可跨重启和配置切换持久化。

## Verification

- Regression — `pnpm exec vitest run src/shared/data/preference/__tests__/preferenceSchemas.test.ts --project shared`：验证生成默认值为 `false`，同时 System、Usage、Official 保持开启。
- Regression — `pnpm exec vitest run src/main/services/__tests__/NotificationService.test.ts --project main`：验证聊天开关关闭时 `/notifications` 与 `/notifications/unread-count` 隐藏对话记录，非对话系统记录仍可见，且系统弹窗仍正常投递；开启后记录和计数恢复。
- `pnpm typecheck:node`：新的偏好键以及 handler/service 选项通过类型检查。
- `pnpm typecheck:web`：设置界面、搜索项、翻译与通知中心 Provider 通过类型检查。
- `pnpm i18n:check`：全部 164,298 条翻译通过目录检查。
