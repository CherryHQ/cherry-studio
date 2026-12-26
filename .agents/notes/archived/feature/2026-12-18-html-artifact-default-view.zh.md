# Agent Note: HTML 作品默认视图与源码复制

Status: implemented

[English](2026-12-18-html-artifact-default-view.md) | 中文

## Problem

开发者复用生成的 HTML 时，过去需要逐个切换到代码视图。文档含脚本时，用户可能需要先同意运行才能看到源码操作。Issue #22496 要求用户无需运行文档即可获取完整源码。

## Decision

全局偏好 `chat.code.html_artifact.default_view` 默认为 `preview`。选择 `code` 后，用户主动请求时才创建预览。内联视图切换仅对当前作品生效。最大化延续当前视图，从卡片打开则采用全局偏好。

## Alternatives considered

关闭 `chat.code.fancy_block` 会同时移除按需预览能力。隐藏已挂载的预览框仍会加载文档。复制可见选区会遗漏选区外的内容。

## Consequences

最大化源码不会授权运行脚本，此时弹窗使用自己的同意流程。复制会读取包含空白字符的完整源码。在弹窗中编辑后，各布局都复制当前草稿，预览和截图仍使用已接受的 HTML。

## Verification

- AC1 — `preferenceSchemas.test.ts` 和 `ChatPreferenceSections.test.tsx` 覆盖默认值、偏好写入和重新挂载后读取已保存设置。
- AC2 — `HtmlArtifactView.test.tsx` 检查首次和重复挂载，包括流式片段。
- AC3 — `HtmlArtifactView.test.tsx` 和 `HtmlArtifactsPopup.test.tsx` 覆盖主动预览和脚本授权。
- AC4 — `HtmlArtifactsCard.test.tsx`、`HtmlArtifactView.test.tsx`、`HtmlArtifactsPopup.test.tsx` 和 `HtmlArtifactsPopup.session.test.tsx` 检查完整源码和草稿复制。
- AC5 — `HtmlArtifactsPopup.test.tsx` 覆盖受限预览，并通过模拟接口检查 PNG 操作。
