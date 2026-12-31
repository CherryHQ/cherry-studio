---
'@cherrystudio/plugin-github': patch
---

<!--LANG:en-->
Migrate the GitHub review summary Worker to placement-agnostic `workers.protocol = 2` (`viewId: "pr-review-list"`), decouple the stable `github-pr-summary` contribution ID, and require host SDK `^1.2.0` so earlier desktop builds stay on compatible releases.
<!--LANG:zh-CN-->
将 GitHub 评审摘要 Worker 迁移至与槽位解耦的 `workers.protocol = 2`（`viewId: "pr-review-list"`），解耦稳定的 `github-pr-summary` 贡献 ID，并声明要求宿主 SDK `^1.2.0` 以确保旧版桌面端停留在兼容版本。
<!--LANG:END-->
