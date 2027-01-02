---
'@cherrystudio/plugin-vcs': patch
---

<!--LANG:en-->
Consolidate Git CLI queries through a per-repository `RepoEngine` scheduler, pure-Node `.git` discovery, single-pass `porcelain=v2` status snapshots, and cached config/ref projections.
<!--LANG:zh-CN-->
通过按仓库组织的 `RepoEngine` 并发调度器、纯 Node `.git` 发现、单趟 `porcelain=v2` 状态快照及缓存的配置与引用投影合并 Git CLI 查询，降低多 worktree 场景下的磁盘与进程开销。
<!--LANG:END-->
