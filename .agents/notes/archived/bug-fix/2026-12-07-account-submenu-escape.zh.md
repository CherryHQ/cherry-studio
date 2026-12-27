# Agent Note: 账户菜单子菜单内按 Escape 只关闭子菜单

Status: implemented

[English](2026-12-07-account-submenu-escape.md) | 中文

## Problem

侧边栏账户菜单是一个 Radix `DropdownMenu`。Radix 的 `MenuSubContent` 处理 `Escape` 时调用的是根菜单的 `onClose`，因此在 `Help` 或 `Appearance` 子菜单里按 `Escape` 会把整个账户菜单一起关掉，并把焦点还给头像。`ArrowLeft` 本来就只关子菜单，因为它调用的是子内容的 `onOpenChange(false)` 并把焦点给子触发器，而不是关闭根菜单。

`MenuSubContent` 还硬编码 `onCloseAutoFocus` 为 `preventDefault()`，所以程序化关闭子菜单后焦点不会自动回到触发项：不显式 `focus()` 时焦点会落到 `document.body`。

## Decision

`HelpMenu` 与 `AppearanceMenu` 自己持有子菜单开关状态（`useState`）和指向 `DropdownMenuSubTrigger` 的 ref。两处都向 `DropdownMenuSubContent` 传 `onEscapeKeyDown`：先 `event.preventDefault()`（阻断 Radix 关闭根菜单），再关闭子菜单并聚焦触发项。`if (!open) return` 让该处理在子菜单已关闭时保持惰性。

范围就是这两个子菜单，共享的 `packages/ui` 原语不动。

## Alternatives considered

- 改 `packages/ui` 里的 `DropdownMenuSubContent` 让它只关自己的子菜单，会改变另外六处 `DropdownMenuSub` 调用点的行为，并让 `ContextMenuSub` 与 `DropdownMenuSub` 行为分裂；那是整个应用的产品决定，不是一条 bug 修复。
- 给共享原语加一个 opt-in 属性，等于为两个各写几行就能表达清楚的调用点增加公共 API。
- patch Radix 依赖，是为 Radix 已经通过 `onEscapeKeyDown` 暴露的行为长期维护一个 fork。

## Consequences

在 `Help` / `Appearance` 里按 Escape 只关闭子菜单并把焦点还给该项，账户菜单保持打开；再按一次 Escape 才关闭账户菜单并把焦点还给头像。账户菜单的开关状态现在部分由子组件持有，这与 Radix 文档中子菜单键盘行为给出的形状一致。应用内其它子菜单仍是 Radix 默认行为（Escape 关闭整个菜单）。未在 Windows、Linux 上验证。

## Verification

- 回归 — `src/renderer/components/layout/__tests__/AppearanceMenu.test.tsx`：在外观子菜单里按 Escape 后子菜单消失、账户菜单仍在、已选主题不变、焦点回到 `Appearance` 触发项、未调用 `onRequestClose`。改动前该用例失败。
- 回归 — `src/renderer/components/app/__tests__/Sidebar.test.tsx`：通过真实侧边栏对 `Help` 做同样断言，并追验第二次 Escape 关闭账户菜单、焦点回到头像。改动前该用例失败。
- macOS — 真实 Electron 构建 + Playwright 驱动：子菜单项获焦时按 `Escape`，只剩一个打开的菜单（`Account menu`），焦点在 `Help` / `Appearance` 项上且 `aria-expanded="false"`；把改动回退后同一支探针结束时没有任何打开的菜单。两个子菜单都留了截图。