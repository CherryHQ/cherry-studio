---
description: 构建 Cherry Studio Mini App 的参考入口 — 打包格式、宿主 API 及各项规则所在文档
sources:
  - src/main/features/miniApp
  - src/preload/miniAppBridge.ts
  - src/shared/types/miniAppManifest.ts
---

# Mini App 参考

[English](README.md) | 中文

**小应用（mini app）**是以 `.miniapp` 压缩包（根目录包含 `manifest.json` 的 zip）分发的静态 Web 应用。Cherry Studio 将其安装在本地，在沙箱化的 `<webview>` 中通过 `cherry-miniapp://<appId>/` 提供服务，并通过唯一的全局对象 `window.cherry` 暴露宿主能力。

这是面向小应用作者的契约，描述你可以调用什么、宿主强制执行什么以及哪些行为不会生效，而非宿主内部实现细节。

## 所有权与防腐层（Ownership & ACL）

- **运行时与沙箱隔离（`src/main/features/miniApp/runtime/MiniAppRuntimeService.ts`、`protocol.ts`、`network.ts`、`navigation.ts`、`webviewHost.ts`）**：`Phase.WhenReady` 生命周期服务，负责按应用隔离的 `<webview>` 分区、`cherry-miniapp://<appId>/` 协议处理器、默认拒绝的网络与导航过滤、`withAppQuiesced` 静默协调以及权威的 `webContentsId -> appId` 调用方映射表。
- **能力桥与 preload 防腐层（`src/preload/miniAppBridge.ts`、`src/main/features/miniApp/runtime/bridge.ts`、`src/main/features/miniApp/capabilities/`）**：经由 `MINI_APP_BRIDGE_CHANNEL` / `MINI_APP_STREAM_CHANNEL` 暴露唯一的 `window.cherry` 全局对象，并执行 `MINI_APP_METHODS` 路由、隐藏面板配额、速率限制与 `CallLease` 代际校验。
- **清单、授权与安装流程（`src/shared/types/miniAppManifest.ts`、`src/main/features/miniApp/grants.ts`、`src/main/features/miniApp/install/`）**：拥有 `MiniAppManifestSchema`、`MINI_APP_METHODS`、解压前 zip 校验、安装/升级/回滚授权差异计算以及安装记录与授权的事务提交。
- **活动日志与冻结错误契约（`src/main/features/miniApp/activityLog.ts`、`src/shared/ipc/schemas/miniAppBridge.ts`）**：记录用户可见的能力调用元数据，并与 `cherry.d.ts` 保持冻结的 `CherryErrorName` 一致。

## 不变量

- `INV-MINI-APP-01` — 小应用运行在不透明源 `<webview>` 中，其网络策略仅允许应用自身的 `cherry-miniapp://<appId>/` 源（及来宾 DevTools 前端），拦截所有直接外部主机访问，并取消所有浏览器下载。（执行保障：`src/main/features/miniApp/runtime/__tests__/network.test.ts`、`src/main/features/miniApp/runtime/__tests__/protocol.test.ts`）
- `INV-MINI-APP-02` — `cherry.d.ts`、`MINI_APP_METHODS` 与来宾 preload 桥暴露完全一致的路由方法集合与冻结的 `CherryErrorName` 错误名集合，不允许发生漂移。（执行保障：`src/main/features/miniApp/runtime/__tests__/apiSurface.test.ts`、`src/preload/__tests__/miniAppBridge.test.ts`）
- `INV-MINI-APP-03` — 每个受门控的 `window.cherry.*` 能力都要求匹配的 manifest 声明与有效用户授权；权限差异计算会在应用更新前暴露新增的必需能力与新增网络主机。（执行保障：`src/main/features/miniApp/__tests__/grants.test.ts`、`src/main/features/miniApp/runtime/__tests__/bridge.test.ts`）
- `INV-MINI-APP-04` — 权限变更、更新与卸载均在 `withAppQuiesced` 下执行：先将应用标记为静默中，拒绝新的能力调用与重新挂载，驱逐或销毁活跃来宾实例，并在清理阶段始终清除静默标记。（执行保障：`src/main/features/miniApp/runtime/__tests__/MiniAppRuntimeService.quiesce.test.ts`）

## 已废弃与反模式（Deprecated & Anti-patterns）

- **在来宾页面使用浏览器存储、直连网络或 Node/Electron 全局对象**：`localStorage`、`sessionStorage`、`indexedDB`、Cookie、直接外部 `fetch`/`WebSocket`/`XMLHttpRequest`、`<iframe>`、`<webview>`、`window.open` 以及 Node 全局对象均被阻断或不存在；请使用 `cherry.storage`、`cherry.file` 与 `cherry.network.fetch`。
- **依赖 Page Visibility 或卸载事件保存状态**：`beforeunload`、`pagehide`、`unload`、`document.visibilityState` 与 `navigator.language` 均无法反映宿主销毁或保活池状态；应在每次变更时立即落盘，并订阅 `app.visibilityChange` 与 `app.localeChange`。
- **信任来宾传入的 `appId` 或绕过 `withAppQuiesced`**：主进程桥处理器必须始终通过 `webContentsId -> appId` 鉴别调用方，且更新、清理数据或卸载前必须先静默活跃来宾实例。
- **在分发链接中使用重定向或在 `.miniapp` 包内包含符号链接或顶层 `__cherry` 目录**：分发清单与包 URL 一律拒绝 HTTP 重定向；包含符号链接、越界路径或顶层 `__cherry` 目录的压缩包会在安装时被拒收。

## 文档

| 文档 | 阅读时机 |
|---|---|
| [沙箱](./sandbox.md) | **首读。**你的代码在普通浏览器可用但在此失败 — `localStorage`、`fetch`、iframe、弹窗与导航限制 |
| [清单 Manifest](./manifest.md) | 编写 `manifest.json`：全部字段、ID 规则、权限声明与网络主机白名单 |
| [能力](./capabilities.md) | 调用 `cherry.*`：方法签名、返回结构、错误码，以及各方法的配额与限流 |
| [生命周期](./lifecycle.md) | 保存状态：应用随时可能被终止；可见性与语言事件；静默（quiesce）机制 |
| [主题](./theming.md) | 融入 Cherry 外观：`/__cherry/theme.css`、CSS 变量契约、深色模式与 Tailwind |
| [打包与分发](./packaging.md) | 发布流程：构建归档、安装授权、更新、回滚与卸载 |
| [活动日志](./activity-log.md) | 了解用户可见记录：哪些调用会被记录、携带哪些元数据以及保留时长 |
| [`cherry.d.ts`](./cherry.d.ts) | `window.cherry` 的 TypeScript 类型声明 — 可直接复制到你的项目中 |
| [运行时探针](./probes.md) | 维护宿主：各层沙箱背后的实测依据，以及 Electron 升级时如何重建探针 |
| [`examples/capability-tests/`](./examples/capability-tests/manifest.json) | 可运行示例应用，逐权限核验每个 `cherry.*` 方法与本参考的一致性 — 压缩目录即可安装 |

## 最小应用

```
mygame.miniapp (zip)
├── manifest.json
├── index.html
└── icon.png
```

```json
{
  "id": "com.example.mygame",
  "name": { "en": "My Game", "zh": "我的游戏" },
  "description": "A tiny sample game.",
  "version": "1.0.0",
  "entry": "index.html",
  "permissions": ["storage.*"]
}
```

```html
<!doctype html>
<link rel="stylesheet" href="/__cherry/theme.css" />
<body>
  <script>
    cherry.storage.get('save').then(({ value }) => {
      const state = value ? JSON.parse(value) : { score: 0 }
      state.score += 1
      return cherry.storage.set('save', JSON.stringify(state))
    })
  </script>
</body>
```

## 编码前必须了解的三件事

| 规则 | 后果 |
|---|---|
| 页面运行在不透明源且无直连网络的沙箱中 | Web Storage、IndexedDB、Cookie 及所有出站请求均会被拦截。请通过 `cherry.storage` / `cherry.file` 持久化数据，通过 `cherry.network.fetch` 访问网络 |
| 所有访问数据、网络或用户的能力均受 manifest 声明门控 | 未声明的方法会以 `PermissionDenied` 拒绝，且可选权限随时可能被撤销。环境读取（`app.*`）与 `ai.cancel` 不受门控且不可声明；`*.usage` 与 `ai.getCapabilities` 复用其所属命名空间的授权。见 [capabilities.md](./capabilities.md) |
| 宿主销毁应用前不会发出预警 | 状态变化后应立即落盘。`cherry.storage.set` 与 `cherry.file.save` 在 Promise 兑现时即已提交 |

## 事实来源

| 事实 | 来源 |
|---|---|
| 方法名称及各自的门控方式 | `src/shared/types/miniAppManifest.ts` 中的 `MINI_APP_METHODS` — manifest Schema、授权卡片与运行时门控均读取该表 |
| 七个错误名称 | `src/shared/ipc/schemas/miniAppBridge.ts` 中的 `CherryErrorName` |
| `cherry.d.ts` 不与桥接实现漂移 | `src/main/features/miniApp/runtime/__tests__/apiSurface.test.ts` 断言 `.d.ts`、`MINI_APP_METHODS` 与 preload 暴露完全相同的方法集与错误名集 |

参数与返回值的**数据结构**在 `cherry.d.ts` 与 `capabilities.md` 中手工维护；仅方法集合与错误集合由自动化测试校验。
