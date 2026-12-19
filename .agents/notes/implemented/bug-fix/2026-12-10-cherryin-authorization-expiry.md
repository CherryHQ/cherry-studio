# Agent Note: CherryIN account authorization expiry

Status: implemented

English | [中文](2026-12-10-cherryin-authorization-expiry.zh.md)

## Problem

The CherryIN balance request can discover that the account's OAuth session has expired after the settings page has found a stored token. The IPC boundary discarded the error type, leaving the account card without a reauthorization action. Existing model API keys have a separate lifecycle. Reported in #26849.

## Decision

The balance handler maps the OAuth runtime's authentication-required error to the shared IPC code. The card presents an expired-authorization state with its existing authorization action and indicates when saved API keys remain configured.

## Alternatives considered

- Inferring expiry from balance error text would make translated wording and ordinary request failures part of the authorization contract.
- Deriving expiry from the presence of saved API keys would label users who configured manual keys as previously authorized.

## Consequences

The page can distinguish a confirmed expiry during balance loading from a failed balance request. Expiry changes the account card only. A successful authorization and balance fetch restore the account view. A fresh page with no stored token displays signed-out status.

## Verification

- Regression — tests for the CherryIN balance handler and settings card reproduce the lost error type and verify the reauthorization path with existing API keys.
