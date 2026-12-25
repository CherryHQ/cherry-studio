# Agent Note: 图像编辑中的 GIF 输入

Status: implemented

[English](2026-12-19-image-edit-gif-input.md) | 中文

## 问题

在 #28964 中，SDK 将 GIF 附件的 MIME 类型复制到 multipart 的 image 字段，编辑接口因此返回 HTTP 400。

## 决策

所有图像编辑传输路径都在发送前检查 base64 输入。单帧 GIF 按原尺寸转为 PNG。多帧 GIF、WebP 和 APNG 会被拒绝，并显示本地化错误。Sharp 默认读取单页时就能返回 GIF 和 WebP 的总帧数。由于 Sharp 不提供 APNG 帧数，预处理从 acTL 读取该值。

## 考虑过的替代方案

只转换首帧会让用户在不知情的情况下丢失动画。拒绝所有 GIF 也会挡住可以无损转为 PNG 的静态图片。

## 影响

异步任务工作流同样受此限制。已存储的原图和远程 URL 保持不变。Nano Banana 3 带蒙版编辑时仍按原有规则只将底图与白色背景合成。

## 验证

- Regression — `AiService.test.ts` 核对四个 CherryIN 模型的 multipart PNG 和蒙版，并验证动图不会触发请求。
- Regression — `normalizeImageEditInputs.test.ts` 检查像素、透明度、错标输入和单帧像素上限。
