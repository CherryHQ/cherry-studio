# Agent Note: CherryIN top-up pre-flight with custom amounts and CNY clarity

Status: implemented

English | [中文](2026-12-17-cherryin-topup-currency.zh.md)

## Problem

Top Up opened `open.cherryin.ai/console/topup` immediately, so users could not enter a custom amount or see the CNY total and credit conversion before leaving Cherry Studio (#20246). Receipts showing a bare credit number next to a CNY payment amount made the settlement semantics impossible to determine for reimbursement.

## Decision

The CherryIN card now opens an in-app pre-flight dialog (`CherryInTopupDialog`) instead of opening the browser directly. The main process fetches only CherryIN's published per-credit unit prices from public `/api/status` (`price` for online payment, `stripe_unit_price` for Stripe) and offers those two channels in CNY; the dialog derives whole credits from the entered pay amount and shows the estimated charge (credits × published unit price) as a labeled estimate. Stripe settles in CNY on CherryIN like online payment: the web page formats the Stripe amount result with the same CNY formatter, and the published `stripe_unit_price` equals the CNY `price`; upstream checkout charges via an operator-configured Stripe Price ID, so the settlement currency is never inferred as USD from the method name. Users enter the amount they pay (a decimal comma is parsed as a decimal separator, never stripped); the credit amount derives from the published unit price as whole credits only, because checkout binds an integer amount. The dialog never calls CherryIN's dashboard amount endpoints (`/api/user/topup/info`, `/api/user/amount`, `/api/user/stripe/amount`): those routes sit behind upstream `UserAuth` (dashboard session, or the per-user management `access_token` plus a matching `New-Api-User` header), which the OAuth bearer token held by Studio cannot satisfy — it is only accepted by the `/api/v1/oauth/*` resource endpoints, which expose no top-up routes — so a server quote through them can never succeed for a signed-in Studio user. When no published price is usable or options cannot load, the dialog degrades to the continue-to-top-up-page fallback instead of blocking payment, and an unavailable currency explains the limitation with a one-click switch to the available currency. Confirming is the single doorway to the existing external top-up page, and the window-focus balance refresh on return is unchanged. Mainland VAT invoicing is excluded: settlement is by an overseas entity, so that part is a CherryIN service decision, not an app change.

## Alternatives considered

Quoting through the dashboard amount endpoints was rejected after the auth contract check above: the OAuth session cannot authenticate to them, so the pre-flight would always fail in production. Computing the total client-side from `/api/status` prices alone and presenting it as exact was also rejected — the estimate is labeled as such because channel minimums or promotions applied at checkout can make the final charge differ; the CherryIN payment page remains where the exact charge is confirmed. A full in-app checkout was rejected for payment scope and because the issue keeps the external-browser return flow. Deep-linking the amount into the web page was rejected after bundle inspection showed the top-up page reads no amount parameter (only `show_history`), so the web page still asks the user to re-enter amount and method; the dialog therefore labels itself a pre-flight review and notes that the final charge is confirmed on the CherryIN page.

## Consequences

The estimate shows only the published-unit-price total charge; there is no fee, tax, discount, or channel-minimum breakdown available to an OAuth client, and a channel whose published price is missing is simply not offered. Changing server pricing needs no app release — the dialog renders whatever `/api/status` publishes. If CherryIN later exposes top-up options/quotes under the OAuth resource namespace (`/api/v1/oauth/*`), the estimate can be replaced with a server quote without changing the dialog's entry semantics.

## Verification

Focused main and renderer suites pass (OAuth service, IPC handler, OAuth card, and top-up dialog suites), plus `types-node`, `types-web`, lint, and i18n catalog checks.

- AC1 — `CherryInTopupDialog.test.tsx` derives $10.00 credit from a custom ¥67.80 payment (including via decimal-comma input), floors ¥71.19 to 10 whole credits with a ¥67.80 estimate, and `CherryInOAuthService.test.ts` builds both CNY channels from the public status prices while never calling an authenticated endpoint.
- AC2 — The dialog renders the estimated total charge, settlement currency (CNY), credit, channel, and conversion basis from the published unit price, keeps confirm disabled until a whole credit is affordable, and labels the figure an estimate with the final charge confirmed on the CherryIN page. A server-quoted exact total is not obtainable over OAuth (see Decision), so a live quote-versus-checkout comparison needs either a CherryIN OAuth top-up endpoint or a funded dashboard session.
- AC3 — `CherryInTopupDialog.test.tsx` covered unavailable USD with a CNY switch, options-load failure, unrecognized methods, missing or non-positive unit prices, and sub-credit amounts with a continue-to-top-up-page fallback or a below-minimum explanation.
- AC4 — `CherryInOauth.test.tsx` refreshed the balance exactly once on window focus after a dialog-confirmed top-up, and double clicks on either the confirm or the fallback-continue button in `CherryInTopupDialog.test.tsx` fired the external open only once.
