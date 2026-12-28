# Agent Note: 通过本地 Schema 校验生成的插件示例

Status: implemented

[English](2026-12-28-plugin-schema-declarations.md) | 中文

## Problem

生成的官方插件示例声明上游 Agent Plugins Schema。该 Schema 接受 Cherry 扩展字段，却不检查其类型。生成的组合 Schema 继承上游 `$schema` 常量，因此会拒绝在清单中使用自身的绝对标识符。

## Decision

生成的官方和社区示例通过相对路径的根 `$schema` 关联相邻的组合 Schema。生成的 Schema 和离线清单解析器识别上游标识符、所属通道的组合标识符，以及它在示例中的确切相对路径。每个通道都拒绝另一通道的声明。固定版本的上游 Schema 保持不变。其它上游和 Cherry 校验继续生效，包括通道身份检查。

此决策替代[插件分发决策](../architecture/2026-12-18-official-plugin-distribution-and-server.md)中显式配置编辑器关联的步骤。运行时校验仍不解析 Schema URL，并分别离线校验根和扩展。

## Alternatives considered

要求配置编辑器映射会使生成示例继续缺少完整校验。仅使用公开组合标识符会让本地示例依赖 Schema 发布与网络。接受任意声明会削弱已知契约边界。

## Consequences

编辑时应保留生成示例与其 Schema 目录的相对位置。将示例复制到其它位置后，需要更新编辑器关联。打包和宿主校验识别声明，却不打开声明指向的路径。已发布的 Schema 快照保持不可变，修改已发布的内容需要新版本。

## Verification

- Regression — 根据声明的相对路径解析两个官方示例和社区示例，使用生成的 Schema 与离线解析器校验，并拒绝数值类型的 `engines.sdk`。
- Compatibility — 接受已知绝对声明和上游声明，拒绝未知 Schema 声明，并保留上游名称、版本、重复键、打包与通道约束。
- Reproducibility — 生成两次五个官方产物并逐字节比较，再通过 CLI 校验两个示例。
