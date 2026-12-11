# Agent Note: 随应用分发 xxHash WASI 回退包

Status: implemented

[English](2026-12-11-xxhash-wasi-fallback.md) | 中文

## 问题

[Issue #27181](https://github.com/CherryHQ/cherry-studio/issues/27181) 报告 AMD A8-3850 上的 Windows x64 xxHash 原生绑定初始化失败，导致应用无法启动。上游加载器已在原生绑定加载失败时尝试 WASI 绑定，但应用构建时没有安装该包。

## 决策

安装与加载器版本匹配的 WASI 包，并在打包阶段检查该包存在。加载器仍优先使用原生绑定。

## 备选方案

降低 Windows 绑定的 CPU 基线需要维护单独的原生产物。更换哈希算法会使已保存的哈希值无法比较。已发布的回退包沿用现有加载器和 API 处理原生加载失败。

## 影响

WASI 包及其运行时随应用分发。两个绑定都输出原有的 XXH3-64 格式，已持久化的哈希值仍可比较。

## 验证

- Regression — 两个打包测试文件共 35 项测试通过。xxHash 测试在子进程中注入原生加载异常，并用已知 XXH3-64 测试向量校验整段和分块输入的结果。
- Regression — Electron Builder 的生产依赖收集器包含回退包及其运行时。Windows x64 过滤规则保留了 WASM、加载器和 worker 文件。

仍需在报告所用的 Windows 硬件上验证启动。
