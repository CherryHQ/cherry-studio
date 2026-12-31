# Agent Note: Keep WeChat media transfers on trusted CDN hosts

Status: implemented

English | [中文](2026-12-26-wechat-cdn-transfers.zh.md)

## Problem

WeChat supplies media URLs and keys in protocol messages. Checking only the first URL lets a redirect send a download request or replay an encrypted upload to another host. A malformed primary key can also hide a usable fallback key.

## Decision

Accept full HTTPS URLs without credentials on `cdn.weixin.qq.com` or its subdomains. If a full URL is missing or invalid, build a URL on the fixed WeChat CDN endpoint from `upload_param` or `encrypt_query_param`. Stop if neither source is usable. Reject redirects on every CDN request. Never retry a redirected upload with the fallback parameter.

Use `aeskey` only when it contains 32 hexadecimal digits after trimming. Otherwise try `media.aes_key`. Skip the download if neither yields a 16-byte key. Give each transfer 60 seconds and cancel unread response bodies.

## Alternatives considered

Rejecting the whole item on an invalid full URL would discard a valid fallback. Following redirects automatically would let an unchecked destination receive the request.

## Consequences

Even a redirect between trusted CDN hosts fails. Supporting it would require validating each new destination before sending the request again.

## Verification

- Regression — `WeChatProtocol.test.ts` checks that a 307 redirect never reaches the second host on upload, image download or file download.
- Regression — `WeChatProtocol.test.ts` checks URL and key fallback, skipped requests, timeout propagation and response cancellation.
