# Agent Note：CherryIN 充值预确认、自定义金额与人民币金额清晰度

Status: implemented

[English](2026-12-17-cherryin-topup-currency.md) | 中文

## Problem

点击“充值”会立即打开 `open.cherryin.ai/console/topup` 外部页面，用户无法在离开 Cherry Studio 前输入自定义金额，也无法看到人民币总收费与额度换算（#20246）。回执上裸露的额度数字与人民币付款金额并排出现，使结算语义无法判断，影响报销。

## Decision

CherryIN 卡片现打开应用内充值预确认对话框（`CherryInTopupDialog`），不再直接打开浏览器。主进程仅从公开的 `/api/status` 获取 CherryIN 公布的每额度单价（在线支付为 `price`，Stripe 为 `stripe_unit_price`），并以人民币提供这两个通道；对话框根据输入的付款金额推导整数额度，并以明确标注的预估值展示收费（额度 × 公布单价）。Stripe 在 CherryIN 与在线支付相同以 CNY 结算：网页以同一 CNY 格式化器显示 Stripe 金额结果，且公布的 `stripe_unit_price` 与 CNY 的 `price` 相同；上游结账通过运营方配置的 Stripe Price ID 收费，其币种不由方式名称推断为 USD。用户输入自己要支付的金额（小数逗号按小数分隔符解析，绝不剥离），额度按公布单价推导为整数额度（结账绑定整数金额）。对话框从不调用 CherryIN 的仪表盘金额端点（`/api/user/topup/info`、`/api/user/amount`、`/api/user/stripe/amount`）：这些路由位于上游 `UserAuth` 之后（需要仪表盘会话，或用户管理 `access_token` 加匹配的 `New-Api-User` 头），而 Studio 持有的 OAuth bearer 令牌无法满足——它仅被 `/api/v1/oauth/*` 资源端点接受，而这些端点没有充值路由——因此通过这些端点进行服务端报价对已登录的 Studio 用户永远无法成功。当没有可用的公布单价或选项加载失败时，对话框降级为“继续前往充值页面”，不会阻断付款；币种不可用时说明限制并提供一键切换至可用币种。确认按钮是进入既有外部充值页面的唯一入口，返回窗口时刷新余额的行为不变。中国大陆增值税发票不在本次范围内：结算由境外实体处理，属于 CherryIN 服务层决策，不是应用层变更。

## Alternatives considered

通过仪表盘金额端点报价被拒绝，原因见上文的鉴权契约核查：OAuth 会话无法对这些端点完成鉴权，预确认在生产环境中必然失败。仅用 `/api/status` 价格在客户端计算总收费并将其呈现为精确金额也被拒绝——该预估明确标注为预估，因为结账时的通道最低金额或促销活动可能使最终收费不同；精确收费仍以 CherryIN 付款页面为准。完整的应用内结账因支付范围过大且与本议题保留外部浏览器返回流程的要求冲突而被拒绝。把金额通过深链传给网页在检查前端 bundle 后被拒绝：充值页不读取金额参数（仅读取 `show_history`），因此网页仍需用户重新输入金额与方式；对话框据此定位为预确认审阅，并提示最终收费以 CherryIN 页面为准。

## Consequences

预估仅展示按公布单价计算的总收费；OAuth 客户端无法获得手续费、税费、折扣或通道最低金额的明细，公布单价缺失的通道则不会被提供。服务端价格变化无需发版应用即可在对话框反映；若 CherryIN 日后在 OAuth 资源命名空间（`/api/v1/oauth/*`）下提供充值选项或报价，可在不改变对话框输入语义的前提下以服务端报价替换预估。

## Verification

聚焦的主进程与渲染进程测试套件通过（OAuth 服务、IPC 处理器、OAuth 卡片与充值对话框套件），且 `types-node`、`types-web`、lint 与 i18n 目录检查通过。

- AC1 — `CherryInTopupDialog.test.tsx` 从自定义 ¥67.80 付款推导出 $10.00 额度（含小数逗号输入），将 ¥71.19 向下取整为 10 个整额度并预估 ¥67.80；`CherryInOAuthService.test.ts` 仅根据公开状态价格构建两个 CNY 通道，且从不调用任何鉴权端点。
- AC2 — 对话框根据公布单价展示预估总收费、结算币种（CNY）、额度、通道与换算依据，在买不起一整额度之前保持确认按钮禁用，并将该金额标注为预估、最终收费以 CherryIN 页面为准。服务端精确报价无法通过 OAuth 获得（见 Decision），真机报价与结账比对需要 CherryIN 提供 OAuth 充值端点或一个已充值的仪表盘会话。
- AC3 — `CherryInTopupDialog.test.tsx` 覆盖 USD 不可用时切换 CNY，以及选项加载失败、无可识别方式、单价缺失或非正、不足一额度金额时继续前往充值页面的 fallback 或低于最低金额的说明。
- AC4 — `CherryInOauth.test.tsx` 在对话框确认充值后回到窗口时恰好刷新一次余额，`CherryInTopupDialog.test.tsx` 中双击确认按钮或 fallback 继续按钮均仅打开一次外部页面。
