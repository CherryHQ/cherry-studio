# Agent Note: 原生文件关联探测

Status: implemented

[English](2026-10-30-native-external-app.md) | 中文

## 问题

文件打开菜单枚举固定的编辑器列表，遗漏了已安装且关联当前文件的应用。协议注册不能证明文件兼容性。

## 决策

在 `native/external-app/` 下为各平台编译 Node-API 扩展，不创建 workspace package。TypeScript 加载与策略归属 `src/main/services/externalApp/`。用户已在开发对话中批准此归属和实现方向。

macOS 使用 NSWorkspace，Windows 使用 Shell 关联处理器，Linux 使用 GIO，同时负责探测和启动。Main 调用异步 Node-API 函数，探测和启动在 JavaScript 线程之外执行。向 renderer 返回不透明应用 ID，启动前重新枚举。保留按文件查询的默认应用元数据、不同安装副本和现有目录目标。危险扩展名仅保留受控编辑器和文件管理器。探测失败时保留默认打开和定位操作，不虚构兼容性。

应用图标以 PNG 数据 URL 返回，分别使用 NSWorkspace、Windows Shell 资源或 AppsFolder 配合 WIC，以及 Linux GTK 主题查询配合 GdkPixbuf。Linux 图标解析在宿主主线程上执行，复用已加载的 GTK 3 或 GTK 4 库；链接不同 GTK 主版本可能导致 Electron 崩溃。图标读取失败仍保留应用及其打开操作。

## 考虑过的替代方案

- 扩大硬编码应用目录仍会遗漏关联，并显示不支持当前文件的应用。
- workspace package 增加独立 JavaScript 构建和导出，却没有其他消费者。
- 解析注册表命令或桌面文件的 Exec 字段会重复实现平台启动语义。

## 验证

- AC1 — `src/main/services/externalApp/ExternalAppService.ts` 与 `src/main/services/externalApp/nativeApplication.ts` 实现系统关联应用枚举、去重、默认应用元数据与同名安装副本区分；由 `src/main/services/externalApp/__tests__/ExternalAppService.test.ts` 覆盖。
- AC2 — `src/main/services/externalApp/ExternalAppService.ts` 返回不透明应用 ID 并在通过平台 API 启动前重新枚举，阻止失效或伪造身份；由 `src/main/services/externalApp/__tests__/ExternalAppService.test.ts` 覆盖。
- AC3 — `src/main/services/externalApp/ExternalAppService.ts` 为危险扩展名保留受控编辑器限制并维持目录目标现有行为；由 `src/main/services/externalApp/__tests__/ExternalAppService.test.ts` 覆盖。
- AC4 — `native/external-app/build.cjs`、`native/external-app/linux/Dockerfile`、`scripts/linux-native/compat.js` 与 `scripts/packaging/after-pack.js` 完成多平台 Node-API 扩展构建与打包解包（含 glibc 2.28 AlmaLinux 8 兼容，PR #27102）；由 `scripts/__tests__/linux-native.test.ts` 覆盖。
- AC5 — 各平台原生实现位于 `native/external-app/darwin/`、`native/external-app/win32/` 与 `native/external-app/linux/`，并附带冒烟脚本 `native/external-app/smoke.cjs` 与 `native/external-app/electron-smoke.cjs`。
- AC6 — PNG 数据 URL 图标解析与缺失图标回退逻辑实现于 `native/external-app/` 与 `src/main/services/externalApp/ExternalAppService.ts`，由 `src/main/services/externalApp/__tests__/ExternalAppService.test.ts` 覆盖。

## 影响

系统注册描述的是声明的支持，而非解析正确性。Linux 枚举遵循当前桌面的 XDG 注册和可见性规则。构建主机需要平台 SDK；Linux 发布产物在 AlmaLinux 8 容器（对齐 glibc 2.28 基线）中构建，异架构使用 QEMU。原生崩溃会影响宿主进程。原生启动成功不证明目标应用已渲染文档。在平台和打包验收完成前保持 proposed 状态。
