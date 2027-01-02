# Agent Note: 浏览器打不开时保留浏览器登录

Status: implemented

[English](2026-12-28-sign-in-browser-fallback.md) | 中文

## Problem

Cherry 账号、CherryIN、Codex 和 Grok 都通过系统浏览器登录。系统没有默认浏览器时，打开浏览器会失败。原先登录随即被拆掉，用户只看到「登录失败，请重试。」，拿不到可以在别处打开的链接，重试也不可能成功。

## Decision

打开浏览器改为尽力而为。打开失败后登录继续等待本机回调，直到完成、取消或过期。`CherryCloudService` 在 `authorizing` 状态上用 `browserOpenFailed: true` 报告失败。`OAuthRuntimeService` 向所有为这次登录登记过请求的窗口发送 `oauth.sign_in.browser_open_failed`，之后才登记的窗口会收到补发。

登录链接不离开主进程。窗口请求主进程把链接写入剪贴板，或再次打开浏览器（`cherry_cloud.login.copy_link`、`cherry_cloud.login.reopen_browser`、`oauth.sign_in.copy_link`、`oauth.sign_in.reopen_browser`）。OAuth 的两个路由只处理调用窗口自己登记过的请求 ID。登录不在等待时，所有路由都返回 `inactive`。

四条登录流程共用一个渲染层组件 `BrowserSignInFallback`。登录等待期间它一直显示「浏览器没有打开？」；一旦打开失败，它直接说明原因并展示两个操作。Cherry 账号登录从没有登录面板的入口发起时，失败原因和同样的两个操作由顶部提示给出。

## Alternatives considered

把链接显示在窗口里可以让用户手动选中，但一次性的授权链接会进入渲染层状态、DOM 快照和日志。由主进程复制可以把它留在一个进程内。

只在报告失败后才显示兜底入口，会漏掉不报错的失败，例如处理程序损坏却正常退出。因此入口在整个等待期间都保留。

设备码流程不依赖本机浏览器，但这四个授权服务都没有向本客户端提供。

## Consequences

浏览器始终打不开的登录，现在会持续到用户取消或超时，不再立刻失败。把原先的立即失败当作失败信号的调用方，需要改读 `browserOpenFailed` 或该事件。

复制出的链接只能在同一台电脑的浏览器里完成登录，因为回调地址是本机回环地址。界面文案对此有说明。

授权链接会留在剪贴板里，直到用户复制别的内容。链接只能使用一次，并与主进程持有的 PKCE verifier 或门户 state 绑定。

## Verification

- Regression — `pnpm test:main src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`：Cherry 账号登录在浏览器打不开时保持 `authorizing` 并带 `browserOpenFailed`，之后的回调仍能登录，过期和取消照常结束，链接只在等待期间可复制或重新打开。
- Regression — `pnpm test:main src/main/services/oauth/runtime/__tests__/OAuthRuntimeService.test.ts src/main/services/oauth/runtime/__tests__/OAuthRuntimeService.integration.test.ts`：服务商登录在浏览器打开失败后继续，通知正在观察和之后加入的窗口，拒绝其他窗口的请求 ID，并通过真实回调服务完成登录。
- Regression — `pnpm test:renderer src/renderer/components/__tests__/BrowserSignInFallback.test.tsx src/renderer/windows/main/hooks/__tests__/useCherryCloudBrowserOpenFailedNotice.test.tsx`：登录等待期间入口可用，失败态直接展示两个操作，顶部提示只在没有登录面板时出现。
- Regression — `pnpm test:renderer src/renderer/pages/settings/__tests__/SubscriptionSettings.test.tsx src/renderer/pages/settings/ProviderSettings/ProviderSpecific/__tests__/LoginOauthPanel.test.tsx src/renderer/pages/settings/ProviderSettings/__tests__/CherryInOauth.test.tsx src/renderer/windows/main/onboarding/__tests__/OnboardingPage.test.tsx src/renderer/components/__tests__/UserAccountPanel.test.tsx`：每个登录入口在等待期间都提供链接，并指向自己发起的请求。
