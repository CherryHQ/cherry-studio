# Agent Note: 本地模型的硬件厂商分类与 NPU 检测

Status: implemented

[English](2026-12-07-local-model-hardware-vendors.md) | 中文

## Problem

本地模型页面目前只按用途分组。硬件合作方希望能找到针对自家硬件调优的对话模型，要求在默认分类（放现有模型）之外增加 AMD、NVIDIA、Intel、Apple 四个厂商分类。目录没有厂商这一维度：每个对话模型都是一份 GGUF，可通过 Metal、CUDA、Vulkan 或 CPU 运行。团队在 AMD Ryzen AI 机器（Radeon 890M，llama.cpp，Vulkan）上的实测表明：Qwen3.5 Q4_0 的生成速度比 Q4_K_M 快 8–10%，Qwen3.6 35B A3B IQ4_XS 约为 25 tok/s。这两个模型都不在目录里。

这些机器还带 NPU（AMD XDNA 2、Intel AI Boost、Apple 神经网络引擎）。Cherry Studio 从不使用 NPU，页面也不会显示它检测到了 NPU。

## Decision

**目录。** 新增三个对话模型包，作为普通目录条目，在所有平台都可下载。每个条目都和现有 Qwen 条目一样，带固定 revision、sha256、Hugging Face / hf-mirror / ModelScope 三个下载源，以及 F16 投影文件：

- `qwen3.5-4b-q4_0`：`unsloth/Qwen3.5-4B-GGUF`，`Qwen3.5-4B-Q4_0.gguf`，2,583,221,408 字节。
- `qwen3.5-9b-q4_0`：`unsloth/Qwen3.5-9B-GGUF`，`Qwen3.5-9B-Q4_0.gguf`，5,379,417,312 字节。
- `qwen3.6-35b-a3b-iq4_xs`：`unsloth/Qwen3.6-35B-A3B-GGUF`，`Qwen3.6-35B-A3B-UD-IQ4_XS.gguf`，17,730,509,792 字节。

有团队实测支撑时，模型包可以声明 `tunedFor: 'amd' | 'nvidia' | 'intel' | 'apple'`。三个新模型包声明 `amd`；现有模型包都不声明厂商。适配评级保持四档和现有内存规则，厂商标记不会提高评级。

**厂商筛选。** 合并后的筛选菜单在下载状态分组上方新增硬件分组：推荐（默认）、AMD、NVIDIA、Intel、Apple。它只作用于对话模型。“推荐”列出没有 `tunedFor` 的对话模型，各厂商列出针对该厂商调优的对话模型。某个厂商没有模型时，显示一句说明：“推荐”里的模型也能在该硬件上运行。按钮文字同时显示两个筛选，例如“AMD · 已下载”。搜索仍覆盖所有对话模型，与“显示不适配模型”一致。

**本机。** `local_model.list` 返回 `host.gpuVendor`，即对话运行时所用 GPU 的厂商：Apple 芯片使用 Metal 时为 Apple，其他情况取 `readGpuName` 选中的显卡厂商。只用 CPU 但带集成显卡的机器，仍报告该显卡的厂商。匹配的厂商条目标注“本机”。其他厂商仍可浏览，其中的模型保留正常的适配评级和下载按钮，因为它们在任何能跑 llama.cpp 的机器上都能运行。

**NPU。** 检测到 NPU 时，`local_model.list` 在 `host.npu` 中返回设备名：

- Windows：`ComputeAccelerator` 类的 PnP 设备。
- Linux：`/sys/class/accel` 中绑定 `amdxdna` 或 `intel_vpu` 驱动的设备。
- macOS：Apple 芯片上的神经网络引擎。

本机弹层显示为“已检测，暂未启用”。推理不会走 NPU。检测结果在本次运行内缓存，检测失败时不显示这一行。

## Alternatives considered

- 放无法下载的“规划中”占位卡片：产品已否决。每张卡片都必须是真实可下载的目录条目。
- 按量化格式推断厂商（Q4_0 = AMD）：Q4_0 并非 AMD 专属。只有实测才能支撑厂商标记。
- 在非本机厂商分类里禁用下载：这些模型在所有后端都能运行，适配评级也已反映本机内存。
- 把 NPU 作为可选引擎：目前没有 NPU 运行时。NPU 与核显速度对比的对外口径尚未确定，所以文案只写“暂未启用”，不做比较。
- 两档评级：按产品决定保持四档，与现有 Spec 一致。

## Consequences

- 调优结论会过时：新的 llama.cpp 版本可能抹平 Q4_0 的优势。固定的引擎版本变化时，需要重新实测这个标记。
- 35B 模型的权重约 18 GB。在多数机器上它会被评为不适配，所以即使在 AMD 分类里，也要点“显示”才能看到。
- Windows 上的 NPU 检测依赖厂商驱动注册 `ComputeAccelerator` 类。旧驱动可能不注册，这时不显示这一行。
- 名称重复：Q4_0 卡片与 Q4_K_M 卡片同名，只能靠量化标签区分。
- “推荐”既是默认厂商分组的名字，也是最高一档评级。分组名沿用合作方的说法；如果用户混淆，改分组名而不是评级名。

## Verification

- AC1 — `packages/provider-registry/data/local-models.json`、`packages/provider-registry/src/localModels.ts`、`packages/provider-registry/src/schemas/local-model.ts`、`packages/provider-registry/src/__tests__/local-models.test.ts` 与 `src/main/ai/localModel/__tests__/LocalModelService.test.ts` 定义并校验了三个 AMD 调优对话模型包（`qwen3.5-4b-q4_0`、`qwen3.5-9b-q4_0`、`qwen3.6-35b-a3b-iq4_xs`）的固定 revision、sha256、大小、三下载源与标准适配评级。
- AC2 — `src/renderer/pages/settings/DependenciesSettings/LocalModelsSection.tsx` 与 `src/renderer/pages/settings/DependenciesSettings/__tests__/LocalModelsSection.test.tsx` 验证了推荐/AMD/NVIDIA/Intel/Apple 硬件筛选菜单、空厂商说明及跨厂商搜索。
- AC3 — `src/main/ai/localModel/acquisition/llamaAcceleration.ts`、`src/main/ai/localModel/LocalModelService.ts`、`src/main/ai/localModel/__tests__/LocalModelService.test.ts`、`src/renderer/pages/settings/DependenciesSettings/LocalModelsSection.tsx` 与 `src/renderer/pages/settings/DependenciesSettings/__tests__/LocalModelsSection.test.tsx` 上报 `host.gpuVendor`、为匹配厂商标注“本机”，并保留其他厂商模型的正常评级与下载操作。
- AC4 — `src/main/ai/localModel/acquisition/npuDetection.ts`、`src/main/ai/localModel/acquisition/__tests__/npuDetection.test.ts`、`src/renderer/pages/settings/DependenciesSettings/MachineButton.tsx` 与 `src/renderer/pages/settings/DependenciesSettings/__tests__/LocalModelsSection.test.tsx` 覆盖了 Windows/Linux/macOS NPU 检测、存在时显示“已检测，暂未启用”、缺失或失败时省略，且不向 NPU 路由推理。
