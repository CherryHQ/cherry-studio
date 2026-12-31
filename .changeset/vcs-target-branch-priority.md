---
'@cherrystudio/plugin-vcs': patch
---

<!--LANG:en-->
Prioritize the worktree base branch and the remote default branch (`origin/<default>`) when resolving the default comparison target, falling back to the local default branch only when it is strictly ahead of origin or offline. Allow external plugins to provide a non-manual target branch hint without overriding manual selections.
<!--LANG:zh-CN-->
默认对比目标分支优先使用工作树切出基准分支和远端默认分支（`origin/<default>`），仅在离线或本地默认分支严格领先远端时回退到本地默认分支；同时支持外部插件提供非手动目标分支提示，且不覆盖用户手动选择。
<!--LANG:END-->
