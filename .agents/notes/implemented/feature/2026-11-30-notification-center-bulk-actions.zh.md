# Agent Note: 通知中心批量选择、批量清除与仅看未读过滤

Status: implemented

[English](2026-11-30-notification-center-bulk-actions.md) | 中文

## Problem

在应用内通知中心抽屉（`NotificationCenter.tsx`）中，用户此前只能逐条查看和清除通知，且已读通知与未读通知混排在一起、缺乏筛选能力。用户希望提供全选／多选、批量标为已读、带确认的批量清除以及仅看未读筛选，同时不自动归档或删除已读通知，也不改变既有分页和 30 天保留策略。

## Decision

在通知中心抽屉内增加多选控件、带确认的批量操作以及客户端仅看未读过滤，并在 DataApi 层新增两个面向选中记录的批量接口：

- **共享 Schema（`src/shared/data/api/schemas/notifications.ts`）**：在 `NotificationSchemas` 中新增 `NotificationBatchIdsSchema`（`z.strictObject({ ids: z.array(z.uuid()).min(1) })`）以及 `POST /notifications/read-batch` 和 `POST /notifications/dismiss-batch` 路由。
- **主进程服务与 Handler（`NotificationRecordService.ts`、`notifications.ts`）**：`markManyRead(ids)` 与 `dismissMany(ids)` 对 ID 去重后，在单次同步 `DbService.withWriteTx(...)` 事务中按每批 500 个 ID 分块更新，保留 `visible()` 条件与 `dismissedAt` 墓碑语义（与单条 `dismiss` 一致），绝不归档或物理删除已读记录，并仅在实际有行变更时于提交后发出一次 `notifyChanged()`。
- **客户端仅看未读过滤（`NotificationCenter.tsx`）**：直接在已加载页面之上过滤（`unreadOnly ? allItems.filter((item) => item.readAt === null || expandedUnreadIds.has(item.id)) : allItems`），不向 `GET /notifications` 传入新查询参数，也不改动游标分页和 30 天保留策略。过滤开启期间，展开未读公告或版本通知会将其 ID 加入 `expandedUnreadIds`。收起详情、标为已读失败，或因 `requestedId` 变化导致该行重新挂载时，会移除这个 ID。过滤开启期间，每次渲染都会从 `selectedIds` 中移除已不可见的行的 ID，因此关闭过滤后，这些行重新出现时处于未勾选状态。通过 `notification.open` 定位指定通知时会将 `unreadOnly` 重置为 `false`，确保目标记录可见。
- **抽屉界面（`NotificationCenter.tsx`）**：使用 `@cherrystudio/ui` 组件新增固定工具栏（全选 `Checkbox` + 仅看未读 `Switch`）、与条目 `<Button>` 同级的行选择 `Checkbox`、上下文批量操作栏（`标为已读` + `清除`）以及带破坏性确认的 `ConfirmDialog`。同时在非模态 `DrawerContent` 上防护 `ConfirmDialog` 交互及操作按钮卸载导致的焦点回落，避免误关抽屉。`ConfirmDialog` 的可选 `onCloseAutoFocus` 在确认框关闭时显式将焦点交还给“清除”按钮。如果该按钮已卸载，焦点则落到抽屉标题。确认文案使用各语言提供的 `clear_confirm_description` 复数形式，其中捷克语与罗马尼亚语包含 `_few`，以免在数量为 2 等情况下回退到英文。

交叉引用：[通知中心抽屉与任务结果展示](../../proposed/feature/2026-10-29-notification-center-redesign.md) 仍拥有抽屉整体布局与任务结果展示的设计说明；本次未修改该草案及 AC1–AC14。

## Alternatives considered

- **在渲染进程扇出 N 次单条 `PATCH` / `DELETE` 请求**：被否决，因为 N 次独立 DataApi 调用会产生 N 次变更广播，且无法保证 SQLite 写入的原子性。
- **在 `GET /notifications` 上增加服务端 `unreadOnly` 查询参数**：被否决，因为改动查询键和游标分页语义超出了本次抽屉交互范围。

## Consequences

- 无论单条、批量还是全部标为已读，都只写入 `readAt`，不会将记录从完整列表中隐藏或移除。
- 批量清除复用 `dismissedAt` 软关闭机制，并保留 `eventKey` 消费墓碑。
- 客户端过滤作用于当前已加载页面（每页 `limit: 50`，“加载更多”保持不变）。若已加载条目均为已读，且没有仍可见的展开通知，“仅看未读”会显示“暂无未读通知”提示。在“仅看未读”下展开的未读通知被标为已读后仍留在列表里，详情保持可见，直到收起。

## Verification

- Regression — `src/main/data/services/__tests__/NotificationRecordService.test.ts`：基于真实 SQLite 验证 `markManyRead`、`dismissMany`（含 `eventKey` 墓碑与超过 500 条的分块事务）、`markAllRead` 不归档语义，以及 `/notifications/read-batch` 与 `/notifications/dismiss-batch` handler 校验。
- Regression — `src/renderer/components/__tests__/NotificationCenter.test.tsx`：共 23 个用例。既有 20 个用例覆盖全选、部分多选、批量标为已读、取消或确认批量清除、重开抽屉后全部已读状态保留、客户端仅看未读过滤，以及阅读与布局。一个用例验证在“仅看未读”下被“全部标为已读”隐藏的已选行，在关闭过滤后以未勾选状态重新出现。另一个验证在“仅看未读”下，展开的版本通知被标为已读后，通知行和详情仍可见，收起后两者均消失。键盘焦点用例验证按 Escape 或选择“取消”关闭确认框后，焦点回到“清除”按钮。确认清除后，焦点留在抽屉内，再按一次 Tab 也仍留在抽屉内。
