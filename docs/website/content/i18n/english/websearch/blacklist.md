---
icon: ban
---
# Web Search Blacklist Configuration

Use the blacklist to keep specific sites out of web search results. Rules follow the format of [ublacklist](https://github.com/iorate/ublacklist).

Open **Settings → Built-in Tools → Web Search**, select **Configure** in the **Keyword search** row, then expand **Search result settings**. Enter one rule per line in the **Blacklist** box. Rules can be specified using: [Match Patterns](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Match_patterns) (e.g., `*://*.example.com/*`) or [Regular Expressions](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Regular_expressions) (e.g., `/example\.(net|org)/`).
