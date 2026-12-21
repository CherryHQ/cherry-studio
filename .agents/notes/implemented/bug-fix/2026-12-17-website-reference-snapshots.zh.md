# Agent Note: 以官网为来源同步参考数据快照

Status: implemented

[English](2026-12-17-website-reference-snapshots.md) | 中文

## Problem

桌面仓库合入一版生成的参考数据后，如果官网在两仓内容一致前发布新版，共享基线仍保留更早的快照。下一次同步会把两版生成结果识别为并发编辑，从而阻塞其他文档改动。

## Decision

模型榜单和模型资料目录下的中英文 Markdown 文件由官网生成器维护。同步时采用官网当前提交中的这些页面。其余路径继续通过共享基线进行 Git 三方合并。

## Alternatives considered

通过桌面仓库的普通 PR 手动对齐快照可以解除当前阻塞。官网下一次刷新仍可能在共享基线推进前再次引发冲突。

## Consequences

桌面仓库通过现有的同步 PR 审核流程接收最新快照。这些页面应通过官网生成器更新。只有两仓的映射内容一致后，检查点才会推进。

## Verification

- Regression — `scripts/websiteDocs/content.test.ts`: 检查中英文快照更新、新增和删除，并验证独立文档和资源得到保留。
