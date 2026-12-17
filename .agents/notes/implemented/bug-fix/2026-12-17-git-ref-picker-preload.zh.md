# Agent Note: 分离 Git 分支选择器的展示查询与切换判断

Status: implemented

[English](2026-12-17-git-ref-picker-preload.md) | 中文

## Problem

新建智能体会话时，分支名要等工作树元数据查完才能显示。打开选择器又会重复探测仓库，扫描所有引用。弹层先按空列表定位，数据返回后高度发生变化，有时还会翻到按钮上方。

## Decision

VCS 服务端并行确认工作目录和读取 `HEAD`。如果界面提供分支选择器，服务端就复用已确认的工作目录，在本地启动引用扫描，同时返回分支名，无需等待扫描完成。只读标签跳过扫描。打开选择器时复用进行中的查询或匹配的快照。界面拿到首批结果后优先在按钮上方显示菜单，只管理本次交互的状态。

在 `ctx.memoryCache` 中保留最近使用的四个工作区路径的查询结果。新会话可以先显示上一次的分支名，同时在后台刷新。列表生成五秒后重新打开选择器，如果上次的列表有内容，就立即显示并在后台刷新。读取列表只更新淘汰顺序，不延长数据的有效期。

选择器或 VCS 提供的接口执行切换后，清除所有选择器记录，因为不同路径可能对应同一工作目录，也可能共享关联工作树信息。晚到的结果只能更新原来的记录。

## Alternatives considered

- 等列表加载完再显示分支名，会让用户在看到分支名前等待整个扫描过程。
- 在渲染进程缓存，需要额外追踪插件卸载、缓存清理和其他调用方触发的分支切换。
- 宿主在读取时才检查过期时间。原先设置一分钟的闲置期限，列表在闲置时仍占用内存，却在下次打开选择器时被丢弃。

## Consequences

即使用户没有展开选择器，激活时也可能在本地扫描一次。只有展开时才会传输列表。在外部切换分支后，快照可能短暂显示旧状态。用户点选分支时，会先通过 Git 核对当前工作树，再决定是否跳过切换或提示有未提交的改动。列表不完整时，搜索仍向 Git 查询。

## Verification

- Regression — `pnpm test:plugins plugins/vcs/src/server/__tests__/gitRefReader.test.ts plugins/vcs/src/server/__tests__/refs.test.ts` 覆盖查询复用、清理、重试、工作目录隔离和切换前的实时校验。
- Regression — `pnpm test:plugins plugins/vcs/src/ui/__tests__/GitBranchStatusPill.test.tsx plugins/vcs/src/ui/__tests__/GitRefPickerPopover.test.tsx` 覆盖切换工作区、明确指定基准分支、取消和部分列表搜索。
