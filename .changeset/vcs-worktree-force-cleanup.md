---
'@cherrystudio/plugin-vcs': patch
---

<!--LANG:en-->
Propagate cancellation signals during Git worktree release, cache repository target resolution, skip redundant ancestry scans when forced branch deletion is requested, and add ownership-verified fallback removal when `git worktree remove --force --force` fails or times out while preserving the `when-safe` branch-deletion default.
<!--LANG:zh-CN-->
在 Git worktree 释放流程中透传取消信号、复用仓库目标解析、在显式强制删分支时跳过冗余祖先扫描，并在 `git worktree remove --force --force` 失败或超时时增加经过归属校验的兜底清理，同时保持 `when-safe` 默认不误删未合并分支。
<!--LANG:END-->
