# Agent Note: 通过 accounts-portal 登录 Cherry Cloud

Status: implemented

[English](2026-12-09-cherry-cloud-accounts-portal-sign-in.md) | 中文

## 问题

桌面端登录时，先在打开浏览器之前选定一个地区，在该地区的 Cloud API 上创建桌面授权，再让浏览器在 Cloud 自己的页面上登录。用户无法在登录页上更换地区；而 accounts-portal 已通过 `@cherryinternal/accounts-portal` 提供 Cherry 账号登录和地区选择，桌面端却另外维护着自己的地区查询和登录协议。

## 决定

- **地区查询。** `portalSignIn.ts` 每次登录创建一个 `createCherryAccount` 登录实例，客户端类型为 `community_desktop`。SDK 向 Config Service 查询登录配置：默认使用官方服务，设置了 `MAIN_VITE_CHERRY_CONFIG_ORIGIN` 时使用该服务。Config Service 无法连接、拒绝请求或没有为该应用配置地区时，本次登录以「登录服务不可用」结束。
- **地区切换。** Config Service 给出另一个地区时，托管登录页会提供在该地区继续登录的选项；桌面端不替用户选择。桌面端不强制重新登录：浏览器已在 accounts-portal 登录时，用户只需确认账号或切换账号；没有这一步点击，桌面端登录不会自动完成。
- **loopback 回调。** 登记的回调地址必须是 `http://127.0.0.1/cloud-auth/callback`；桌面端填入自己 loopback 接收端的端口，其他登记一律拒绝。SDK 校验 OIDC state，属于另一次登录的回调不会影响当前仍在进行的登录。浏览器有十分钟时间完成登录。
- **换取会话。** 回调完成后，桌面端读取所登录地区的 Cloud API origin，只把身份令牌发送给受信任的 origin：官方 origin、`MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS` 中的 origin，或在设置了 `MAIN_VITE_CHERRY_CLOUD_API_ORIGIN` 时与之完全相同的 origin。`enterCloud` 把令牌连同设备公钥、机器码、平台和客户端版本发送到 `POST /accounts-portal/v1/enter`。响应中的 token set 和账号快照与原先的换票结果相同，因此会话存储、刷新和设备签名都不变。身份令牌只在本次登录期间保存在内存中，换取会话后即丢弃。
- **超时。** SDK 经由桌面端发出的每个请求都有 30 秒上限，同时仍响应 SDK 自己的取消；Config Service 查询保留 SDK 更短的时限。
- **完成页。** loopback 接收端把浏览器重定向到所登录地区 Cloud origin 上的 `/login/complete`；地区确定之前使用设备所在地区的 origin。登录成功时在 fragment 中附加 `profile=<account ID>`，让页面可以打开账户中心；失败和无效结果不带 profile。回到桌面端的 deeplink 行为不变，见[回到客户端的笔记](../../archived/feature/2026-12-01-cherry-cloud-login-return-deeplink.md)。
- **账户中心。** 账户页打开会话 origin 上的 `/account/login?profile=<account ID>&return_to=/account/plans`。通过 accounts-portal 登录后浏览器没有 Cloud 网页会话，因此由 Cloud 经 accounts-portal 进入账户中心。
- **构建变量。** `MAIN_VITE_CHERRY_CONFIG_ORIGIN` 和 `MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS`（`cn=<origin>,global=<origin>`，两个地区都必须提供）是构建期的开发覆盖项；不设置时使用官方值。
- **移除。** 桌面授权客户端（`/api/v1/desktop/authorizations` 及其换票接口）、`DesktopRegionService.resolveLoginEdition`，以及它们使用的 PKCE 辅助函数。

## 备选方案

- **保留桌面授权，在 Cloud 的登录页上加地区切换。** 这会重复实现 accounts-portal 已经提供的地区选择。
- **持久保存 accounts-portal 登录，以便静默重新进入。** 这会把身份令牌留在磁盘上，而 Cloud 会话本身已能自行刷新。
- **校验换取会话的响应所返回的 origin。** 到那时身份令牌已经发送到了该 origin。
- **直接打开 `/account/plans`。** 通过 accounts-portal 登录后浏览器没有 Cloud 网页会话，Cloud 会要求用户再登录一次。

## 影响

- 登录依赖 Config Service、accounts-portal 和所在地区的 Cloud API。桌面端不提供备用登录配置，也不保留之前的 Config Service 应答，因此 Config Service 故障时无法登录，提示「登录服务不可用」。
- Cloud 的换取会话接口对已停用的账号返回 `400 AUTHORIZATION_INVALID`，因此桌面端显示的是通用的「登录未完成」通知（其中提到账号可能已被停用），而不是账号已停用的通知。
- 除 `CLIENT_UPGRADE_REQUIRED`、`AUTHORIZATION_INVALID` 和服务端错误以外，换取会话时的其他拒绝都按普通失败结束登录，没有专门的提示。
- 换取会话期间取消登录，不会中止已经发出的请求；它迟到的结果会被丢弃，不会安装会话。
- 设置了 `MAIN_VITE_CHERRY_CLOUD_API_ORIGIN` 时只信任该 origin，因此开发构建还需要用 `MAIN_VITE_CHERRY_CONFIG_ORIGIN` 指向一个会给出该 origin 的 Config Service。`MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS` 格式错误时，主进程在启动时即失败。
- 已保存的会话格式不变，升级后原有登录仍然有效。
- 两个地区的 Cloud 网页都必须在 `/login/complete` 和 `/account/login` 上接受 `profile`。

## 验证

- AC1 — `pnpm exec vitest run src/main/services/cherryCloud/__tests__/portalSignIn.test.ts`：只接受 loopback IP 字面量和回调路径作为登记的回调地址，填入登录端口；每个请求都有 30 秒上限，并且仍可被取消。
- AC2 — `pnpm exec vitest run src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`：登录进入浏览器返回的地区；在发送身份令牌之前拒绝不受信任的地区；收到属于另一次登录的回调后当前登录保持进行中；Config Service 和 Cloud 的拒绝映射到已有的登录结果。
- AC3 — `pnpm exec vitest run src/main/services/cherryCloud/__tests__/CherryCloudLoopbackCallback.test.ts`：完成页跟随所登录的地区，只在登录成功后携带 `profile`。
- AC4 — `pnpm exec vitest run src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`：账户页为当前账号打开 `/account/login?profile=<account ID>&return_to=/account/plans`。
- AC5 — `pnpm exec vitest run src/main/services/cherryCloud/__tests__/cloudOrigin.test.ts`：`MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS` 替换受信任的 origin，并且必须包含两个地区。
