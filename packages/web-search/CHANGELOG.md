# @cherrystudio/web-search

## Unreleased

### Patch Changes

- Change the package license from AGPL-3.0-only to MIT and update the README license statement.

## 0.10.2

### Patch Changes

- [#31609](https://github.com/CherryHQ/cherry-studio/pull/31609) [`50ffaf3`](https://github.com/CherryHQ/cherry-studio/commit/50ffaf3278f472911fb67a23db556052d214a933) Thanks [@Finalitys](https://github.com/Finalitys)! - Report Exa MCP content-policy refusals with the `content_rejected` error code instead of the generic `provider_error`.

## 0.10.1

### Patch Changes

- [#30120](https://github.com/CherryHQ/cherry-studio/pull/30120) [`10c5a87`](https://github.com/CherryHQ/cherry-studio/commit/10c5a877ab56c4b38b66344b661af3a24a161100) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Avoid duplicating the API version in search and page fetch URLs when the configured host already ends with the provider's version path.

## 0.10.0

### Minor Changes

- [#30140](https://github.com/CherryHQ/cherry-studio/pull/30140) [`21e00a5`](https://github.com/CherryHQ/cherry-studio/commit/21e00a564112deed57bd54768f1cbddfffef670f) Thanks [@ilyazub](https://github.com/ilyazub)! - Add SerpApi web search provider protocol.

## 0.9.6

### Patch Changes

- [#29402](https://github.com/CherryHQ/cherry-studio/pull/29402) [`a0e61ff`](https://github.com/CherryHQ/cherry-studio/commit/a0e61ff9cf3aa8f57505e83318a672d90562978d) Thanks [@1lck](https://github.com/1lck)! - Apply configured result limits to Bocha responses and to usable Querit results after filtering missing or blank URLs.

## 0.9.5

### Patch Changes

- [#30069](https://github.com/CherryHQ/cherry-studio/pull/30069) [`dc5f716`](https://github.com/CherryHQ/cherry-studio/commit/dc5f716696f3acb12b65a4211ff7fb92f5b63628) Thanks [@404-Page-Found](https://github.com/404-Page-Found)! - Treat a keyless Exa MCP free-tier rate-limit rejection as a configuration error, so web search stops retrying and points the user at an API key instead of reporting a transient provider failure.

## 0.9.4

### Patch Changes

- [#30004](https://github.com/CherryHQ/cherry-studio/pull/30004) [`e7c828f`](https://github.com/CherryHQ/cherry-studio/commit/e7c828f60f1d676116f2872c8645237d7e5aaee2) Thanks [@1lck](https://github.com/1lck)! - Keep provider error text truncation from emitting half a surrogate pair.

## 0.9.3

### Patch Changes

- [#28896](https://github.com/CherryHQ/cherry-studio/pull/28896) [`895345e`](https://github.com/CherryHQ/cherry-studio/commit/895345ea4d6cec1e2fa146294bfb8dbc82b228df) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Reject malformed Querit status codes such as `"0xC8"` in search and page fetch responses. Both operations still accept `200` and `"200"` without optional metadata.

## 0.9.2

### Patch Changes

- [#28055](https://github.com/CherryHQ/cherry-studio/pull/28055) [`63c76c8`](https://github.com/CherryHQ/cherry-studio/commit/63c76c84aef7aed0be4e2b614dc453232521eab7) Thanks [@ericlelele](https://github.com/ericlelele)! - Allow Querit Search and Contents success responses to omit optional `error_msg` and `query_context` fields while strictly rejecting non-200 `error_code` payloads as provider errors even when auxiliary error fields are malformed.

## 0.9.1

### Patch Changes

- [#26138](https://github.com/CherryHQ/cherry-studio/pull/26138) [`a0da40c`](https://github.com/CherryHQ/cherry-studio/commit/a0da40cb78fb0e9f66091de236dcd0a721661662) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Preserve punctuation in Serply search queries.

## 0.9.0

### Minor Changes

- [#24791](https://github.com/CherryHQ/cherry-studio/pull/24791) [`2dc35a3`](https://github.com/CherryHQ/cherry-studio/commit/2dc35a385b4f9568a80b6c1897276719abe19dba) Thanks [@404-Page-Found](https://github.com/404-Page-Found)! - Add a `searchImages` capability with typed image results and a StepFun provider that implements it.

## 0.8.0

### Minor Changes

- [#21426](https://github.com/CherryHQ/cherry-studio/pull/21426) [`1350943`](https://github.com/CherryHQ/cherry-studio/commit/135094397393a867072f6f73520c91b950312171) Thanks [@Nolikzero](https://github.com/Nolikzero)! - Add the SerpKite keyword search provider.

### Patch Changes

- [#24234](https://github.com/CherryHQ/cherry-studio/pull/24234) [`2e65759`](https://github.com/CherryHQ/cherry-studio/commit/2e6575901a59e6edb5748a2df18713f48635f658) Thanks [@DeJeune](https://github.com/DeJeune)! - Standardize public libraries on MIT and include package-local license files.

## 0.7.0

### Minor Changes

- [#24181](https://github.com/CherryHQ/cherry-studio/pull/24181) [`5313170`](https://github.com/CherryHQ/cherry-studio/commit/53131700862e0b357530935cfcc1a9e83544f2fa) Thanks [@404-Page-Found](https://github.com/404-Page-Found)! - Add a portable StepFun keyword-search provider with host-owned transport and credentials.

## 0.6.0

### Minor Changes

- [#24077](https://github.com/CherryHQ/cherry-studio/pull/24077) [`082f62f`](https://github.com/CherryHQ/cherry-studio/commit/082f62f5913841c9f674b61479b8b6fe45b494fc) Thanks [@NatsUIJM](https://github.com/NatsUIJM)! - Add URL fetching to the Exa provider through the Contents API.

## 0.5.0

### Minor Changes

- [#21987](https://github.com/CherryHQ/cherry-studio/pull/21987) [`a65a51f`](https://github.com/CherryHQ/cherry-studio/commit/a65a51f848eb2bc8c89aa6403524b152071a0ed7) Thanks [@Chkhikvadze](https://github.com/Chkhikvadze)! - Add the Desearch web search provider for keyword search.

## 0.4.0

### Minor Changes

- [#22599](https://github.com/CherryHQ/cherry-studio/pull/22599) [`b8e6bca`](https://github.com/CherryHQ/cherry-studio/commit/b8e6bca0423b618819b8082204db0f4b6b798b70) Thanks [@sgan0420](https://github.com/sgan0420)! - Add the SearchApi provider for Google keyword search with bearer API key authentication.

## 0.3.1

### Patch Changes

- [#22793](https://github.com/CherryHQ/cherry-studio/pull/22793) [`1cd6601`](https://github.com/CherryHQ/cherry-studio/commit/1cd6601053084d2b50296a7cd929138657679b23) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Report attributable Querit page crawl failures as provider/page_fetch_failed, preserving request-error precedence and status-less content compatibility.

## 0.3.0

### Minor Changes

- [#22343](https://github.com/CherryHQ/cherry-studio/pull/22343) [`4844b32`](https://github.com/CherryHQ/cherry-studio/commit/4844b32d0aa306a75c82bfaa8d243325e7f1325e) Thanks [@WhiteZeek](https://github.com/WhiteZeek)! - Add the Tencent Yuanbao Search provider with service API key authentication, ranked search results, result-count and domain-exclusion parameters, and provider error handling.

### Patch Changes

- [#22102](https://github.com/CherryHQ/cherry-studio/pull/22102) [`c1eaadc`](https://github.com/CherryHQ/cherry-studio/commit/c1eaadc3e46cf193aeacca344625fcd0972cae65) Thanks [@cherry-coding](https://github.com/apps/cherry-coding)! - Set Crawl4AI Cloud as the default URL fetch endpoint while preserving self-hosted overrides.

## 0.2.0

### Minor Changes

- [#21909](https://github.com/CherryHQ/cherry-studio/pull/21909) [`5481762`](https://github.com/CherryHQ/cherry-studio/commit/54817627d326f0e23e967ae2aac71c74266f8ce5) Thanks [@angri450](https://github.com/angri450)! - Add the DeepSeek Search and Fetch provider, preserving complete Unicode characters when limiting search queries.

## 0.1.0

### Minor Changes

- [#21807](https://github.com/CherryHQ/cherry-studio/pull/21807) [`48d529d`](https://github.com/CherryHQ/cherry-studio/commit/48d529d3e05d46fe47ed7904b466d03923ec9f0e) Thanks [@zhangjiadi225](https://github.com/zhangjiadi225)! - Introduce portable web-search provider protocols, host-injected networking, structured errors, and optional URL filtering and content slicing. Preserve Desktop orchestration through host adapters and expose explicit per-provider entry points for Mobile consumers.
