# Agent Note: 为同一预设创建多个本地智能体

Status: proposed

[English](2026-12-27-local-agent-instances.md) | 中文

## Problem

创建命令为每个预设生成固定 ID，目录只显示首个匹配项。添加工作账号可能覆盖个人智能体，或恢复已归档的智能体。

## Proposal

保留现有调用方的幂等启用命令。显式创建实例时分配新的智能体和提供商，不复制凭据。使用智能体 ID 确定导航、排序和会话归属，使用提供商 ID 区分身份验证。保留预设链接、安装管理以及现有的[启动时模型绑定](../../implemented/architecture/2026-11-27-local-agent-launch-model-binding.md)。

## Alternatives considered

复制提供商绑定会共享可变凭据。将所有启用请求改为创建智能体会导致并发请求重复创建。

## Acceptance criteria

- AC1 — 创建、编辑、归档和恢复第二个智能体时，第一个智能体的提供商和会话保持不变 (verification: unit)
- AC2 — 在实例之间切换时显示所选名称、启动设置和模型，旧链接仍然有效 (verification: renderer)
- AC3 — 启动参数相同的不同智能体使用独立进程，身份验证失败不影响其他实例的配额 (verification: unit)
- AC4 — 用量页面通过名称和可获取的账号区分已启用的实例 (verification: renderer)

## Risks

使用同一原生凭据存储的两个外部 CLI 仍可能共用登录状态。登录前应配置不同的 CLI 主目录或凭据。预设的安装和托管服务仍然共享。
