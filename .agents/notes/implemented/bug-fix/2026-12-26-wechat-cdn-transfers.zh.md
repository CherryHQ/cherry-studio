# Agent Note: 微信媒体传输只访问可信 CDN 主机

Status: implemented

[English](2026-12-26-wechat-cdn-transfers.md) | 中文

## Problem

微信通过协议消息下发媒体地址和密钥。如果只检查第一个地址，重定向就可能把下载请求或加密后的上传内容发给其他主机。主密钥格式错误也可能导致备用密钥失效。

## Decision

只接受指向 `cdn.weixin.qq.com` 或其子域名且不含凭据的 HTTPS 完整地址。完整地址缺失或无效时，用 `upload_param` 或 `encrypt_query_param` 在固定的微信 CDN 地址上拼接请求。两种方式都不可用时停止传输。所有 CDN 请求都拒绝重定向。上传遇到重定向后，不用备用参数重试。

去掉首尾空白后，只有恰好含 32 位十六进制数字的 `aeskey` 才可用。否则尝试 `media.aes_key`。两者都无法提供 16 字节密钥时跳过下载。每次传输限时 60 秒，并取消读取未使用的响应体。

## Alternatives considered

完整地址无效时直接丢弃附件，会浪费有效的备用参数。自动跟随重定向会让未经检查的目标收到请求。

## Consequences

可信 CDN 主机之间的跳转也会失败。如需支持这类跳转，必须在重发请求前逐次验证新地址。

## Verification

- Regression — `WeChatProtocol.test.ts` 验证上传、图片下载和文件下载遇到 307 重定向时都不会访问第二台主机。
- Regression — `WeChatProtocol.test.ts` 验证地址和密钥回退、跳过无效请求、超时中止和取消读取响应体。
