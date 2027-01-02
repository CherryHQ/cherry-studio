# Agent Note：内嵌网页重新获焦时恢复系统输入法的输入目标

Status: implemented

[English](2026-12-27-webview-ime-recovery.md) | 中文

## 问题

在 Chromium 156 中，内嵌网页仍保留活动编辑框时，系统输入法可能丢失输入目标。从地址栏切回后，网页报告已获焦，也能接收字母，但 macOS 第一响应者的输入上下文可能为空。参见 [#26044](https://github.com/CherryHQ/cherry-studio/issues/26044)。

## 决策

在使用 Chromium 156 的 macOS 和 Windows 上，内嵌网页的预加载脚本在窗口获焦后等待两个动画帧。只有同一个可编辑的多行文本框或富文本编辑器仍持有焦点时，脚本才刷新焦点。重新聚焦时短暂更改 `autocapitalize`，避免缓存的输入状态阻止系统收到更新。如果网页未改动临时值，脚本会恢复原属性，并尽可能保留选区。

## 考虑过的替代方案

仅让内嵌网页获焦，系统输入上下文仍可能为空。第一帧就刷新焦点，首次点击时仍偶尔失败。升级运行时会影响整个应用。引入 Chromium 的[焦点同步](https://github.com/chromium/chromium/commit/0250f193913e72321c05bf5d1a3dfff2c11b2161)和[输入状态通知](https://github.com/chromium/chromium/commit/d4c27064387fc94d3c1aca208feb97a538af5f83)修复后，应停用此兼容处理并重新验证。

## 影响

网页脚本可能观察到额外的失焦和获焦事件。窗口失焦或开始组词会取消待执行的恢复操作。若网页的失焦处理函数把焦点移到其他控件，脚本会尊重这一选择。其他 Chromium 版本沿用原生处理逻辑。

## 验证

- 回归验证 — `src/preload/__tests__/webviewIme.test.ts` 覆盖平台和版本限制、选区、焦点变化及组词。在 macOS 小程序内嵌网页中使用本地测试框，从地址栏切回后输入 `nihao` 并按空格，两个编辑框均得到 `你好`。Windows 原生输入仍待验证。
