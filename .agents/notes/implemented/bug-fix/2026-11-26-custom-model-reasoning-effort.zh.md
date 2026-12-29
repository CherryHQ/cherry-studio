# Agent Note: 无法识别的自定义模型的推理强度回退

Status: implemented

[English](2026-11-26-custom-model-reasoning-effort.md) | 中文

## 问题

手动添加的自定义模型，如果其 ID 没有命中任何 registry 推理家族规则，将完全得不到 reasoning 描述符：即使显式开启了 REASONING 能力，模型设置中也没有推理强度（Reasoning Effort）控件，请求也不会携带 effort 参数。唯一的例外是一个写死的 Ollama 回退分支，其他 Provider 上的自建或定制推理模型都无法调节推理强度。

## 决策

`inferCustomModelReasoning` 在模型显式声明 REASONING 能力但未命中任何 PROFILE 规则时，合成 effort 控件 `[low, medium, high]`。该档位不包含 `none`：未命中的 ID 无法证明端点支持关闭推理，提供“Off”选项会发送不受支持的 `reasoning_effort: 'none'`（如 Prime INTELLECT-4 只接受 `low`/`high`/`max`）。命中 PROFILE 但本身无档位（如 `step-3`）属于有意的固定推理模型，保持无档位而不回退——除非该行存有 provider 声明的 controls，它们在所有读取路径上都优先于无档位启发式与当前的 REASONING 能力。已识别的家族词汇在创建与读取两条路径上优先于 Ollama 通用回退。已有的 wire 投影仍会对该档位做过滤：无法编码 effort（或“关闭”）的端点会丢掉不支持的档位，被禁用的 wire 解析为空，控件保持隐藏。`ModelService` 在 Ollama 上保留更丰富的 `toggle + [low, medium, high]` 描述符（包括 `magistral` 等无档位 PROFILE 家族，其本地端点仍可切换思考），其关闭思考的能力不变。默认档位的推导保持无状态：在 enrichment 阶段按当前能力实时推导（不持久化），移除 REASONING 后即清除；`CreateModelDto`/`UpdateModelDto` 约定不变（intrinsic controls 仍归 catalog 所有，行数据只携带 `defaultEffort`）。

## 考虑过的替代方案

- 通过模型 DTO 持久化用户可编辑的 controls：否决。无状态回退已覆盖需求，没有必要扩大创建/更新契约；intrinsic controls 按设计归 catalog 所有。
- 为所有格式都加上独立的 toggle 控件（或追加 `none` 档位）：否决。这与 gpt-oss、o1/o3/o4 等内置最小档位（只有 effort 档、没有关闭开关）不一致；且通用 wire 能编码“关闭”并不等于未识别模型接受它——因此合成档位保持 `[low, medium, high]`，与内置最小档位一致。（Ollama 保留 toggle，因为其本地 `think` wire 确实可以切换。）
- 自定义档位值或参数名（issue 中的“更佳”期望）：延后。目前尚无对应的 UI 与 DTO 契约。

## 后果

自定义推理模型自动获得模型设置中的默认强度选择、composer 强度滑杆以及请求侧的 effort 编码。未声明 REASONING 能力的未知 ID 保持不变（除非其存有 provider 声明的 controls，此时按存储原样保留）；被禁用的 wire 仍然隐藏控件。已知固定推理模型（命中 PROFILE 但无档位，如 `step-3`）保持无档位，除非存有 provider 声明的 controls；已识别家族（如 `deepseek-v4`）在 Ollama 上保留原生词汇而非通用回退。移除 REASONING 后合成回退即清除。Ollama 自定义模型保留原有的 `none` 能力，包括无档位 PROFILE 家族。

## 验证

- Regression — `pnpm vitest run src/main/data/services/__tests__/ModelService.test.ts src/main/data/services/__tests__/ProviderRegistryService.test.ts src/main/data/services/__tests__/modelMerger.test.ts`：228 通过，含 8 个 #25203 用例（未知 ID + 声明推理能力在创建与读取时回退为默认档位；未声明时仍为 `reasoning == undefined`；仅命中 PROFILE 的 `step-3` 保持无档位；移除 REASONING 后合成回退被清除；Ollama 上的 `deepseek-v4` 保留原生词汇；provider 声明的 controls 在无档位 PROFILE 命中与未声明 REASONING 能力时仍保留；Ollama 上的 `magistral` 保留 toggle）。
- Regression — `pnpm --filter @cherrystudio/provider-registry test`：817 通过。
- Regression — `pnpm vitest run src/renderer/pages/settings/ProviderSettings/ModelList/ModelDrawer/__tests__/EditModelDrawer.test.tsx`：65 通过。
- Regression — `pnpm exec tsc --noEmit`：干净。
