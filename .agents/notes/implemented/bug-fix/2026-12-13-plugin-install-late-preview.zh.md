# Agent Note: 释放宿主关闭后才返回的插件安装预览

Status: implemented

[English](2026-12-13-plugin-install-late-preview.md) | 中文

## 问题

插件安装预览会让 main 把拉取到的包暂存在 `feature.plugins.staging` 下，直到收到 `plugin.install.confirm` 或 `plugin.install.cancel`。没人认领的预览，`PluginManagerService` 要等 `PREVIEW_TTL_MS`（15 分钟）后才清理。

两个 renderer 宿主只会释放已经存进 state 的预览。如果 `plugin.install.preview` 或 `plugin.install.preview_archive` 还在执行时宿主就关闭了，此时没有可取消的对象，结果会在之后才返回：

- `InstallPluginDialog` 关闭后仍然挂载，会存下这个晚到的预览，下次打开时显示已放弃的来源；它的暂存目录要等 TTL 清理。
- `AddMcpServerModal` 会把关闭后才返回的升级预览存成待确认的升级，下次打开时让用户确认一个已经放弃的升级。非升级包在关闭后装完时，还会再调用一次 `onClose`。

## 决策

[`usePluginInstallPreview`](../../../../src/renderer/hooks/usePluginInstallPreview.ts) 负责 renderer 对暂存预览的持有关系，两个宿主都使用它。

- `load` 给每次请求打上代号。请求返回前如果发生了 `discard()` 或卸载，结果会在 main 端被取消，`load` 返回 `null`；这类请求的报错直接丢弃。
- `discard()` 取消当前持有的预览。宿主在关闭、切换来源（tab、拖入新文件、导入方式）和返回时调用它，卸载时也会取消。
- `consume()` 在发送 `plugin.install.confirm` 之前把预览交出去。`confirmInstall` 在提交前就删除待确认条目，所以安装过程中关闭宿主不会再发送取消。
- `AddMcpServerModal` 点一次 Confirm 就会先检查包、再安装，所以这次点击就是用户的决定。`plugin.install.preview_archive` 执行期间关闭弹窗，新包仍会继续安装。只有升级会被取消，因为升级还需要再确认一次，而关闭的弹窗已经没法再问。卸载按关闭处理。弹窗只通过 hook 持有这个待确认的升级预览。
- `plugin.install.confirm` 执行期间 `AddMcpServerModal` 仍然可以关闭，因为 main 拿走预览后安装就无法取消。关闭后才结束的安装只通过已有的成功或失败 toast 告知用户，不再写回弹窗，所以重新打开时不会看到旧错误，也不会被重置。

## 考虑过的方案

- 预览加载时禁止关闭：远程拉取耗时没有上限，对话框会一直开着，关闭按钮点了也没有反应。安装时禁止关闭同样保护不了什么，因为安装会继续执行。
- 在 main 端中断拉取：需要给 `plugin.install.preview` 增加取消 id，并把信号传进 `fetchPluginSource`。现在被放弃的拉取会跑完，结束后立刻删除暂存目录，对这个问题已经足够。
- 像插件对话框那样，在 `AddMcpServerModal` 里丢掉晚到的非升级预览：这会悄悄丢掉用户已经确认的安装，而且丢不丢取决于用户看不到的不到一秒的时机。
- 复用 `useMiniAppInstallPreview`：要把它的安装/更新 token 区分、`expectAppId` 和 confirm 路由都改成参数，真正能共用的只有代号守卫。

## 影响

被放弃的远程预览在 main 端仍会完成网络和磁盘操作，然后立即清理，不再等 15 分钟。renderer 中新增的调用方如果要保留预览等用户之后再决定，应该通过这个 hook 持有，而不是存在自己的 state 里。

## 验证

- Regression — `src/renderer/hooks/__tests__/usePluginInstallPreview.test.ts`：`discard()` 之后才返回的预览会被取消且不显示；被放弃请求的报错会被丢弃；卸载时会取消持有的预览，但不会取消已经交给 confirm 的预览。
- Regression — `src/renderer/pages/settings/PluginsSettings/__tests__/PluginsSettings.test.tsx`：预览进行中关闭安装对话框，晚到的预览会被取消，重新打开时显示空的来源表单。
- Regression — `src/renderer/components/mcp/__tests__/AddMcpServerModal.test.tsx`：预览进行中关闭导入弹窗，新包仍会安装并显示成功 toast；关闭或卸载后才返回的升级预览会被取消，不会被确认；安装进行中用取消按钮关闭弹窗、随后安装失败时，只显示失败 toast，弹窗内没有错误提示，并且可以继续导入新文件。
