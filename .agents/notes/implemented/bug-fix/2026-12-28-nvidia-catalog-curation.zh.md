# Agent Note: 用实时接口目录人工维护 NVIDIA 预设目录，而非依赖 models.dev

Status: implemented

[English](2026-12-28-nvidia-catalog-curation.md) | 中文

## Problem

NVIDIA 预设目录由 models.dev 的 `nvidia` 列表生成，而该列表已与 `https://integrate.api.nvidia.com` 实际提供的模型不一致：46 条预设 override 中多数指向实时 `GET /v1/models` 不再返回的模型 ID，模板行通过生成器的 carry-forward 永久保留且根本没有 `apiModelId`，Cosmos Reason2 8B 等在架模型又没有目录条目，同步后 `preset_model_id` 为 NULL。由于每日目录更新会重新读取 models.dev，仅修剪生成数据无法持久生效（#28198）。

## Decision

`src/providers/nvidia.ts` 不再声明 `modelsDevProvider` 与 `modelTemplates`，改为显式列出实时接口提供的模型（33 个 ID，2026-12-28 已核实），每行携带精确的 `apiModelId` 并钉死 $0 定价，避免其他厂商同名模型的基础定价泄漏到 NVIDIA 用量统计。凡基础模型宣称视频输入的 offer（Cosmos Reason2 8B、Qwen4 35B A3B、Kimi K3.1 Pro、MiniMax-M3.1-Flash、GLM-5.3-Flash、Step 5 Preview、Nemotron 3.5 Super VL、Nemotron 3 Nano Omni 与 AI Synthetic Video Detector）都会在该 provider 上剥离 `video-recognition` 与视频输入，因为应用的聊天传输无法向该主机投递视频部件；基础模型本身的 creator 级视频能力对其他 provider 保持不变。AI Synthetic Video Detector 唯一记录的输入就是视频，因此其 offer 回落到文本声明——这是已发布 v5 客户端会实际采用的非空声明——因为显式空 `inputModalities` 会被这些客户端的长度守卫合并逻辑忽略，若要安全发布必须先升级 schema 版本并提高 `REGISTRY_MIN_APP_VERSION`。仅保留已在该主机上验证的两个 reasoning contract（Nemotron 3 Ultra 的 effort wire、Nemotron 3 Nano Omni 的 budget wire），后继模型在针对 NVIDIA 主机完成审计前保持 fail-closed。两个 decision 接口模型不作为聊天预设提供——它们只服务 `/v1/decisions` 与 `/v1/systemone`，而应用并未实现这两个接口——但保留 creator 条目以便同步解析仍可匹配。Cosmos Reason2 8B、Nemotron 3.5 Decision 8B 与 Llama 3.1 NemoGuard Topic Control 手工登记在 `src/creators/nvidia.ts`，Pplx Decider v1.3 登记在 `src/creators/perplexity.ts`。在架清单只存放在一个共享测试 fixture 中，由 registry 测试与主进程测试共同引用。

## Alternatives considered

保留 `modelsDevProvider` 仅修剪过期模板的改动更小，但 models.dev 独有的 NIM 模型会经每日重生成不断回流，接口独有模型也仍会缺失。在生成器中把 provider 的 `fetchModels()` 接到实时接口可实现自动化，但该字段目前无 provider 使用（仅 creator 使用），等于为单个厂商增加一项新的生成器功能。用 `disabled: true` 标记退役行有 schema 与运行时支持，但提交的目录中无此先例；直接删除行与 AMD GPU Cloud 的对齐方式一致（#26873）。

## Consequences

NVIDIA 预设列表现在与在架目录一致（不含 decision 接口模型；列表也包含 embedding 等专用任务模型，因此目录对应关系本身不声称这些模型均可聊天），且源码声明的 offers 会在每次重生成时输出，因此每日更新不会冲掉人工维护的目录。目录轮换时必须同步更新 provider 源码与共享 fixture，否则对应关系测试会失败直至两者一致。退役模型在下一次完整重生成时将离开全局目录，除非其他 creator 或 provider 认领；用户已有的预设关联行会保留其存储的预设链接，全局模型仍存在时继续从当前注册表水合，全局模型完全消失时则改走自定义模型回退（仍应用已存储的差异字段），行本身不会被改写为自定义行。MiniMax-M3.1-Flash、Kimi K3.1 Pro 与 Nemotron 3.5 Super VL 的 reasoning 控制在用真实密钥完成审计前仍缺席。

## Verification

- Regression — `pnpm --filter @cherrystudio/provider-registry test`：NVIDIA 在架清单对应关系加上目录不变式与 source-sync 检查，能捕获预设漂移以及源码与目录不一致而未重新生成的情况。
- Regression — `pnpm test:main src/main/data/services/__tests__/ProviderRegistryService.context.test.ts`：每个在架 ID 都能解析到预设、预设列表等于在架集合、通过模型 handler 创建 Cosmos Reason2 8B 时预设链接会落库、基础模型宣称视频输入的任何模型（Cosmos、Qwen4、Kimi、GLM、MiniMax、Step、Nemotron Super VL/Nano Omni 或仅视频输入的 detector）在该 provider 上都不宣称视频输入，且 NVIDIA 的 $0 定价不被付费基础定价覆盖。
- Regression — `tsx scripts/generate-catalog.ts --write --provider nvidia`：作用域重生成精确复现已提交的 NVIDIA 行，证明每日更新会保留人工目录。
- Regression — `pnpm --filter @cherrystudio/provider-registry compat:check`：删除行后目录仍与冻结的 v5 wire schema 兼容。
