---
'@cherrystudio/plugin-vcs': patch
---

<!--LANG:en-->
Add single-layer `.git` metadata watching (`CheckoutMetadataWatcher`) with repository-scoped invalidation, engine-lifetime watcher cleanup, and bounded `EMFILE` backoff so external Git operations refresh promptly without idle polling.
<!--LANG:zh-CN-->
新增单层 `.git` 元数据监听（`CheckoutMetadataWatcher`），支持按仓库隔离的精准失效、随引擎淘汰自动释放句柄及 `EMFILE` 有界退避，使外部 Git 操作即时刷新且避免空闲轮询。
<!--LANG:END-->
