# Agent Note: 空侧栏仍提供项目创建入口

Status: implemented

[English](2026-12-25-empty-project-section.md) | 中文

## Problem

Work 侧栏完全根据已有任务行和项目分组生成区块。没有项目时，项目区块及其创建操作都会消失。仅有一个区块时，标题也会隐藏，因此只添加空项目区块仍无法恢复全空侧栏中的入口。Issue #29908 记录了这一故障。

## Decision

`ResourceList.Provider` 通过 `sectionSeeds` 接收现有区块类型。预设区块在没有条目和分组时仍会保留，只有一个区块时也会显示标题。Provider 统一推导标题可见性，供折叠状态和虚拟列表渲染共同使用。

左侧 Work 侧栏仅在按项目分组时传入预设区块。现有分组结构决定区块顺序，保留置顶、自定义分组、项目、任务的次序。项目预设区块打开现有项目创建对话框。其他列表使用方不传入预设区块时，保持原有标题行为。

## Alternatives considered

- 预设一个虚构项目分组。不存在的项目会参与分组操作，需要在列表各处特殊处理。
- 在列表外再放一个创建按钮。这会重复现有区块操作，也无法让共享列表表示一个带操作的空区块。

## Consequences

首个项目或任务创建之前，项目创建入口仍然可用。区块标题和折叠行为使用同一份推导后的可见性。本次修复不会添加项目记录，也不改变持久化或创建协议。

## Verification

- Regression — 原实现下，`Sessions.test.tsx` 在零项目场景中查找项目区块时失败，涵盖无任务和只有系统工作区任务两种情况。修复后两者均通过，原有的已有项目场景也通过。
- Regression — 四个明确指定的 renderer 测试文件共 223 项测试通过，涵盖 Sessions、ResourceList、虚拟列表滚动和 WorkspaceCreateDialog。现有区块顺序和拖拽行为仍有覆盖。
- Regression — `pnpm typecheck:web` 通过。这些检查覆盖 renderer 行为和现有创建对话框，未运行 Electron 端到端测试。
