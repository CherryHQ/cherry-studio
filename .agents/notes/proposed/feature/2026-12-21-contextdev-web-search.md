# Agent Note: Optional Context.dev search and page retrieval

Status: proposed

English | [中文](2026-12-21-contextdev-web-search.zh.md)

## Problem

A user who already relies on Context.dev for web research can select other providers in Cherry Studio, but cannot send keyword searches and chosen public pages directly to Context.dev. Each service receives different data. Users should decide separately who sees their query and who reads a selected URL.

## Proposal

Add an opt-in Desktop provider with independent `searchKeywords` and `fetchUrls` settings and an optional key. Keep existing defaults. Route protocol handling through the web search package and reuse the host transport for cancellation and timeouts. Search returns snippets. Fetch requests Markdown only for an explicitly selected public URL. Explain which inputs leave the device and when credits may apply.

## Alternatives considered

Existing Exa MCP and Firecrawl remain useful for users without a provider preference. A separate MCP server adds deployment work for people who want to use Context.dev directly. Fetching every result would disclose more URLs and could consume additional credits.

## Acceptance criteria

- AC1 — Existing profiles keep their selections. A user can enable either capability independently and clear a saved key. (verification: renderer)
- AC2 — Anonymous web searches return at most ten results. With a key the configured limit applies up to 100. Neither mode fetches the returned pages automatically. (verification: unit)
- AC3 — Fetching a public URL yields Markdown with a source link. Blank content and malformed responses surface as errors. (verification: unit)
- AC4 — Cancellation stops the request. A rate limit or authentication error reveals no credentials and triggers no silent retry through another mode. (verification: unit)
- AC5 — A user can follow a documented example to search for public documentation and read one selected result. Capture the settings before and after the change. (verification: Electron)

## Risks

Queries and URLs may contain private data. Keep activation explicit and warn users to avoid sensitive inputs. Never put credentials in URLs or diagnostics. Preserve local path filters when a remote filter accepts whole domains only.
