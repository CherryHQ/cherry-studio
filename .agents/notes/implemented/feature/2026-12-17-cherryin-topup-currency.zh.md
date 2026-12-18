# Agent Note：CherryIN 充值预确认、自定义金额与人民币金额清晰度

Status: implemented

[English](2026-12-17-cherryin-topup-currency.md) | 中文

## Problem

点击“充值”会立即打开 `open.cherryin.ai/console/topup` 外部页面，用户无法在离开 Cherry Studio 前输入自定义金额，也无法看到人民币总收费与额度换算（#20246）。回执上裸露的额度数字与人民币付款金额并排出现，使结算语义无法判断，影响报销。

## Decision

CherryIN 卡片现打开应用内充值预确认对话框（`CherryInTopupDialog`），不再直接打开浏览器。主进程获取服务端充值选项（`GET /api/user/topup/info`：支付方式、各方式最低金额、预设金额、折扣）及公开 `/api/status` 发布的单价，并通过服务端金额端点报价（人民币易支付方式走 `POST /api/user/amount`，Stripe 走 `POST /api/user/stripe/amount`），由服务端返回精确总收费。Stripe 在 CherryIN 与易支付相同以 CNY 结算：网页以同一 CNY 格式化器显示 Stripe 金额结果，且发布的 `stripe_unit_price` 与 CNY `price` 相同；上游结账通过运营方配置的 Stripe Price ID 收费，其币种不由方式名称推断为 USD。用户输入自己要支付的金额（小数逗号按小数分隔符解析，绝不剥离），额度按服务端单价推导为整数额度（结账绑定整数金额），总收费、额度、支付方式、换算依据与折扣均取自服务端报价。低于最低金额与方式不可用会以类型化原因在打开外部页面前返回；币种不可用时说明限制并提供一键切换至可用币种的 fallback。确认按钮是进入既有外部充值页面的唯一入口，返回窗口时刷新余额的行为不变。中国大陆增值税发票不在本次范围内：结算由境外实体处理，属于 CherryIN 服务层决策，不是应用层变更。

## Alternatives considered

仅用 `/api/status` 价格在客户端计算总收费被拒绝，因为展示金额可能与结账金额不一致。完整的应用内结账因支付范围过大且与本议题保留外部浏览器返回流程的要求冲突而被拒绝。把金额通过深链传给网页在检查前端 bundle 后被拒绝：充值页不读取金额参数（仅读取 `show_history`），因此网页仍需用户重新输入金额与方式；对话框据此定位为预确认审阅，并提示最终收费以 CherryIN 页面为准。

## Consequences

金额端点不提供独立的手续费或税费拆分，报价仅展示服务端返回的总收费。已列出但所属通道被禁用（`enable_online_topup` / `enable_stripe_topup` 为 false）的方式会被排除，与网页一致。若生产环境 OAuth bearer 令牌不被会话风格的 `/api/user/*` 端点接受——或预确认无法产生报价（无可识别方式、单价缺失、方式不可用）——对话框会降级为“继续前往充值页面”，不会阻断付款；报价与结账金额的真机核对仍待完成，因为开发环境没有可用测试账户。服务端价格、支付方式或最低金额变化无需发版应用即可在对话框反映；服务端未发布预设金额时使用与网页一致的默认预设。

## Verification

聚焦的主进程与渲染进程测试套件通过（主进程 21 项，覆盖 OAuth 服务与 IPC 处理器套件；渲染进程 23 项，覆盖 OAuth 卡片与对话框套件），且 `types-node`、`types-web`、lint 与 i18n 目录检查通过。

- AC1 — `CherryInTopupDialog.test.tsx` 将自定义 ¥67.80 付款报价为 $10.00 额度（含小数逗号输入），`CherryInOAuthService.test.ts` 在易支付与 Stripe 两条通道返回与名义乘积不同的服务端总额。
- AC2 — 对话框展示服务端 `totalCharge`、结算币种、额度与换算依据，且在无可用报价或报价不含总额时禁用确认按钮；报价与结账的真机比对仍需已充值测试账户。
- AC3 — `CherryInTopupDialog.test.tsx` 覆盖 USD 不可用时切换 CNY，以及选项加载失败、无可识别方式、单价缺失或非正、不足一额度金额、方式不可用报价时继续前往充值页面的 fallback 或低于最低金额的说明。
- AC4 — `CherryInOauth.test.tsx` 在对话框确认充值后回到窗口时恰好刷新一次余额，`CherryInTopupDialog.test.tsx` 中双击确认按钮或 fallback 继续按钮均仅打开一次外部页面。
