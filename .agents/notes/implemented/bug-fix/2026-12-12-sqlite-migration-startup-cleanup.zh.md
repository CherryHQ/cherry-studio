# Agent Note: SQLite 迁移启动失败后的清理

Status: implemented

[English](2026-12-12-sqlite-migration-startup-cleanup.md) | 中文

## 问题

DbService 先打开 SQLite，再执行迁移。迁移失败会中止服务初始化，此时连接可能仍处于打开状态。打包后的应用启动时需要迁移 SQL 和 Drizzle 日志索引。

## 决策

初始化失败时关闭 SQLite 连接并抛出原始错误。通过共用运行时资源打包所有迁移 SQL 文件和日志索引。

## 备选方案

- 依赖正常关闭流程释放连接。初始化失败可能在服务正常清理前就结束启动。

## 后果

迁移资源缺失时，启动仍会失败。错误传递给调用方之前会释放数据库句柄。Drizzle 模式快照继续保存在源码中，用于生成迁移。

## 验证

- Regression — `Application.bootstrap.test.ts` 使用已有内容的 SQLite 数据库和缺失的迁移日志索引启动 DbService。错误向上传递，同时连接关闭。原实现运行同一测试时，连接仍处于打开状态。
