# Agent Note: 为单个智能体关闭内置技能

Status: implemented

[English](2026-12-02-per-agent-builtin-skills.md) | 中文

## 问题

新建智能体时，技能选择器会锁住所有内置技能。编辑智能体时，只要勾选内置技能，开关也会被锁住。创建命令只能启用技能，无法记录用户对默认启用项的例外选择。[Issue #26011](https://github.com/CherryHQ/cherry-studio/issues/26011)

## 决策

创建命令通过可选的 `disabledSkillIds` 接收明确关闭的技能。智能体和技能选择在同一事务内保存。某个内置技能没有该智能体的专属记录时，继续沿用默认值。创建向导的开关、提示词预览和结果页都按这条规则展示。

## 备选方案

若把 `skillIds` 中缺失的每一项都视为关闭，只传入自选技能的现有调用也会关闭内置技能。若等智能体创建后再保存，其他调用方可能在选择落库前就读到新智能体。

## 后果

用户可以为一个智能体关闭某个内置技能，其他智能体仍可使用它。已有智能体和创建命令的调用方继续沿用原来的关联表和默认值。

## 验证

- Regression — `CapabilityStep.test.tsx` 和 `SkillCatalogPicker.test.tsx`：在创建和编辑时关闭内置技能，然后重新启用。
- Regression — `AgentService.test.ts`：创建两个技能选择不同的智能体，从数据库读取各自生效的技能。
- Regression — `durablePromptPreview.test.ts` 和 `ResourceCreateWizard.test.tsx`：确认新智能体的提示词预览和创建结果都排除了已关闭的内置技能。
