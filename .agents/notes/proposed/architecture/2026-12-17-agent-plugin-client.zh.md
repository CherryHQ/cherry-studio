# Agent Note: 智能体客户端与插件边界

Status: proposed

[English](2026-12-17-agent-plugin-client.md) | 中文

## Problem

PR 评审抽屉混合了会话访问、目录选择、进度监听与 React 渲染。第二个页面需要重复编排。自绘页面需要在没有聊天界面时提交回合。

## Proposal

将[模块边界](2026-12-02-plugin-module-boundaries.md)应用于可信页面。智能体域拥有会话创建和回合，复用宿主会话运行时及其审批和取消流程。等自绘消息列表需要时再公开流订阅。页面上下文绑定到单次提交，独立于工作区提示词钩子。提供完整的 AgentChatSlot 和绑定会话的 AgentConversation。自绘页面可以独立使用客户端。外部视图需要单独授权的传输层。

共享值归 protocol，UI 组合归渲染进程。工作区域拥有环境操作与进度。UI 负责目录选择和导航。Git 拥有工作树选项和树快照，GitHub 拥有 PR 引用和工作流。保留单一 Git 实现。自定义面板复用宿主差异渲染。通过 lint 和边界测试约束导入与契约归属。

保留用户检出目录和旧环境释放路径。可信插件只获得指定的资产目录，无需暴露应用主目录。完整登录环境仅供可信代码使用，后续由宿主代理执行。

## Alternatives considered

仅开放抽屉无法支持自绘。每个观察者启动独立运行时会重复执行任务。暴露宿主服务会让插件依赖私有状态和 IPC。

## Acceptance criteria

- AC1 — 客户端无需挂载聊天即可随回合提交页面上下文，下一回合不会自动继承该上下文 (verification: 客户端定向测试, owner: Agent)
- AC2 — PR 页面复用会话与工作区契约并保留自己的流程 (verification: 插件与渲染进程测试, owner: renderer)
- AC3 — 禁止的导入和重复宿主契约无法通过检查，插件自有扩展可通过 (verification: lint 用例, owner: tooling)
- AC4 — 托管仓库和工作树位置不变，自定义变更面板复用宿主差异渲染 (verification: 路径与面板测试, owner: plugins)

## Risks

切换资源时可能把旧上下文带入新回合。清除数据必须保留用户检出目录。渲染进程内客户端无法授权第三方进程。
