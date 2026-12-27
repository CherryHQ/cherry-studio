# Agent Note: 本地模型的安装、执行与恢复

Status: implemented

[English](2026-12-23-local-model-lifecycle.md) | 中文

## Problem

离线智能体在目录刷新后仍应能打开原来验证过的模型。取消下载后，用户仍应能管理保留的文件。模型显示可用时，用户应能从选择器访问对应的已安装版本。单靠模型 ID 无法保证这三件事。

### 审查依据

本次静态审查针对 [#28156](https://github.com/CherryHQ/cherry-studio/pull/28156) 的累计实现 [`1843463bd86`](https://github.com/CherryHQ/cherry-studio/tree/1843463bd86/src/main/ai/localModel)，对照 `main@6c499a08830`。下文链接固定到审查版本。独立分支上的 [#25982](https://github.com/CherryHQ/cherry-studio/pull/25982) 记录了最初的目标。以下场景由代码推导，尚未进行真机测试和故障注入。

| 优先级 | 代码行为与后果 | 验收 |
| --- | --- | --- |
| P1 | [目录刷新](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/catalog/cloudCatalog.ts#L819-L849)按 ID 覆盖定义。[文件扫描](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/installation/LocalModelStorageService.ts#L83-L87)只检查路径和最小大小，旧权重可能套用新配置。缓存丢失也会让已安装的 GGUF 无法解析。 | AC1 |
| P1 | [安装结束](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/installation/BundleInstaller.ts#L232-L245)只同步当前模型。B 补齐共享运行时后，A 已可运行，模型表却仍禁用 A。[同步失败](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/installation/BundleInstaller.ts#L431-L479)只记日志，创建时可能跳过修复，删除后也可能留下启用的空记录。 | AC2 |
| P2 | [注册逻辑](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/capabilities/capabilityHooks.ts#L32-L75)对已有记录只更新 `isEnabled`，只通知 `/models`。换版后能力可能过期，[详情订阅](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/renderer/hooks/useModel.ts#L245-L251)也可能不刷新。声明支持图片却缺少投影文件的模型可能进入文本引擎。 | AC2, AC3 |
| P1 | [压缩包清理](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/acquisition/tarballArtifact.ts#L288-L333)保留可续传分片，最后一个占用释放后，[资源回收](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/LocalModelService.ts#L417-L444)却可能[删除整个运行时目录](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/acquisition/tarballArtifact.ts#L344-L351)。反过来，模型下架后[列表](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/LocalModelService.ts#L217-L225)会隐藏未下载完的权重，文件仍占空间却失去清理入口。 | AC4 |
| P1 | [GPU 扩展包](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/acquisition/tarballArtifact.ts#L99-L110)参与就绪判断。[一次安装失败](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/acquisition/llamaAcceleration.ts#L147-L173)会改变全局选择，重启后重新选中 GPU 又可能阻止使用已可运行的 CPU 版本。 | AC5 |
| P1 | 只要权重小于物理内存总量，[云端评级](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/catalog/cloudCatalog.ts#L513-L528)就可能覆盖本地的不适配判断。[本地估算](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/capabilities/llm/memoryFit.ts#L29-L64)缺少生产目录实测数据，也未考虑用户修改上下文。880M 设备总内存 32 GiB、当前可用 12 GiB 时，20.65 GiB 的模型仍可能被推荐。 | AC6 |
| P1 | [七组硬件配置](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/catalog/cloudCatalog.json#L2570-L2765)的 18 个推荐项中，14 个带投影文件，去重后为 13 个模型中的 11 个。完整安装后，纯文本请求也走 [`llama-server`](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/runtime/utilityEntries/multimodalServer.ts#L37-L112)，不会执行[显式 CPU 重试](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/runtime/utilityEntries/inferenceLlmHandlers.ts#L151-L171)。服务端自身的恢复能力仍待验证。 | AC7 |
| P2 | [显卡身份和显存](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/acquisition/llamaAcceleration.ts#L36-L118)使用不同的选卡规则。Intel Arc B60 可命中 24 GiB 配置，本地预算却遗漏显存。[引擎状态](https://github.com/CherryHQ/cherry-studio/blob/1843463bd86/src/main/ai/localModel/LocalModelService.ts#L48-L63)在回退 CPU 后仍可能展示探测结果。 | AC6, AC7 |

## Decision

安装清单、候选版本与本地安装的分离、共享运行时安装协调已随 [#29761](https://github.com/CherryHQ/cherry-studio/pull/29761) 合入（`e9506bde77f6`）。本记录保留原始方案及 AC1–AC9，部分真机与故障注入验收仍缺少完整证据。后续执行层的纠错与验收见[本地推理执行层纠错](2026-12-25-local-inference-execution.md)。下文的 PR 顺序记录当时的依赖关系。

### 先整理依赖，再在原 PR 内修正

下表是建议的重排顺序，尚未改写远端。以能独立运行和验收的最小行为划分 PR。先确定每层提供什么、下一层消费什么，再移动对应代码、类型和测试。运行时回调不决定 PR 顺序。同组内互不依赖的改动沿用原顺序。

1. **恢复基线。** [#21882](https://github.com/CherryHQ/cherry-studio/pull/21882) 已前进到 `2bd481b6d48`，旧上层仍从 `81d31c7daea` 分出。先核对最新主线并解决底层冲突，按原父提交取出各层独有改动，避免带回旧引擎。独立的 [#25982](https://github.com/CherryHQ/cherry-studio/pull/25982) 提供设计依据，保留 [#25984](https://github.com/CherryHQ/cherry-studio/pull/25984) 的独立关系。
2. **把服务契约放到首个消费者之前。** 将 #26736 的进度字段和事件前移，卡片展示放到 #26445。将 #26978 的下载引擎和运行时分发放在进度契约之后，连同 #26979 中的分片超时修复一起审查。#26979 保留推理回退和实际上下文事件。依赖新卡片的速度和剩余时间展示随 #26445 落地。
3. **后移向导与界面。** 将 #25987 放到安装、注册和推理契约之后，合并 #26020 中只服务于创建流程的取消和启用逻辑。#26445 再消费共享向导和运行状态。旧页面在此之前保持可用。#28156 只扩展动态目录，不能反向成为静态安装的前置条件。
4. **逐层验证。** 先在隔离分支重放，确认重排本身保持累计文件树和行为，再逐层修复。每层对真实父提交检查差异、类型和受影响的消费者，禁止引用后续层。同步上层后删除已被下层覆盖的处理，最后对照原栈顶核查所有剩余差异。原 PR 号保留，表中相邻行表示建议的父子关系。

试套旧提交的 TypeScript 补丁时，跳过 #25987 会使 #26006 的模型页面及其测试冲突；把 #26736 直接放到 #26802 后也会冲突；把 #26978 直接放到 #26736 后会碰到共享类型和测试。这些是文本冲突，尚未验证重排后的构建。需要按职责拆出相关改动，不能整层机械交换。

| 原 PR（自下而上） | 现有职责与验收重点 | 验收 |
| --- | --- | --- |
| [#21882](https://github.com/CherryHQ/cherry-studio/pull/21882) | 从现有安装同步入口修复共享运行时变化、注册失败重试和列表与详情通知。用两个共享依赖的模型验证。 | AC2 |
| [#26006](https://github.com/CherryHQ/cherry-studio/pull/26006) | 在 `chatModelMemoryFit` 区分估算和实测，覆盖缺少数据与内存不足。 | AC6 |
| [#26009](https://github.com/CherryHQ/cherry-studio/pull/26009) | 在现有硬件探测和包选择中区分基础运行时与加速包，按设备核算显存。 | AC5, AC6 |
| [#26014](https://github.com/CherryHQ/cherry-studio/pull/26014) | 核对候选版本与实测记录。只有硬件、引擎和上下文均匹配才能沿用评级。 | AC6 |
| [#26020](https://github.com/CherryHQ/cherry-studio/pull/26020) | 修正 `pendingArtifactArchives` 和全局回退。保留下层就绪语义。接入用户上下文时重算评级，核对这一层移除的 `agentTrial`，验证多模态进程的失败行为。 | AC5–AC7 |
| [#26802](https://github.com/CherryHQ/cherry-studio/pull/26802) | 沿用 #26020 的多模态包格式，验证 macOS 解压后的依赖文件完整。 | AC7 |
| [#26736](https://github.com/CherryHQ/cherry-studio/pull/26736) | 先发布下载阶段、镜像和保留字节，验证旧消费者仍能读取状态。 | AC4 |
| [#26978](https://github.com/CherryHQ/cherry-studio/pull/26978) | 在引入续传的同一层收窄回收范围。通过完整安装入口验证首次取消、重启续传、镜像回退和磁盘耗尽。 | AC4, AC8 |
| [#26979](https://github.com/CherryHQ/cherry-studio/pull/26979) | 复用已有 CPU 重试与 `context_info`，核对两套加载器的恢复行为，避免重复重试。 | AC7 |
| [#25987](https://github.com/CherryHQ/cherry-studio/pull/25987) | 创建前复用下层的可用性检查。验证重试无需重下或手工启用，向导不写模型表。 | AC2 |
| [#26445](https://github.com/CherryHQ/cherry-studio/pull/26445) | 在现有硬件面板区分探测与实际使用。缺少运行证据时显示未知。 | AC7 |
| [#26738](https://github.com/CherryHQ/cherry-studio/pull/26738) | 保留厂商和 NPU 提案在对应实现之前。 | AC6 |
| [#26768](https://github.com/CherryHQ/cherry-studio/pull/26768) | 在已有设备信息上增加厂商与 NPU 展示，验证不改变评级。 | AC6 |
| [#26797](https://github.com/CherryHQ/cherry-studio/pull/26797) | 验证跨厂商清理入口和现有图标，不在页面重算安装状态。 | AC4 |
| [#27107](https://github.com/CherryHQ/cherry-studio/pull/27107) | 保留布局与本地化，确认筛选和排序不改变底层可用性。 | AC2 |
| [#28156](https://github.com/CherryHQ/cherry-studio/pull/28156) | 只处理动态目录引入的版本固定、下架资源可见性、动态能力更新和云端评级约束。复用下层注册、回收和评估逻辑。 | AC1–AC4, AC6 |

### 数据归属与服务依赖

保留 `LocalModelService` 的 `Phase.Background` 阶段，由它协调操作与恢复。沿用[后台清理](../../implemented/architecture/2026-11-27-ui-responsiveness-stack.md)，请求只等待涉及自身路径的清理任务。图中箭头表示运行时调用。删除前停止推理通过就绪后的回调完成，不增加对推理服务的启动依赖。

```mermaid
flowchart LR
  Settings --> IpcApi --> LocalModelService
  LocalModelService --> Catalog
  LocalModelService --> BundleInstaller
  BundleInstaller --> bundleDownload --> downloadEngine
  LocalModelStorageService --> tarballArtifact --> downloadEngine
  BundleInstaller --> LocalModelStorageService
  LocalModelService --> LocalModelStorageService
  LocalModelService -->|syncInstallState| capabilityHooks --> ModelService
  LocalModelService --> CacheService
  capabilityHooks -->|stop before removal| LlmInferenceService
  Selector --> DataApi --> ModelService
  Agent --> Provider --> LlmInferenceService
  LlmInferenceService --> LocalModelStorageService
  LlmInferenceService --> Worker
  LocalModelService --> chatModelMemoryFit
  LocalModelService --> getLocalChatSettings
  LlmInferenceService --> getLocalChatSettings
```

- Catalog 在接收远程数据时一次解析，拒绝文件和模态不匹配的条目，提供候选版本和硬件建议。缓存丢失可以影响发现新模型，但不得让已有安装失效。
- `LocalModelStorageService` 管理安装清单、资源路径、占用和续传文件。智能体引用稳定的逻辑 ID。每个版本固定相对路径、文件长度及摘要、运行时版本、必需与可选组件、模态和上下文上限。读取时检查文件是否存在，安装或修复时校验摘要。清单本身不能证明文件仍在。
- `BundleInstaller` 为每次任务固定一个版本。下载引擎处理镜像、分片和校验，解压适配器提取选定平台的文件。在网络和文件系统边界将错误归为取消、可重试的来源失败、空间不足或内容无效。取消和磁盘空间不足都应停止镜像重试。
- `ModelService` 管理模型表。内置和动态模型共用字段映射。同步系统能力及上下文上限，保留用户名称、分组、排序和提供商选择。提交后向 `/models` 和 `/models/:uniqueModelId*` 发布列表及详情变化。`CacheService` 只承载可丢弃的进度快照。智能体创建流程通过已有选择器使用注册模型。
- 在各自边界解析 IPC 请求、持久化清单、偏好和工作进程响应。纯函数根据类型明确的快照计算缺失资源、可用性和运行参数。Electron、HTTP、数据库及界面类型留在适配器中。提交或启动前重新读取可能变化的资源事实。

### 安装、恢复与删除

```mermaid
stateDiagram-v2
  [*] --> Staging
  Staging --> Paused: cancel or interrupt
  Paused --> Staging: resume
  Staging --> Installed: verify and commit
  Installed --> Registered: reconcile
  Installed --> Installed: retry failed registration
  Registered --> Removing: block loads and drain
  Installed --> Removing: remove before registration
  Paused --> Removing: discard
  Removing --> Removing: recover after interruption
  Removing --> [*]: disk and rows agree
```

1. **发现与暂存。** 按逻辑 ID 合并远程候选和本地资源。离线时仍能管理已安装、未完成和已下架的资源。新版本暂存期间继续使用旧版本。按组件版本和平台合并下载，单个等待者取消不影响其他任务。
2. **提交。** 校验全部必需文件后原子切换生效清单。执行中的请求持有原版本直至释放。中断后恢复最近一次提交的版本。有效分片保留到续传或显式丢弃，解压残留单独回收。
3. **校准。** 启动、安装、删除或共享组件变化后，从磁盘重算受影响模型，与模型表核对，包括目录中已不存在的记录。写入失败时保留可恢复的待办，启动和使用前幂等重试。界面区分待注册与下载进度。修复模型记录不得重新下载已校验的文件。
4. **删除。** 记录删除意图，阻止新加载，取消该模型的下载并等待推理停止，再删除文件。禁用模型记录并发布结果。磁盘和数据库一致后才清除意图，重启时继续未完成的删除。共享版本须等最后一个安装引用、运行请求和下载占用都释放后才能回收。

### 推荐与执行

预览和启动复用 `getLocalChatSettings` 中的默认值和偏好解析逻辑。确定安装版本、引擎、请求模态、设备身份、后端、分层策略及上下文。有效的用户偏好优先于硬件配置和模型默认值。区分原生上下文上限、请求值与实际值。配置变化后旧评级失效。

共享内存只计一次，按显卡记录可用独显显存。预算涵盖权重、上下文缓存和运行缓冲。未知容量保持未知。云端实测只在本地约束内影响排序。区分临时资源紧张与硬件不支持。建议仅将匹配实测配置、各内存池留有 20% 余量、通过智能体工具循环且三次热运行首字中位等待不超过 5 秒、生成速度中位数至少每秒 10 个 token 的方案标为“推荐”。仅有估算时标为“尚待验证”。

支持 CPU 执行时，GPU 包属于可选组件。下载失败只影响当次任务。确认资源不足后释放未完成的加载，若 CPU 方案可行则重试一次。取消或输入无效时不重试。不得静默缩短用户指定的上下文。两种引擎都应在可观测时报告实际后端、加载层数、生效上下文和回退原因。无法观测时明确显示未知，卸载时清除观测值。仅凭硬件探测不能标记“使用中”。

## Alternatives considered

- 保留所有下架条目仍无法应对缓存损坏。本地清单固定安装身份，磁盘扫描发现缺失文件。
- 让安装器直接写模型表会漏掉运行时修复后受益的其他模型。集中协调可让文件和数据库分别恢复。
- 并用 [#25984](https://github.com/CherryHQ/cherry-studio/pull/25984) 和 [#26978](https://github.com/CherryHQ/cherry-studio/pull/26978) 的探测会重复请求。保留一套调度逻辑，在其中评估 GGUF 文件头检查。

## Verification

- AC1 — `src/main/ai/localModel/installation/LocalModelStorageService.ts` 固定归一化安装清单、校验摘要与相对路径；离线重启、下架、同 ID 换版中断及等长篡改文件拒绝由 `src/main/ai/localModel/installation/__tests__/LocalModelStorageService.test.ts` 与 `src/main/ai/localModel/__tests__/LocalModelService.test.ts` 覆盖。
- AC2 — `src/main/ai/localModel/LocalModelService.ts` 与 `src/main/ai/localModel/installation/BundleInstaller.ts` 校准共享运行时依赖模型、注册重试与模型通知；由 `src/main/ai/localModel/__tests__/LocalModelService.test.ts` 与 `src/main/ai/localModel/installation/__tests__/BundleInstaller.test.ts` 覆盖。
- AC3 — `packages/provider-registry/src/schemas/local-model.ts` 与 `src/main/ai/localModel/installation/LocalModelStorageService.ts` 在安装前校验模态与投影文件并在换版时同步更新声明能力；由 `packages/provider-registry/src/__tests__/local-models.test.ts` 与 `src/main/ai/localModel/installation/__tests__/LocalModelStorageService.test.ts` 覆盖。
- AC4 — `src/main/ai/localModel/installation/BundleInstaller.ts` 与 `src/main/ai/localModel/acquisition/tarballArtifact.ts` 在取消、回收与重启后保留可续传分片并允许清理下架分片；由 `src/main/ai/localModel/__tests__/LocalModelService.test.ts`、`src/main/ai/localModel/acquisition/__tests__/tarballArtifact.test.ts` 与 `src/main/ai/localModel/installation/__tests__/RuntimeArtifactManager.test.ts` 覆盖。
- AC5 — `src/main/ai/localModel/acquisition/llamaAcceleration.ts` 将 GPU 加速包视为可选组件，加速包失败不影响 CPU 安装与重启后可用；由 `src/main/ai/localModel/acquisition/__tests__/llamaAcceleration.test.ts` 与 `src/main/ai/localModel/runtime/__tests__/inferenceAcceleration.test.ts` 覆盖。
- AC6 — `src/main/ai/localModel/capabilities/llm/memoryFit.ts` 与 `src/main/ai/localModel/capabilities/llm/recommendations.ts` 落实单卡显存核算、上下文重算与物理内存硬边界；由 `src/main/ai/localModel/capabilities/llm/__tests__/memoryFit.test.ts` 与 `src/main/ai/localModel/capabilities/llm/__tests__/recommendations.test.ts` 覆盖。
- AC7 — `src/main/ai/localModel/runtime/utilityEntries/inferenceLlmHandlers.ts` 与 `src/main/ai/localModel/capabilities/llm/LlmInferenceService.ts` 在显存耗尽时执行最多一次 CPU 回退且不对取消操作重试；由 `src/main/ai/localModel/runtime/utilityEntries/__tests__/inferenceLlmHandlers.test.ts` 与 `src/main/ai/localModel/capabilities/llm/__tests__/LlmInferenceService.test.ts` 覆盖。
- AC8 — `src/main/ai/localModel/acquisition/downloadEngine.ts` 与 `src/main/ai/localModel/acquisition/bundleDownload.ts` 实现镜像切换、来源诊断并在取消或磁盘空间不足时立即停止重试；由 `src/main/ai/localModel/acquisition/__tests__/downloadEngine.test.ts`、`src/main/ai/localModel/acquisition/__tests__/bundleDownload.test.ts` 与 `src/main/ai/localModel/installation/__tests__/chatDownloadSpace.test.ts` 覆盖。
- AC9 — `packages/provider-registry/src/localModels.ts`、`packages/provider-registry/src/bundled-catalog.ts` 与 `packages/provider-registry/src/registry-loader.ts` 支持离线内置发行解析并拒绝畸形快照；由 `packages/provider-registry/src/__tests__/local-models.test.ts` 与 `packages/provider-registry/src/__tests__/registry-loader.test.ts` 覆盖。

## Consequences

合入上游变更时保留[来源诊断](https://github.com/CherryHQ/cherry-studio/pull/29053)与[停滞恢复](https://github.com/CherryHQ/cherry-studio/pull/29279)。

待确认事项包括自定义镜像是强制还是优先、FFmpeg 是否延迟到视频请求时安装，以及固定版本的服务端能提供哪些运行证据。验证前不得承诺自动恢复，也不能从显卡厂商推断实际后端。
