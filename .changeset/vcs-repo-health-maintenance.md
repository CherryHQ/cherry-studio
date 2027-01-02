---
'@cherrystudio/plugin-vcs': patch
---

<!--LANG:en-->
Add non-destructive Git repository index health maintenance (`multi-pack-index`, `commit-graph`, policy-gated `incremental-repack`), expose its setting in Git plugin preferences, and enable `index.version=4` + `untrackedCache` on newly created managed worktrees.
<!--LANG:zh-CN-->
新增无损 Git 仓库索引健康维护（`multi-pack-index`、`commit-graph` 及策略门控的 `incremental-repack`），在 Git 插件设置中暴露维护策略选项，并为新建托管工作树默认启用 `index.version=4` 与 `untrackedCache`。
<!--LANG:END-->
