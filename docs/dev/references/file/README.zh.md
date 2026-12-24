---
description: FileManager、目录树、清理、监听与目录搜索现行参考文档入口
sources:
  - src/main/services/file
  - src/main/ipc/handlers/file.ts
  - src/shared/data/types/file.ts
---

# 文件参考

[English](README.md) | 中文

文件域涵盖持久化托管文件条目、基于文件系统的 IPC、实时目录树、后台清理以及旧版目录列表/搜索接口。建议先阅读模块架构文档了解归属权与传输层选型，再按需查阅细分实现契约文档。

## 不变量

- `INV-FILE-01` — 外部文件变更与按路径编辑必须拒绝任何与 Cherry Studio 托管存储根目录重叠的路径或符号链接目标，防止调用方直接破坏托管文件。（执行保障：`src/main/services/file/utils/__tests__/managedStorageGuard.test.ts`、`src/main/services/file/__tests__/FileEditService.test.ts`）
- `INV-FILE-02` — `FileEditService` 串行化针对同一目标的并发写入，并拒绝针对已重定向符号链接或已重新绑定条目租约的保存操作。（执行保障：`src/main/services/file/__tests__/FileEditService.test.ts`）
- `INV-FILE-03` — `FileObservationService` 在独立消费者之间共享原生监听作用域，在 open/activate 边界间重放失效事件、报告覆盖丢失，且仅在最后一个消费者释放后才关闭原生监听作用域。（执行保障：`src/main/services/file/__tests__/FileObservationService.test.ts`）
- `INV-FILE-04` — 未引用条目清理在等待在途写入完成后仅回收未引用的内部托管条目，始终保留被引用条目与用户自有的外部文件；`DirectoryTreeManager` 强制按 `treeId` 执行快照基线激活并限制待刷新的变更缓冲区上限。（执行保障：`src/main/services/file/internal/entry/__tests__/unreferencedCleanup.test.ts`、`src/main/services/file/tree/__tests__/DirectoryTreeManager.protocol.test.ts`）

| 文档 | 覆盖内容 |
|---|---|
| [文件模块架构](./architecture.md) | 归属权、现行共享类型、DataApi/IpcApi 划分、旧版 preload 接口与业务引用 |
| [FileManager 架构](./file-manager-architecture.md) | 存储、条目生命周期、原子写入、外部存活性、监听器、缓存与孤儿清扫 |
| [文件观测](./file-observation.md) | 原生作用域归属、独立文件订阅、失效与恢复 |
| [文件编辑会话](./file-editing.md) | 独立草稿归属、条件保存、重新校验与保留草稿恢复 |
| [目录树架构](./directory-tree.md) | 构建器/管理器归属、快照激活、变更流、渲染进程镜像与清理 |
| [文件条目清理](./file-entry-cleanup.md) | 基于策略的扫描机制，回收陈旧且未引用的自动条目 |
| [上传完整性](./upload-integrity.md) | 原生移动端 SHA-256 校验、完成验证、恢复与发布验收 |
| [目录列表模糊搜索](./fuzzy-search.md) | 旧版列表模式、基于 ripgrep 的模糊匹配、排序、排除规则与错误处理 |
