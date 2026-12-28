# Agent Note: Cherry AI 登录后回到客户端

Status: implemented

[English](2026-12-01-cherry-cloud-login-return-deeplink.md) | 中文

## 问题

Cherry AI 登录会打开系统浏览器。loopback 回调完成换票后，浏览器停在网页的 `/login/complete` 页面。主进程虽然会调用 `showMainWindow()`，但操作系统通常仍把浏览器留在前台，用户只能停在网页上，自己去找客户端。

## 决定

- 网页 `/login/complete` 在 `desktop_result=success` 时打开 `cherrystudio://cherry-cloud/login-complete`，同时显示「打开 Cherry Studio」按钮。国内站和海外站各自决定何时上线，客户端对两个地区的处理完全相同。
- `ProtocolService` 为 `cherry-cloud` 单独加一个分支：`/login-complete` 只把主窗口拉到前台；其他路径直接丢弃；该 URL 不会广播给渲染进程。
- 该 URL 不携带任何凭据。授权换票仍然只走 loopback 回调。

## 备选方案

- **loopback 回调直接 303 跳转到 deeplink。** 网页端不用改，但浏览器会停在空白页，并弹出「打开 Cherry Studio?」确认框，用户看不到成功提示页。
- **用 deeplink 代替 loopback 回传 handoff code。** 已否决：自定义 scheme 可能被其他应用注册并截获 code，而且这与 CherryIN OAuth 在 #20280 中改用 loopback 的方向相反。

## 影响

网页触发 deeplink 之前，客户端改动不产生任何效果。旧版客户端不认识 `cherry-cloud` 这个 host，URL 会落到渲染进程广播分支，但其中不含凭据，并且 macOS 仍会激活应用。

## 验证

- Regression — `pnpm test:main src/main/services/protocol/__tests__/ProtocolService.test.ts`：`cherry-cloud/login-complete` 会把主窗口拉到前台且不广播给渲染进程；其他 `cherry-cloud` 路径既不显示窗口也不广播。
