# Agent Note: Sidebar 基础体验

Status: implemented

[English](2026-10-19-sidebar-basic-experience.md) | 中文

## 问题

主 Sidebar 依赖边缘拖拽切换形态，快捷列表为空时缺少引导，各形态使用的控件与硬编码选中颜色也不一致。

## 决策

- 保留边缘拖拽切换展开、仅图标和隐藏形态，隐藏时仍可悬浮恢复。继续使用现有的 `ui.sidebar.width` 持久化。不增加标题栏 Sidebar 切换按钮或布局菜单。
- 应用发现继续使用标题栏现有的 Launchpad 入口。展开和悬浮形态的空列表显示提示，说明可通过应用的右键菜单固定入口。
- 使用共享按钮、圆形图标点击区域和胶囊形展开行。未选中图标在悬停时保持次级前景色，悬停使用较淡的中性填充。选中背景与标题栏标签一致，图标使用中性色实心形态，不使用选中边框或阴影。翻译和代码图标使用实心文字与箭头形态，头像和品牌 Logo 保留原图。颜色使用 200ms 过渡，并遵循减少动态效果的偏好。保留可见的内嵌键盘焦点、可访问名称和完整名称提示。保留快捷项排序、资源标识、导航、中键、右键菜单和失效资源行为。
- 保留默认布局和收藏。不增加分区、最近项目、目录、虚拟列表或新的持久化格式。进一步优化前先测量性能。

## 考虑过的替代方案

- 将应用入口和资源分区：暂缓，因为这会改变排序和信息架构。
- 增加标题栏 Sidebar 切换按钮或布局菜单：不采用，以保持标题栏简洁；边缘拖拽和悬浮恢复继续可用。
- 在 Sidebar 增加另一个启动台入口或快捷项选择器：不采用，因为标题栏的 Launchpad 已负责应用发现与固定。

## 验证

- AC1 — `src/renderer/components/Sidebar/Sidebar.tsx` 与 `src/renderer/components/Sidebar/useSidebarResize.ts` 保留边缘拖拽缩放、悬浮恢复与 `ui.sidebar.width` 持久化且不增设标题栏开关；由 `src/renderer/components/Sidebar/__tests__/Sidebar.test.tsx` 与 `src/renderer/components/Sidebar/__tests__/Sidebar.windowControls.test.tsx` 覆盖。
- AC2 — `src/renderer/components/Sidebar/SidebarList.tsx` 展示空列表 Launchpad 固定引导而不新增重复启动入口；由 `src/renderer/components/Sidebar/__tests__/Sidebar.discovery.test.tsx` 与 `src/renderer/components/Sidebar/__tests__/SidebarList.test.tsx` 覆盖。
- AC3 — `src/renderer/components/Sidebar/SidebarList.tsx`、`src/renderer/components/Sidebar/primitives.tsx` 与 `src/renderer/components/app/sidebarIcons.tsx` 实现中性实心选中图标、次级悬停态、可访问名称与键盘焦点；由 `src/renderer/components/Sidebar/__tests__/Sidebar.test.tsx` 与 `src/renderer/components/Sidebar/__tests__/primitives.test.tsx` 覆盖。
- AC4 — `src/renderer/components/Sidebar/SidebarSortableList.tsx` 与 `src/renderer/components/Sidebar/SidebarList.tsx` 保留排序不导航、中键新标签及失效快捷项移除行为；由 `src/renderer/components/Sidebar/__tests__/SidebarList.test.tsx` 覆盖。
- AC5 — 主题样式、窄高窗口布局、悬浮恢复与弹层接线已合入 `src/renderer/components/Sidebar/Sidebar.tsx` 与 `src/renderer/components/Sidebar/SidebarFooter.tsx`（PR #22537）；由 `src/renderer/components/Sidebar/__tests__/Sidebar.test.tsx` 覆盖。

## 影响

- 共享按钮默认样式与 Tooltip 包装可能改变行布局或拖拽行为；需验证真实控件和 Electron 几何尺寸。
