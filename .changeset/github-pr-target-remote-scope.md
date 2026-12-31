---
'@cherrystudio/plugin-github': patch
---

<!--LANG:en-->
Restrict open pull request target branch hints to remotes pointing to the pull request's target repository so fork workspaces do not fall back to a same-named branch on `origin`.
<!--LANG:zh-CN-->
将打开中拉取请求的目标分支提示限制为指向目标仓库的远端，避免 fork 工作区在未拉取上游基准分支时误回退到 `origin` 同名分支。
<!--LANG:END-->
