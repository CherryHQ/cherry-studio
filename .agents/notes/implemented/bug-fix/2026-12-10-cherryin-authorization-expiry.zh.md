# Agent Note：CherryIN 账户授权过期

Status: implemented

[English](2026-12-10-cherryin-authorization-expiry.md) | 中文

## Problem

设置页发现已保存的令牌后，CherryIN 余额请求仍可能发现账户 OAuth 会话已过期。IPC 边界丢弃了错误类型，导致账户卡片缺少重新授权操作。已有模型 API 密钥有独立的生命周期。问题见 #26849。

## Decision

余额处理器将 OAuth 运行时的需要授权错误映射为共享 IPC 错误码。卡片显示授权过期状态，提供已有的授权操作，并在有已保存的 API 密钥时提示这些密钥仍保留在配置中。

## Alternatives considered

- 从余额请求的错误文案推断过期，会让翻译措辞和普通请求失败成为授权契约的一部分。
- 根据是否存在已保存的 API 密钥推断过期，会将手动配置密钥的用户标为曾经授权。

## Consequences

设置页可以区分余额加载过程中确认的授权过期与余额请求失败。过期只影响账户卡片。重新授权并成功加载余额后恢复账户视图。没有保存令牌时，新打开的页面显示未登录状态。

## Verification

- Regression — CherryIN 余额处理器和设置卡片的测试复现了错误类型丢失，并验证了有现存 API 密钥时的重新授权流程。
