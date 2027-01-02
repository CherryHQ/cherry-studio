# Agent Note: Optional Context.dev search and page retrieval

Status: proposed

English | [中文](2026-12-21-contextdev-web-search.zh.md)

## Problem

A user who already relies on Context.dev for web research can select other providers in Cherry Studio, but cannot send keyword searches and chosen public pages directly to Context.dev. Each service receives different data. Users should decide separately who sees their query and who reads a selected URL.

## Proposal

Let Desktop users choose Context.dev for `searchKeywords`, `fetchUrls`, or both. Both require the user’s own [Context.dev API key](https://www.context.dev/dashboard/api-keys). The [keyless guide](https://docs.context.dev/keyless.md) reserves anonymous access for evaluation and agent sessions. Before activation, explain that Context.dev receives the query or the selected public URL and that requests may consume credits.

Desktop owns credentials, settings and cancellation. The web search package uses the injected transport to request snippets for a search or Markdown for a page the user explicitly selects.

## Alternatives considered

Existing Exa MCP and Firecrawl remain useful for users without a provider preference. A separate MCP server adds deployment work for people who want to use Context.dev directly. Fetching every result would disclose more URLs and could consume additional credits.

## Acceptance criteria

- AC1 — Existing profiles keep their providers. Settings link to key creation and let users enable each capability separately only with a nonblank key. (verification: renderer)
- AC2 — Without a key, including after removal, both operations fail before cache access or network activity. Changing keys cannot expose prior results or let a stale response repopulate the cache. (verification: unit)
- AC3 — Search respects the configured limit up to 100, preserves local path filters and never fetches result pages automatically. An empty filtered result stays empty. (verification: unit)
- AC4 — A selected public page returns Markdown and a source link. Reject blank or malformed responses and exclude unsafe links after URL resolution, including credentials and local addresses such as `127.1`. (verification: unit)
- AC5 — Cancellation stops the request. Timeouts during connection or body reads remain distinguishable from cancellation and other network failures. (verification: unit)
- AC6 — Authentication failures and rate limits surface without retry or fallback. Credentials reach only the Context.dev API in the authorization header, never a redirect target, URL, error or log. (verification: unit)
- AC7 — Follow the documented Desktop example to search public documentation and open one result. Remove the key and repeat both actions. Verify zero additional requests and capture redacted settings before and after. (verification: Electron)

## Risks

Queries and URLs may contain private data. Warn against submitting sensitive inputs. Treat returned content as untrusted. Apply Desktop’s public URL policy before submission and when opening links. Do not forward credentials across redirects or load embedded resources automatically.
