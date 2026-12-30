# Agent Note: 本地推理执行层纠错：分离安装身份、运行配置与实例

Status: implemented

[English](2026-12-25-local-inference-execution.md) | 中文

## Problem

[#29761](https://github.com/CherryHQ/cherry-studio/pull/29761) 已合入[安装与恢复提案](2026-12-23-local-model-lifecycle.md)中的安装清单和恢复机制。保留这些机制。当前问题出在从已安装模型到推理实例的执行路径，见[本地模型参考](../../../../docs/dev/references/ai/local-models.md)。

在 [#30011](https://github.com/CherryHQ/cherry-studio/pull/30011) 的 `198856d64f6c` 中，Registry 已按引擎、模型系列和硬件拆分维护。生成后的发行 ID 仍包含平台和引擎信息。`materializeChatModel` 把引擎绑定到安装包，`runtimeUpgrade` 从模型发行版本查找运行时更新，`InferenceServiceBase` 用模型 ID 和运行时配置标识判断是否复用常驻模型。

以同一份 GGUF 切换执行方式为例。文件摘要可以确认权重相同，却无法判断新适配器能否解析工具调用、是否需要 NPU 附加文件，或旧实例能否复用。纠错目标是让这些决定各有依据，同时保留已有 Agent 引用、安装目录和下载恢复能力。

## Decision
### 在 Cherry Studio 中演进本地推理

保留现有的三条职责边界。Provider Registry 发布可用资源，`src/main/ai/localModel` 管理本地安装与执行，`provider/custom/localLlm` 在 AI SDK 与本地聊天协议之间转换。聊天、Agent 会话、工具审批、消息存储和用量统计继续使用现有调用链。只有经 Cherry 路由到本地 Provider 的请求才进入这条推理路径。

分别回答三个问题。任务能力定义输入输出，例如 LLM 接收消息并返回生成事件，Embedding 接收文本并返回向量。模型变体指定参与计算的文件。引擎适配器决定如何执行。MLX 可以同时服务聊天、语音识别和语音合成，因此共享引擎代码应与各任务的输入输出协议分开。

| 演进位置 | 负责的决策 | 约束 |
| --- | --- | --- |
| `engineDefinitions.ts` 和 `utilityEntries/` | 主进程适配器声明兼容性、依赖和加载选项。工作进程执行器管理原生调用、模板和事件解析。 | 进程间只传递可序列化的数据。绑定、HTTP 和 stdio 细节留在执行器。 |
| `modelResolution.ts` 和 `modelBundles.ts` | 根据选定的变体、适配器、设备和参数解析所需资源。Bundle 描述一次安装的文件与依赖。 | 先选执行方式，再推导依赖。不能通过已安装的动态库或模型名称猜测引擎。 |
| `RuntimeArtifactManager` 和 `LocalModelStorageService` | 协调运行时的安装、版本切换与回收。安装清单记录实际生效的版本。 | Ryzen 可独立更新。与客户端 JS 加载器绑定的原生库继续锁定版本。 |
| `LlmInferenceService` 和 `InferenceServiceBase` | 在现有任务队列和进程管理上增加实例复用、释放和更新互斥。 | 初期保留单模型常驻。只有适配器声明支持时才允许同一进程承载多个实例。 |

`LocalModelService` 继续作为管理入口。解析执行计划可以用纯函数实现。只有持有进程、下载任务等长期资源的模块才需要生命周期管理。

#### 文件组织形式

下图列出目标结构中的关键文件。花括号合并同级条目，`[+]` 表示计划新增的文件或目录树，`[?]` 表示按需拆分。现有文件位置见[当前目录结构](../../../../docs/dev/references/ai/local-models.md#layout)。

```text
packages/provider-registry/
├── src/
│   ├── creators/
│   ├── providers/
│   ├── engines/{index,types,ryzen-hybrid-bridge}.ts
│   ├── local-models/{qwen,gemma,metadata,expand,types}.ts
│   ├── hardware-profiles/
│   ├── schemas/{local-model,local-file}.ts
│   └── {localModels,localRuntimes}.ts
├── scripts/generate-local-models.ts
└── data/{local-models,local-runtimes}.json

src/main/ai/
├── provider/
│   ├── extensions.ts
│   └── custom/localLlm/localLlmProvider.ts
└── localModel/
    ├── index.ts
    ├── LocalModelService.ts
    ├── acquisition/
    ├── installation/
    │   ├── BundleInstaller.ts
    │   ├── LocalModelStorageService.ts
    │   ├── RuntimeArtifactManager.ts
    │   └── {modelBundles,modelResolution,modelResources}.ts
    ├── capabilities/
    │   ├── llm/
    │   │   ├── LlmInferenceService.ts
    │   │   └── {protocol,chatSettings,toolSchema,memoryFit,recommendations}.ts
    │   ├── {embedding,asr,tts,ocr}/
    │   └── taskHooks.ts
    ├── runtime/
    │   ├── InferenceServiceBase.ts
    │   ├── {inferenceProcess,inferenceAcceleration,modelRuntime,protocol}.ts
    │   ├── executionPlan.ts                         [+]
    │   ├── instanceManager.ts                       [?]
    │   └── utilityEntries/
    │       ├── inferenceLlm.ts
    │       └── inferenceLlmHandlers.ts
    └── engines/                                     [+]
        ├── types.ts
        ├── registry.ts
        ├── {nodeLlamaCpp,llamaServer,mlx}/
        │   └── {adapter,executor}.ts
        └── ryzenHybridBridge/
            ├── adapter.ts
            ├── executor.ts
            ├── protocol.ts
            └── templates/qwen35.ts
```

两个 `engines/` 目录面向不同的维护者。Registry 维护者修改发行数据和校验规则，运行 `generate:local` 生成两份 JSON。桌面端开发者在客户端注册实际执行逻辑。更新协议兼容的运行时包只需要修改 Registry 数据。

| 现有位置（相对于 `src/main/ai/localModel/`） | 迁移目标与保留职责 |
| --- | --- |
| `capabilities/llm/engineDefinitions.ts` | 将各引擎的依赖声明和能力判断移入对应的 `adapter.ts`，由 `engines/registry.ts` 注册。任务输入和标准化事件保留在 `capabilities/llm/protocol.ts`。 |
| `runtime/utilityEntries/inferenceLlmHandlers.ts` | 将原生 llama 状态和调用提取到 `engines/nodeLlamaCpp/executor.ts`。处理器保留工作进程初始化、请求分发与串行调度。 |
| `runtime/utilityEntries/{multimodalServer,mlxChat,ryzenHybridBridge}.ts` | 执行逻辑分别迁入 `llamaServer`、`mlx` 和 `ryzenHybridBridge` 的执行器，保持打包使用的进程入口稳定。 |
| `runtime/utilityEntries/{chatTemplates,qwenTools}.ts` | 由 Ryzen 执行器选择模板，Qwen 格式化和解析逻辑移入 `ryzenHybridBridge/templates/qwen35.ts`。第二个适配器采用相同契约时再提取共享模板。 |
| `installation/modelResolution.ts` 与 `runtime/InferenceServiceBase.ts` | 安装层继续查找已安装版本。`runtime/executionPlan.ts` 解析出不可变的加载计划。常驻状态留在现有宿主中，直到多个实例需要独立调度时再拆分。 |

主进程可以安全导入 `registry.ts`。只有工作进程导入执行器和原生绑定。执行计划选择测试跟随解析器，协议样例测试跟随执行器，加载、取消与释放通过任务服务验证。为已有任务增加引擎时，改动应集中在发行定义、兼容模型绑定、适配器、工作进程注册及测试。Agent Harness 和计费钩子保持不变。

#### 状态与数据归属

| 独立问题 | 依据 | 例子 |
| --- | --- | --- |
| 文件是否安装完整？ | 本地清单和已验证文件 | 远程目录撤下发行版本后，安装仍然存在。 |
| 当前能否执行？ | 已安装资源、运行时、设备与适配器的兼容性 | 缺少运行时可以修复，无需重新下载权重。 |
| 用户是否启用？ | DataApi 中的用户选择 | 修复运行时后保留用户主动禁用的选择。 |
| 当前是否已加载？ | 内存中的实例与工作进程状态 | 释放模型或进程退出后，安装与用户配置仍保留。 |

Agent 的模型引用沿用 DataApi，用户推理偏好沿用 Preference。Cache 只保存可以重新获取的信息。启动时根据清单和设备重新计算可执行性，不从缓存恢复进程句柄或显存占用。

### 服务依赖与启动顺序

以下基线取自 `198856d64f6c` 的服务钩子。实线表示调用或读取，虚线表示更新通知和维护回调。图中是运行期关系，启动顺序以图后的阶段表为准。

```mermaid
flowchart TB
  Settings --> IpcApi --> LM[LocalModelService]
  Updater[ProviderRegistryUpdaterService] -.->|catalog changed| LM
  LM --> Resolution[modelResolution]
  Resolution --> Catalog[Provider Registry snapshot]
  Resolution --> Storage[LocalModelStorageService]
  LM --> Installer[installBundle]
  Installer --> Acquisition[Download and verify]
  Installer --> Storage
  Installer --> Artifacts[RuntimeArtifactManager]
  LM -->|syncRegistration| Models[Local provider model records]
  LM -.->|replace or remove| LLM[LlmInferenceService]
  Provider[LocalLlmProvider] -->|generate| LLM
  LLM --> Storage
  LLM --> Artifacts
  LLM --> Preferences[PreferenceService]
  LLM --> UPM[UtilityProcessManager]
  UPM --> Worker[inference.llm]
  Worker --> Native[Native binding or child process]
```

| 阶段或触发条件 | 责任方与先后关系 | 调用方可以依赖的结果 |
| --- | --- | --- |
| `WhenReady` | `LlmInferenceService` 通过 `InferenceServiceBase.onInit` 注册工作进程定义，在 `onReady` 订阅聊天偏好变化。 | 注册时不加载模型，也无需等待后台存储恢复。 |
| `Background` | `LocalModelService.onInit` 恢复已安装和待完成清单，订阅 Registry 更新，再清理过期下载与无引用的归档。 | 先恢复引用再回收文件。涉及某个安装包的操作等待该包清理完成。 |
| `onAllReady` | `LocalModelService` 先同步模型注册，再探测硬件并生成推荐。 | 探测失败不影响已安装模型列表。 |
| 目录刷新 | 更新服务通知 `LocalModelService`。已有主机信息时重新计算推荐，并更新缓存中的目录版本标记。 | 新候选版本不能覆盖安装清单，也不能改变正在执行的请求。 |
| `onStop` | 管理侧取消下载并等待删除完成。推理宿主发出关闭信号并终止工作进程。 | 两方各自负责清理。关闭开始后，版本切换不得自动重新加载。 |

引入解析器后仍保持这个依赖方向。服务收集类型明确的快照并交给纯函数解析。解析器不发起下载、不查询服务容器、也不启动工作进程。替换版本时，安装器通过回调提交。推理队列决定何时允许提交，存储层负责写清单。两种阶段的服务由此避免形成循环启动依赖。

### 运行配置与实例的边界

保存的 Agent 需要稳定的模型引用，加载器需要确定的文件和可执行程序，正在生成的请求需要存活的实例。这三种引用各自有不同的生命周期。

| 概念 | 身份与归属 | 可独立变化的内容 |
| --- | --- | --- |
| 基础模型（Model） | Registry 中的创建者模型 ID | 模型家族和基础能力声明 |
| 模型变体（Variant） | 一次具体的格式转换与量化产物 | 权重分片、分词器、投影器及其相对路径 |
| 文件资源（Artifact） | 用 SHA-256 标识的已验证文件内容 | 镜像源和本地路径。每个引用分别声明用途和路径。 |
| 推理引擎（Engine） | 客户端适配器 ID 及其支持的协议 | 适配器准备输入、启动工作进程和解析事件的方式 |
| 运行时（Runtime） | 引擎、版本、目标平台和已验证的包摘要 | 可独立更新的兼容可执行文件，或由客户端锁定版本的原生绑定 |
| 计算后端（Backend） | 加载时选择的设备分配方案 | CPU、Vulkan，或 GPU 与 NPU 等受支持的组合 |
| 运行配置（Deployment） | 模型选择器和 Agent 引用的稳定本地配置 ID | 变体、适配器、版本约束、设备分配、加载选项和生成默认值 |
| 运行实例（Instance） | 按一份已解析执行计划加载的实例 | 内存、缓存、活跃请求和实际观测到的设备分配 |

#### 解析一次请求

```mermaid
flowchart TD
  Model --> Variant
  Variant -->|required files| Artifact
  Runtime -->|package files| Artifact
  Provider -->|selected ID| Deployment
  Deployment --> Resolver
  Variant --> Resolver
  Adapter --> Resolver
  Runtime --> Resolver
  Hardware --> Resolver
  Resolver -->|missing or incompatible| Diagnostics
  Resolver -->|verified dependencies| ExecutionPlan
  ExecutionPlan --> InstanceManager
  InstanceManager -->|load or reuse| Instance
  Instance -->|engine protocol| Executor[Worker executor]
  Executor -->|engine events| Instance
  Instance -->|normalized events| Provider
```

1. 本地 AI SDK Provider 根据保存的 ID 找到运行配置。解析器读取安装清单、适配器支持情况、硬件信息和请求选项，分别报告依赖缺失和组合不兼容。解析过程不下载文件，也不启动进程。
2. 适配器检查模型架构、转换格式、模板、运行时协议和设备支持，返回实际可用的输入输出模态、工具调用模式、思考开关、上下文上限和支持的参数。模型选择器和请求校验共用同一份结果。模板和解析器可以在文本协议上实现工具调用，图片请求仍需可用的视觉处理路径。
3. 解析器将执行计划绑定到已验证的文件、确切的运行时版本、后端和加载选项。实例管理器复用兼容的加载结果，或请适配器加载新实例。适配器支持时，一个进程可以承载多个实例。请求持有实例，直至生成结束或取消清理完成。
4. 单次请求可以覆盖生成默认值。温度、惩罚参数和工具通常只影响本次请求。设备分配、上下文内存分配或 KV 缓存格式变化时，重新生成执行计划，由适配器判断现有实例能否安全应用。复用实例时必须隔离不同 Agent 的会话缓存。

以 Qwen3.5 4B 为例，Vulkan 配置需要选定的 GGUF。混合推理还需要从这份 GGUF 转换的 NPU 权重和匹配的内核。缺少这些资源时，混合配置应提示缺少哪些依赖，Vulkan 配置仍可使用。第二个适配器只有在确认兼容后才能引用同一份 GGUF。共享磁盘文件并不意味着共享显存。

### 生命周期转换

下图定义目标行为中可观察的状态，无需新增四个持久化枚举。安装进度按发行版本跟踪，运行时按包和目标平台跟踪，可执行性按运行配置计算，驻留状态按加载计划跟踪。用户是否启用模型单独记录，只随用户明确操作变化。

#### 1. 安装与修复

```mermaid
stateDiagram-v2
  [*] --> Absent
  Absent --> Downloading: install
  Downloading --> Partial: interrupt with reusable data
  Downloading --> Absent: cancel without reusable data
  Partial --> Downloading: resume
  Downloading --> Verifying: files received
  Verifying --> Installed: verified and committed
  Verifying --> NeedsRepair: invalid file
  Installed --> NeedsRepair: missing or changed file
  NeedsRepair --> Downloading: repair
  Installed --> Removing: remove
  Partial --> Removing: discard
  NeedsRepair --> Removing: discard
  Removing --> Absent: deletion confirmed
```

`BundleInstaller` 在一次安装中固定候选版本。存储层把已验证的文件记入 `pending.json`，校验完成后才发布 `manifest.json`。损坏文件不得以已验证状态续用。用 B 替换 A 时，B 可以处于部分下载状态，A 仍保持已安装。删除失败后先重新扫描剩余文件，再发布状态。

#### 2. 运行时选择与替换

```mermaid
stateDiagram-v2
  [*] --> Missing
  Missing --> Staging: install
  Staging --> Missing: first install failed
  Staging --> Available: verified first install
  Available --> Updating: compatible update requested
  Updating --> Available: cancelled before switch
  Updating --> Switching: verified and readers drained
  Switching --> Available: activated
  Switching --> Restoring: activation failed
  Restoring --> Available: previous revision restored
  Restoring --> Unavailable: recovery failed
  Unavailable --> Staging: repair
  Available --> Missing: remove after dependency check
```

`RuntimeArtifactManager` 协调资源获取和使用预留。下载候选包时，旧版仍然生效。激活成功后才能回收回滚所需文件。恢复失败时保留激活和恢复两次错误，将受影响的配置标记为不可用，保留模型权重。与 JS 绑定的运行时只能选择当前客户端支持的版本。

#### 3. 运行配置的可执行性

```mermaid
stateDiagram-v2
  [*] --> Resolving: select or restore
  Resolving --> Incompatible: unsupported combination
  Resolving --> MissingDependencies: compatible but incomplete
  Resolving --> Runnable: plan verified
  MissingDependencies --> Resolving: install or repair
  Incompatible --> Resolving: change selection or device
  Runnable --> Resolving: installed revision or load options change
```

共享运行时发生变化后，重新计算所有依赖它的运行配置。缺少 NPU 文件会阻止混合推理，独立的 Vulkan 配置仍可运行。仅覆盖生成参数不会使加载结果失效。请求出队时重新核对固定版本，防止删除后执行过期计划。

#### 4. 常驻实例与请求归属

```mermaid
stateDiagram-v2
  [*] --> Unloaded
  Unloaded --> Loading: explicit load or first request
  Loading --> Loaded: worker confirms load
  Loading --> Unloaded: cancelled or failed after cleanup
  Loaded --> Generating: admit request
  Generating --> Loaded: complete or cancel with reusable session
  Generating --> Unloading: cancel requires disposal
  Loaded --> Unloading: offload or idle timeout or plan change
  Unloading --> Unloaded: release confirmed
  Loaded --> Unloaded: worker exit
  Generating --> Unloaded: worker exit and request failure
```

推理宿主管理任务队列。手动释放排在活跃请求之后。取消生成后，只有适配器确认会话可复用时才回到 `Loaded`。Ryzen 适配器在取消时销毁会话。工作进程崩溃后清除驻留状态并让当前请求失败，下次请求重新检查可执行性后可以再次加载。已经部分输出的回合不得自动重放。

#### 模型保活（Keep Alive）

**现有行为。** 每个聊天模型通过 Preference 保存 `idleUnloadMinutes`，默认 10 分钟，0 表示关闭空闲自动释放。手动加载和生成都由 `LlmInferenceService` 将该值应用到当前聊天工作进程。`ProcessHost` 负责计时，到期时再次检查进程代次、就绪状态、未完成调用、开放流和停止屏障。设置作用于模型，计时器目前作用于整个进程。

**目标规则。** 图中的 `Idle` 与 `InUse` 分别细化上一张图的已加载空闲期和请求占用期。保活只影响空闲回收，不改变安装状态、模型身份或加载计划。复用权重也不授权跨会话复用对话缓存。

```mermaid
stateDiagram-v2
  [*] --> Idle: load confirmed
  Idle --> InUse: acquire before dispatch
  InUse --> Idle: last request closed and reusable
  InUse --> Released: abort requires disposal
  Idle --> Idle: timeout changed or new deadline
  Idle --> Released: valid deadline and no users
  Idle --> Released: manual offload or replacement
  Released --> [*]
```

| 事件 | 计时与资源归属 |
| --- | --- |
| 手动 Load 或首次推理 | 加载确认后若没有请求，开始计时。手动加载遵循同一超时设置。 |
| 新请求、流式输出、取消 | 分发前取得使用权并撤销旧倒计时。等待最后一个请求或流关闭，包括取消清理，再从零计时。需要销毁会话的取消直接结束驻留。 |
| Agent 等待工具或审批 | 工作进程没有活跃调用时计入空闲时间。等待超过期限可以释放，下轮按原配置重新加载。Agent 会话保持打开本身不占用模型。 |
| 修改超时 | 空闲时从修改时刻按新值重新计时。忙碌时在下一次空闲生效。设为 0 清除计时器。 |
| 释放、切换、关机 | 手动释放、模型切换、运行时替换和退出应用优先于保活。关闭到托盘仍沿用原策略。旧计时器不得释放新实例。 |

单模型常驻期间复用 `ProcessHost` 的计时器。若以后同一进程承载多个实例，将空闲期限和使用计数移到实例管理器。只释放到期且无人使用的实例，最后一个实例释放后才允许按空闲策略停止宿主进程。不要让两层计时器竞争同一份资源。

#### 推理中切换版本

```mermaid
sequenceDiagram
  participant M as LocalModelService
  participant I as BundleInstaller
  participant Q as LlmInferenceService
  participant S as Storage
  participant W as Worker
  M->>I: Stage runtime B for installed A
  I->>S: Verify B and retain A
  I->>Q: Queue replacement with commit callback
  Q->>Q: Wait for prior requests and check cancellation
  opt A is resident
    Q->>W: Stop A and await release
  end
  Q->>S: Commit B
  opt Previously resident and still admitted
    Q->>W: Load B
    alt Load succeeds
      W-->>Q: B ready
    else Load fails
      Q->>S: Restore manifest A
      Q->>W: Attempt to reload A
      Q-->>I: Report update failure even if A recovers
    end
  end
  I-->>M: Return outcome
  M->>M: Reconcile affected registrations
```

| 并发操作 | 顺序与恢复规则 |
| --- | --- |
| 取消与提交 | 排队中的切换可以取消。清单写入开始后必须等待结果再释放预留。如果取消前已停止 A，可以保留 A 的安装版本并让它处于未加载状态。 |
| 删除与生成 | 先标记正在删除，阻止新请求进入。拒绝过期的排队请求，停止相关工作进程后再删除文件。重复删除共用同一操作。普通释放不删除文件。 |
| 删除与下载 | 取消并等待下载结束，等待同一安装包的清理任务完成，再删除并同步注册状态。回收共享资源前检查其他清单、待完成安装、预留和活跃使用者。 |
| 中断后重启 | 先读已提交清单，保留可以重试的兼容暂存文件。必要文件未通过校验时提示修复。不要从磁盘恢复驻留状态。 |

#### 迁移顺序

1. 保留 Registry 下发格式、安装目录和旧发行 ID。将已有 ID 映射到默认运行配置，保证离线可用。
2. 先用原生绑定、HTTP 和 stdio 验证同一适配器契约，再将协议和模板移到对应执行器。通过现有管理入口独立解析与更新运行时。
3. 让选择器、请求校验和加载流程共用执行计划的能力解析结果，再按计划判断实例能否复用。
4. 验证同一变体可以绑定多个兼容引擎后，再引入共享存储。回收前必须能识别取消和重启后仍需保留的资源。

## Alternatives considered

- 为每个引擎和平台分别建立安装包可以保留现有 ID，却会重复记录安装状态。仅做文件去重也无法告诉 Agent 应使用哪个模板、哪些能力和哪台设备。运行配置显式保存这些选择。

## Verification
- AC1 — 离线重新打开引用已有发行 ID 的 Agent，无需重新下载即可解析到原先验证过的文件和适配器。(verification: 集成测试，运行配置解析)
- AC2 — 只有一份 GGUF 且没有 NPU 文件时，Vulkan 仍可选择，混合配置会报告缺失依赖。图片输入在发往纯文本工作进程前被拒绝。(verification: 单元测试，适配器与 Provider)
- AC3 — 修改温度可复用已加载实例。生成期间请求释放会等待读取结束。运行时替换失败后恢复原可用版本，权重保持完好。(verification: 集成测试，实例管理器)
- AC4 — 两个兼容配置使用同一份已验证的权重。删除其中一个并重启，另一个仍可用。删除最后一个配置后的清理仍保护未完成任务和活跃使用者。(verification: 集成测试，存储层)
- AC5 — 阻塞生成，排队释放，再连续请求两次删除。两次调用只执行一次删除。排队请求不会打开已删除的文件，共用该运行时的另一份安装仍能运行。(verification: 集成测试，推理队列与存储层)
- AC6 — 分别在提交前、提交中和重新加载失败后中断替换。每种情况重启后核对已提交版本、修复提示和驻留状态，确保没有陈旧实例。(verification: 集成测试，运行时替换)
- AC7 — 流式生成期间将模拟时钟推进到超时之后，只有流关闭并经过完整空闲期才释放。覆盖修改超时、设为零、手动释放、工具等待和替换后的旧计时器。(verification: 单元测试，进程宿主与推理服务)

## Consequences
每次根据最新目录重新计算发行 ID 映射可能改变原有选择，因此要持久化初始绑定。摘要相同只能证明文件内容相同，复用前仍需检查适配器与配套文件的兼容性。
