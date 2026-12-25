# Agent Note: 为 Nano Banana 3 蒙版编辑展平透明底图

Status: implemented

[English](2026-12-09-nano-banana-3-mask-base-image-opacity.md) | 中文

## Problem

Google 的 `gemini-nano-banana-3` 会拒收 `BASE_IMAGE + MASK` 请求中含透明像素的 RGBA 底图，返回 `400 INVALID_ARGUMENT`。此前 `normalizeImageEditInputs` 只处理 JPEG HDR 增益图，透明 PNG 会原样发给 API，导致蒙版编辑失败。见 [Nano Banana 3 图像模型决策记录](../feature/2026-12-09-nano-banana-3-image-model.md)。

在 #27034 中，Sharp 展平 WebP 时应用了 EXIF 方向。Chromium 保留了预览和蒙版的原始像素坐标，导致上传的底图与蒙版错位。

## Decision

- 请求含输入图像时，`AiService.generateImage` 在调用 `generateImageViaJob` 或 `resolveTransportFor` 前调用一次 `normalizeImageEditInputs`，因此规范化先于密钥轮转。仅在满足 `!useJobTransport && Boolean(request.mask) && isNanoBanana3ModelId(getRawModelId(model))` 时启用 `flattenBaseImageAlpha`。
- 启用后，`normalizeImageEditInputs` 通过 Sharp 元数据检查首张（`index === 0`）非 JPEG base64 data URL 的 alpha 通道。若 `metadata.hasAlpha === true`，仅当 Sharp 从实际字节识别出 `metadata.format !== 'webp'` 时才调用 `autoOrient()`。Electron 45.2.2 实测显示，Chromium 的 WebP 解码器忽略 EXIF 方向，因此预览和 `MASK` 使用原始像素坐标。随后通过 `flatten({ background: '#ffffff' }).png().toBuffer()` 生成三通道不透明 PNG 上传副本。磁盘上的原始 `FileEntry` 保持原样。
- Sharp 的 `metadata()` 读头（含像素上限校验）或对含 alpha 的底图展平并重新编码时抛出的错误，沿现有错误通道直接上抛。若 `metadata.hasAlpha === false`，则与普通非 HDR JPEG 一样仅读头，原样透传字节。
- 直连 Nano Banana 3 的蒙版编辑在 Google `POST …:generateContent` 的 fetch 包装层量取序列化 JSON 请求体的 UTF-8 字节数。超过 20,000,000 字节时，仅将内联 `BASE_IMAGE` 重新编码为质量 85 的不透明 JPEG，保留显示尺寸。如果底图无法重新编码，或新的请求体仍超限，包装层会在调用底层 fetch 前抛出本地化的生成错误。

## Alternatives considered

- 在渲染层阻止使用透明底图。用户要用外部工具去除透明度，按通道判断可能误判全不透明的四通道截图，主进程调用方也会绕过此限制。
- 在编辑器添加透明提示条或底色选择器。这需要在渲染层扫描像素或新增 IPC，并维护 18 种语言的文案。
- 用 `withExif` 复制 EXIF 方向标签。对于 PNG 等 Chromium 会应用 EXIF 方向的格式，保留像素的原始方向会导致底图像素与按显示尺寸导出的 `MASK` 错位。
- 在 `resolveTransportFor` 后再规范化。遇到无效输入或请求取消时，密钥轮转缓存可能在规范化失败之前已经推进。
- 用 `stats().isOpaque` 跳过 alpha 值全为 255 的 RGBA 图像，或完整解码无 alpha 的 PNG 以检查像素流损坏。跳过 RGBA 可能保留服务端会拒收的四通道图像。完整解码会破坏只读头快速路径。

## Consequences

- 上传的 `BASE_IMAGE` 副本以纯白（`#ffffff`）为底色合成，可能降低白色前景的对比度。macOS 截图等全不透明的四通道 RGBA 图像也会转为三通道 RGB。磁盘原图、普通参考图、非蒙版 `UPSCALE` 和编辑以及 job 路径保留原有 alpha 通道。
- 非 UI 调用方直接传入的裸远程 `http(s)://` URL 原样透传，无需下载或展平。头部可读但像素流损坏的无 alpha PNG 也会走快速路径，由下游服务报错。
- 未超限的 Google 请求原样转发。回退过程保留蒙版、参考图、提示词和生成设置。

## Verification

- Regression — `normalizeImageEditInputs.test.ts`（16 个用例通过）覆盖不透明白底合成、全不透明 RGBA 去除 alpha 通道、显示方向、RGB PNG 与参考图字节透传，以及拒绝无法读取底图头部的请求。
- Regression — `AiService.test.ts`（146 个用例通过）捕获 512×512 蒙版请求，检查底图为不透明且蒙版字节原样发送。透明 `UPSCALE` 用例校验请求只发送源图原始字节，省略 `aspectRatio`。
- Regression — `googleImageModel.test.ts` 和 `gatewayImageModel.test.ts`（第一轮验证中 32 个用例通过）覆盖 `BASE_IMAGE` 和 `MASK` 部件元数据、缺少底图时报错，以及 `UPSCALE` 请求结构。
- Regression — `AiService.test.ts` 中的 2800×2800 蒙版 WebP 用例经真实 Google SDK 录得修复前 29,589,610 UTF-8 字节、修复后 6,576,175 字节。`maskedGoogleInlineLimit.test.ts` 覆盖精确字节边界、显示方向、取消和本地拒发。

- Regression — #27034：两个目标测试文件在修复前有 9 个用例失败、208 个通过，修复后 217 个全部通过。Orientation 2–4 改变了四角顺序。Orientation 5–8、声明为 `image/png` 的 WebP，以及捕获的 Google SDK 请求，在修复前的底图均旋转为 `160×200`。修复后的请求包含不透明且无 EXIF 的 `200×160` `BASE_IMAGE` 和 `200×160` `MASK`。蒙版白区采样点与白底合成后的红色象限对齐。

#27034 本机探针输出。样本为 `200×160` 四象限图，alpha 为 128，EXIF Orientation 为 6。Electron 探针读取 `<img>.naturalWidth/Height`，再用 `drawImage` 对四角采样。

```text
sharp 0.35.5 / libvips 8.18.7
WEBP metadata: {w:200,h:160,o:6,fmt:'webp',alpha:true}
WEBP sharp.autoOrient().flatten().png() -> {w:160,h:200}
WEBP sharp.flatten().png() -> {w:200,h:160}
PNG  metadata: {w:200,h:160,o:6,fmt:'png',alpha:true}

Electron 45.2.2 / Chromium 156.0.8078.80
WEBP -> naturalSize 200×160, TL=[255,0,2,128] TR=[0,255,0,128] BL=[0,0,255,128] BR=[255,255,0,128]
PNG  -> naturalSize 160×200, TL=[0,0,255,128] TR=[255,0,0,128] BL=[255,255,0,128] BR=[0,255,0,128]
```

#27034 的验证使用了 Electron 解码探针和在 `fetch` 层捕获 Google SDK 请求的主进程测试。该次验证未包含完整的 Electron UI 到 HTTP 回放或真实 Google API 检查。

Playwright + Electron 回放脚本 `.context/verification/issue-27035/paintingsInlinePayloadCap.test.ts` 使用同一张 2800×2800 半透明 WebP 和同一蒙版，向上限为 20,000,000 字节的本地回环 `:generateContent` 端点发送请求。修复前录到一次请求，请求体为 29,771,459 字节，底图为 2800×2800 的 `image/png`，端点返回 HTTP 413。错误弹窗挡住了第二次发送。修复后连续两次请求的请求体均为 6,758,024 字节，底图均为 2800×2800 的 `image/jpeg`，端点均返回 HTTP 200。两次 `MASK` 字节哈希一致（`133827971d…28d5c96`）。本地产物位于 `.context/verification/issue-27035/baseline-results/` 和 `.context/verification/issue-27035/candidate-results/`，保留在版本控制之外。

本地回环端点模拟了 HTTP 413。真实 Google API 的限额执行行为仍未验证。请求超限并在本地被拒发时，UI 复用既有的 `paintings.generate_failed` 文案。
