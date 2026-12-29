# Agent Note: Retry blocked pricing currency changes explicitly

Status: implemented

English | [中文](2026-12-16-model-pricing-currency.zh.md)

## Problem

In #28040, a negative price in an unfinished tier blocked saving. The drawer still showed ¥ while the model retained USD.

## Decision

`ModelPricingFields` derives the selector and price units from the parent’s pricing. When validation blocks a change, the selector explains how to retry and the invalid field shows its own error.

## Alternatives considered

Remembering the requested currency for the next valid edit could save a price entered under $ as ¥.

## Consequences

Correcting a tier keeps the displayed currency. Users select the new currency again. Asynchronous save failures still follow the drawer’s existing retry behavior.

## Verification

- Regression — `EditModelDrawer.test.tsx`: Checks the displayed units, field errors after tier removal, and the USD and CNY updates before and after an explicit retry.
