# Agent Note: 将 Button 的尺寸规则限定于直接子 SVG

Status: implemented

[English](2026-12-21-button-svg-sizing.md) | 中文

## Problem

Button 曾对所有后代 SVG 应用图标尺寸，导致嵌套的 Lucide 图标和进度环声明的宽高被 CSS 覆盖。将进度环移到按钮外修复了关于页面，其他控件仍有同类问题。

## Decision

默认按钮和导航栏按钮只为直接子 SVG 设置尺寸。使用 `asChild` 时，插槽元素充当根节点。面板和资源列表使用相同的选择器覆盖默认值，保留各自的 14px 和 16px 图标尺寸。

## Alternatives considered

禁止在按钮中使用 CircularProgress 无法保护文件图标、头像和其他图形。删除所有默认尺寸会放大已有的直接子 Lucide 图标。

## Consequences

嵌套图标的尺寸由包装层负责。Lint 会报告 JSX 中可见的包装层内未指定尺寸的 Lucide 图标。动态插槽和内部渲染 SVG 的组件仍需在浏览器中验证。

## Verification

- Regression — Storybook 中的 `Button / Icon Sizing` 在 Chromium 中检查直接子图标、插槽图标、导航栏图标、嵌套的 12px 图标和 32px 进度环。
- Regression — `scripts/lint/__tests__/ui-composition.test.ts` 区分未指定尺寸的嵌套图标、显式尺寸和插槽中的直接子图标。
