---
'@cherrystudio/plugin-vcs': patch
---

<!--LANG:en-->
Isolate per-turn snapshots and Turn Git Checkpoints inside a plugin-private shadow bare repository with warm persistent shadow indexes, eliminating user `.git/objects` pollution and reducing per-turn CLI spawns.
<!--LANG:zh-CN-->
将按轮快照与 Turn Git Checkpoint 隔离至插件私有影子裸仓库并配合持久热影子索引，消除对用户 `.git/objects` 的污染并大幅减少每轮 Git CLI 调用次数。
<!--LANG:END-->
