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

## 不变量

- `INV-MINI-APP-01` — 小应用运行在不透明源 `<webview>` 中，其网络策略仅允许应用自身的 `cherry-miniapp://<appId>/` 源（及来宾 DevTools 前端），拦截所有直接外部主机访问，并取消所有浏览器下载。（执行保障：`src/main/features/miniApp/runtime/__tests__/network.test.ts`、`src/main/features/miniApp/runtime/__tests__/protocol.test.ts`）
- `INV-MINI-APP-02` — `cherry.d.ts`、`MINI_APP_METHODS` 与来宾 preload 桥暴露完全一致的路由方法集合与冻结的 `CherryErrorName` 错误名集合，不允许发生漂移。（执行保障：`src/main/features/miniApp/runtime/__tests__/apiSurface.test.ts`、`src/preload/__tests__/miniAppBridge.test.ts`）
- `INV-MINI-APP-03` — 每个受门控的 `window.cherry.*` 能力都要求匹配的 manifest 声明与有效用户授权；权限差异计算会在应用更新前暴露新增的必需能力与新增网络主机。（执行保障：`src/main/features/miniApp/__tests__/grants.test.ts`、`src/main/features/miniApp/runtime/__tests__/bridge.test.ts`）
- `INV-MINI-APP-04` — 权限变更、更新与卸载均在 `withAppQuiesced` 下执行：先将应用标记为静默中，拒绝新的能力调用与重新挂载，驱逐或销毁活跃来宾实例，并在清理阶段始终清除静默标记。（执行保障：`src/main/features/miniApp/runtime/__tests__/MiniAppRuntimeService.quiesce.test.ts`）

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
