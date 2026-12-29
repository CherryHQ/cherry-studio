# Agent Note: 保留 CherryIN 附件的透明度

Status: implemented

[English](2026-12-18-cherryin-transparent-image-alpha.md) | 中文

## 问题

在 #28791 中，CherryIN 给透明 PNG 铺上白底，导致白字消失。即使先缩放 PNG 再比较体积，空白 JPEG 也很容易因体积更小而被选中。

## 决策

根据像素的实际透明度判断能否使用 JPEG。对于需要缩放的透明图或至少 128 KiB 的透明 PNG，只尝试编码为 PNG。如果编码后的 base64 没有变短，就保留原图。

## 考虑过的替代方案

任何固定底色都可能遮住同色前景。如果所有带透明通道的图片都跳过 JPEG，完全不透明的 RGBA 截图也会失去压缩机会。

## 影响

部分透明附件会占用更多带宽。压缩器仍能缩小未经压缩的 PNG，同时保留前景与背景的对比度。

## 验证

- Regression — `fileProcessor.test.ts` 检查前景和背景像素、缩放后的透明度以及应保留原图的情形。
- Regression — `cherryInImageCompression.test.ts` 对比 CherryIN 请求中的解码像素，并核对回退到 OpenAI 时发送的 PNG 原始字节。
