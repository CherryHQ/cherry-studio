# Agent Note: CherryIN top-up pre-flight with custom amounts and CNY clarity

Status: implemented

English | [中文](2026-12-17-cherryin-topup-currency.zh.md)

## Problem

Top Up opened `open.cherryin.ai/console/topup` immediately, so users could not enter a custom amount or see the CNY total and credit conversion before leaving Cherry Studio (#20246). Receipts showing a bare credit number next to a CNY payment amount made the settlement semantics impossible to determine for reimbursement.

## Decision

The CherryIN card now opens an in-app pre-flight dialog (`CherryInTopupDialog`) instead of opening the browser directly. The main process fetches server top-up options (`GET /api/user/topup/info`: pay methods, per-method minimums, presets, discounts) plus the published unit prices from public `/api/status`, and quotes through the server amount endpoints (`POST /api/user/amount` for CNY epay methods, `POST /api/user/stripe/amount` for Stripe), which return the exact total charge. Stripe settles in CNY on CherryIN like epay: the web page formats the Stripe amount result with the same CNY formatter, and the published `stripe_unit_price` equals the CNY `price`; upstream checkout charges via an operator-configured Stripe Price ID, so the settlement currency is never inferred as USD from the method name. Users enter the amount they pay (a decimal comma is parsed as a decimal separator, never stripped); the credit amount derives from the server unit price as whole credits only, because checkout binds an integer amount, and the final total, credit, method, conversion basis, and discount come from the server quote. Below-minimum and unavailable-method cases return typed unsupported reasons before any external page opens, and an unavailable currency explains the limitation with a one-click switch to the available currency. Confirming is the single doorway to the existing external top-up page, and the window-focus balance refresh on return is unchanged. Mainland VAT invoicing is excluded: settlement is by an overseas entity, so that part is a CherryIN service decision, not an app change.

## Alternatives considered

Computing the total client-side from `/api/status` prices alone was rejected because the displayed total could diverge from the checkout charge. A full in-app checkout was rejected for payment scope and because the issue keeps the external-browser return flow. Deep-linking the amount into the web page was rejected after bundle inspection showed the top-up page reads no amount parameter (only `show_history`), so the web page still asks the user to re-enter amount and method; the dialog therefore labels itself a pre-flight review and notes that the final charge is confirmed on the CherryIN page.

## Consequences

The amount endpoints expose no separate fee or tax breakdown, so the quote shows the server-returned total charge only. Methods listed for a disabled channel (`enable_online_topup` / `enable_stripe_topup` false) are excluded, as on the web page. If the production OAuth bearer token is not accepted by the session-style `/api/user/*` endpoints — or preflight otherwise cannot produce a quote (no recognized methods, missing unit prices, unavailable method) — the dialog degrades to the continue-to-top-up-page fallback instead of blocking payment; live-account verification of quote-versus-checkout totals is still pending because no test account was available in the development environment. Changing server pricing, methods, or minimums needs no app release — the dialog renders whatever the server reports, with web-mirrored default presets when none are published.

## Verification

Focused main and renderer suites pass (21 main tests across the OAuth service and IPC handler suites, 23 renderer tests across the OAuth card and dialog suites), plus `types-node`, `types-web`, lint, and i18n catalog checks.

- AC1 — `CherryInTopupDialog.test.tsx` quoted a custom ¥67.80 payment into $10.00 credit (including via decimal-comma input), and `CherryInOAuthService.test.ts` returned server totals that differ from the nominal multiplication for both the epay and Stripe channels.
- AC2 — The dialog renders the server `totalCharge`, settlement currency, credit, and conversion basis, and keeps confirm disabled until a supported quote with a total exists; a supported quote carrying no total stays unconfirmable. Live quote-versus-checkout comparison still needs a funded test account.
- AC3 — `CherryInTopupDialog.test.tsx` covered unavailable USD with a CNY switch, options-load failure, unrecognized methods, missing or non-positive unit prices, sub-credit amounts, and unavailable-method quotes with a continue-to-top-up-page fallback or a below-minimum explanation.
- AC4 — `CherryInOauth.test.tsx` refreshed the balance exactly once on window focus after a dialog-confirmed top-up, and double clicks on either the confirm or the fallback-continue button in `CherryInTopupDialog.test.tsx` fired the external open only once.
