# Agent Note：通知中心与系统通知解耦

Status: implemented

[English](2026-12-24-notification-center-os-decoupling.md) | 中文

## Problem

每次助手回复、Agent 运行或对话任务结果都会以 `system` 记录写入通知中心并增加通知中心未读红点。对话轮次是应用里最频繁的事件，会淹没备份、知识库和版本公告，也让用户逐渐忽略通知铃铛。

通知中心投递与系统通知投递原本耦合在一起。`NotificationService.publish()` 在未写入通知中心记录时会直接返回，因此关闭通知中心分类也会静默关闭对应的系统通知；点击系统通知时也必须先查记录才能确定跳转目标。用户无法做到保留系统提醒、只关闭噪音较大的通知中心历史。

## Decision

`NotificationService.publish()` 现在独立判断通知中心持久化与系统通知投递。通知中心分类开关（`app.notification.center.*.enabled`）只控制 `notification_record` 的写入和读取；系统弹窗开关（`app.notification.assistant/backup/knowledge/update/mini_app/usage.os.enabled`）只控制 Electron 系统通知。完成提示音和前台应用内 toast 各自独立判断。这条规则写在 `publish()` 旁边：通知中心记录用于用户操作位置看不到、之后可能需要查看的结果（后台任务、应用或账号事件）；助手和 Agent 对话轮次不进入通知中心（前台显示应用内 toast，后台发系统通知）。

对话轮次（`target.kind === 'conversation'`）不再创建通知中心记录，也不增加未读红点。范围包括回复完成（`task-completion` 和 `queue-completion`）以及对话任务结果（`task-result`，成功、失败和中断；取消仍保持静默）。当全功能窗口处于聚焦状态且当前并非该对话时，继续通过扩展后的 `notification.conversation` 事件显示应用内 toast，携带对话目标、消息锚点和 toast 语气；点击后直接通过 `navigation.focus_or_open_conversation` 跳转。应用在后台时，它们仍按现有 Assistant 系统弹窗开关投递系统通知，继续遵守 `app.notification.completion_sound.enabled`，并在对应对话正处于聚焦窗口时抑制投递。对话任务结果保留持久化的 `notification:consumed:` 消费标记，确保跨重启重复事件不重复提醒；重复的完成事件键使用有界内存集合去重。保留前台 toast 是明确的产品决策，优先于 issue 原文中“不弹应用内 toast”的描述。

系统通知不再依赖记录才能激活。`notificationActivation.ts` 暴露 `activateNotificationTarget()`，可以直接根据存储的目标（对话、计划任务、设置、知识库或版本回退）跳转，在没有记录时由系统通知点击使用。已存储记录仍走 `activateNotification()`，因此点击会标记已读并保留版本详情展开行为。DataApi 的通知列表和未读计数继续排除旧对话目标记录，已有聊天历史不会出现在通知中心，并会在 30 天保留期后清理。

按通知中心规则审计现有调用点：

- `ConversationNotificationService` 的完成和失败结果：不写通知中心；前台显示应用内 toast，后台发系统通知。
- `NotificationService.publishTaskResult`：对话目标不进入通知中心；计划任务目标继续写入通知中心，保持不变。
- 知识库索引完成（`knowledge-complete`）、备份结果、工具 schema 警告：通知中心 `system` 记录及其各自系统通知开关。
- 官方公告：仅通知中心 `official` 记录；新版本可用：通知中心 `official` 记录加更新系统通知开关。
- 每日 token 预算、Cherry Cloud 退出登录和订阅更新：通知中心 `usage` 记录加用量系统通知开关；过期的订阅更新保持 `recordOnly`。
- 小程序能力与渲染层 `notification.send` IPC：通过 `sendNotification` 只发系统通知，由小程序开关控制。
- 对话审批请求：原本就是系统/应用内展示并直接跳转对话，不写通知中心记录。

## Alternatives considered

- 默认关闭 `app.notification.center.system.enabled` 被否定，因为它同时会移除通知中心的备份、知识库等系统条目，并关闭这些事件的系统通知。
- 增加通知中心「聊天」开关（本 PR 之前的草稿）被否定，因为对话轮次不应进入通知中心；那个开关只会暴露旧记录，并暗示新的聊天记录仍会生成。
- 完全移除前台应用内 toast 曾被考虑（最初按 #26595 文字实现），但产品决策予以否决：Assistant 系统弹窗默认关闭时，前台用户看着其他对话将完全收不到提醒。因此保留 toast 作为不写通知中心的临时通道。
- 只在渲染层过滤对话记录被否定，因为游标分页会出现不足一页的空洞，而且未读红点仍会统计隐藏记录。
- 新增持久化通知类别被否定，因为需要数据库迁移，并且仍然无法解耦系统通知与通知中心持久化。

## Consequences

新旧配置都不再收到助手和 Agent 轮次的通知中心记录或未读红点。前台用户查看其他对话时仍会收到临时应用内 toast，点击后无需记录即可按目标跳转；后台系统通知仍由 Assistant 开关控制，默认保持关闭。旧对话记录会从通知中心读取中隐藏，并按现有保留策略清理。关闭通知中心分类不会再阻止备份、知识库、更新、用量或计划任务结果的系统通知。计划任务结果仍按原样写入通知中心。对话系统通知可在无记录时直接点击跳转；旧记录保留标记已读和版本详情的行为。

## Verification

- Regression — `pnpm exec vitest run src/main/services/__tests__/NotificationService.test.ts --project main`：对话完成和结果不写通知中心、不增加未读，前台通过 `notification.conversation` 显示带语气和消息锚点的 toast，后台投递系统通知和完成提示音，在重试/重启时去重，并能直接从对话目标激活；通知中心分类关闭不再阻止备份、知识库、版本、用量或计划任务系统通知；系统开关关闭时通知中心记录仍保留；旧对话记录继续从 `/notifications` 和 `/notifications/unread-count` 隐藏。
- Regression — `pnpm exec vitest run src/renderer/components/__tests__/ConversationNotificationRuntime.test.tsx --project renderer` 与 `src/renderer/components/__tests__/NotificationCenter.test.tsx --project renderer`：完成和失败结果 toast 使用成功/错误语气并带消息锚点跳转，当前对话保持静默，移除「聊天」开关后通知中心抽屉行为保持不变。
- Static — `pnpm typecheck:node` 和 `pnpm typecheck:web` 通过。
- Catalog — `pnpm i18n:check` 通过且无新增键；`pnpm docs:check` 通过，配对与文档更新检查正常。
