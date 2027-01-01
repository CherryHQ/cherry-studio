# Agent Note: 编辑提供商 API 密钥时默认隐藏密钥

Status: implemented

[English](2026-12-15-provider-api-key-masking.md) | 中文

## Problem

在 #27862 中，用户编辑已保存的提供商 API 密钥时，即使只想修改标签，屏幕上也会显示完整密钥。

## Decision

新增或编辑密钥时，输入框初始类型为密码，值绑定到 `draft.key`。显示和隐藏操作只改变输入框类型。可见状态由 `ApiKeyDraftRow` 管理，随该行卸载而清除。

## Alternatives considered

将掩码字符写入草稿，可能导致保存时用掩码覆盖原密钥。多行共享可见状态，可能导致用户尚未主动查看下一条密钥时就看到其明文。

## Consequences

只修改标签时，原密钥仍通过现有校验流程提交。隐藏密钥可防止其意外显示在屏幕上。渲染进程仍持有密钥。

## Verification

- Regression — `ProviderApiKeyListDrawer.test.tsx`: 检查初始隐藏、显示后再次隐藏、各次编辑互相独立、仅修改标签后保存、无效草稿和新增密钥。
