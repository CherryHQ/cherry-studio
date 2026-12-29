# Agent Note: 同宿端点主机继承

Status: implemented

[English](2026-12-15-co-hosted-endpoint-host-inheritance.md) | 中文

## Problem

24 个内置预设为主要聊天端点与一个或多个同级端点声明了完全相同的 `baseUrl`（例如 dashscope 的 `openai-chat-completions` + `openai-responses`）。供应商 Host 编辑器只写入主要端点，增量裁剪会丢弃与预设相同的同级端点，因此用户对主要主机名的覆盖（Token Plan、代理、局域网 IP、自定义端口）从不会持久化到同级端点。读取时合并随后为同级端点复活预设主机名，Responses 优先模型（`endpointTypes[0] === openai-responses`）于是把请求和凭据发往错误的域名，并以 401 失败（issue #27221；与 #22861 同属端点解析类别）。

## Decision

- 在 `getCoHostedSiblingEndpoints`（`src/main/data/services/utils/coHostedEndpoints.ts`，按 `docs/dev/references/architecture/shared-layer.md` 仅归属 main）中识别同宿同级端点：规范化 `baseUrl`（去首尾空格、忽略末尾斜杠）与有效主要端点预设主机名相同的预设端点。
- 在 `ProviderRegistryService.mergeEndpointConfigs` 中读取时继承：没有分叉行 `baseUrl` 的同宿同级端点使用行的主要端点覆盖值，包括仅 dialect 的行，以及同级值与主要行相同的行（历史冻结快照将两者都冻结在种子时的目录主机，与主要端点相同不等于分叉）。主机名不同的端点（例如 dashscope 的 `anthropic-messages`）永不继承。
- 在 `ProviderService.projectEndpointConfigOverrides` 中写入时裁剪：仅当 PATCH 包含主要端点（`incomingPrimaryBaseUrl` 存在）时才丢弃与主要端点相同的回显值和过期继承值，因此仅含 Responses 的替换 PATCH 会保留其 URL（#27843/1）；保留显式分叉的同级端点（已存储的同级覆盖存在，或传入值与当前及已存储的主要端点均不同），且保留本次 PATCH 中相对写入前运行时值已修改的同级端点——即使其等于传入或已存储的主要端点：一次抽屉保存中同时提升主要端点、移动主要主机并显式设置同级端点不属于过期或与主要端点相同的回显，因此仅未变更（规范化比较）的回显被丢弃；并仅当显式选择的预设同级端点与其写入前运行时值不同（已存储覆盖、否则为仅与前一主要端点同宿时才计入的已存储前一主要端点主机、否则为预设值）、已存储同级固定与已存储主要端点分叉、或已存储预设同级固定存在但无主要端点行时才保留（镜像必须同时以已存储前一主要端点行与同宿关系为前提；仅同级固定不是快照，与无关主要端点主机相等也只是巧合而非镜像）；已存储分叉固定的未变更（规范化）回显在有效主要端点刚刚重置为预设值时也保留，使该固定能越过重置与下一次主要端点移动，而不是被悄然改挂到新主机——同一次 PATCH 中被*修改*的同级值仍仅在主要端点为自定义值时才计入，因此重置仍会恢复继承的同级端点。分叉与镜像均按写入前的主要端点（写入前存储的默认端点）判定，因此当提升默认端点使有效主要端点离开同宿分组时，已存储分叉固定的未变更回显同样保留，而前一主要端点主机的未变更回显——镜像它的冻结快照或无存储行的实时继承同级端点——在离开分组时被丢弃并解析为当前目录主机。创建时不存在可裁剪的回显——副本表单仅提交非空字段——因此创建时输入的与目录相等或与主要端点相同的同宿同级端点属于用户输入，予以保留而非作为回显裁剪。由此，请求配置中拆分回目录 URL 的选择得以保留，而首次 Host 编辑中仅回显未触碰预设同级端点的写入仍会被丢弃（#27843/3）。未变更（规范化比较）且与旧主要行相同的同级回显在主要端点移动时被丢弃，使历史冻结快照（如 beta 时代的 dashscope 行，位于 `dashscope.aliyuncs.com`）跟随新主要主机，不再把请求泄漏到旧目录主机。仅与*新*主要端点已存储行相等并不足以构成快照：提升使同级端点从不同宿的前一主要端点进入同宿分组时，位于该主机的已存储固定在被提升主要端点移动后仍保留——仅组内互换（同级端点本身即前一主要端点）时仍丢弃该回显。当本次写入使存活的同宿同级固定与传入主要端点相等、且证明其为显式输入时（键入修改、创建条目、对与前一主要端点分叉的固定的未变更回显、或在保持相等的写入中带过先前标记），在存储覆盖上盖上仅归属 main 的 `baseUrlExplicit` 标记：此后主要端点暂时移到与固定值相同也不再构成镜像，读取时继承与冻结快照丢弃均不适用，该固定在后续主要端点移动与重置后仍保留。仍与主要端点分叉的固定暂不需要标记——将主要端点移到其值上的那次写入观察到分叉并为其盖章（历史行在标记存在前存储，正由此获得标记）；仅因主要端点未移动而存活的镜像历史行仍不标记，因而仍按冻结快照丢弃。
- 在 `useProviderEndpointActions` 中通过入队时同步登记的单一队列串行化重叠的 Host 保存：入队前同步认领 `lastPersistedApiHostRef`，失败时回滚，使去抖自动保存与失焦提交在主机名相同时不会重复持久化过期同级快照（#27843/2），且同主机失焦沿用待处理持久化的结果、失败后不重试；沿用的失败向上传播，使失焦通过其 catch 记录并提示保存失败，而无调用方可提示的去抖自动保存则只记录自身失败，不泄漏未处理的 rejection。不同主机的排队保存等待排在前面的保存（而非仅第一个进行中的保存）落地，再基于最新行记录重建载荷，使修正后的主机（如自动保存 A 与失焦 B、C 竞态）携带写入后的同级值（写入时裁剪本就会丢弃），而非重新固定预设同级端点。该最新行读取失败时，排队保存直接终止，不回退到过期快照。最新操作在落地后仍保留，因此下一次保存也会基于最新行记录重建，而不是使用尚未刷新的供应商快照（在前次保存落地后回显过期的预设同级端点会被写入时裁剪当作显式拆分保留）；保存失败时，认领值恢复为上一个真正持久化的主机名，并考虑其前序操作的结果。重置通过同一队列入队并强制读取最新行记录，因此进行中的自动保存不会在重置之后落地。
- 将有效的 `defaultChatEndpoint` 透传到合并与裁剪调用方（`rowToRuntimeProvider`、`rowToReasoningProviderContext`、`create`、`update`）。

## Alternatives considered

- 删除预设中的同级端点 `baseUrl`：否决——直接 `Boolean(provider.endpointConfigs?.[ep]?.baseUrl)` 调用方（`src/shared/cliConfig/resolvers.ts`、`src/renderer/services/cliConfig/modelSupport.ts`、`src/main/services/OpenClawService.ts`、`src/main/services/deepSeekHarness/config.ts`）依赖其存在。
- 在 `resolveEffectiveEndpoint`/`getBaseUrl` 中请求时回退到 `defaultChatEndpoint`：否决——会掩盖显式分叉的同级主机名，并改变所有供应商的路由语义。
- 仅在渲染层 Host 编辑器中传播主要端点 URL：否决——会在下一次写入时把继承 URL 冻结进行，破坏增量契约。

## Consequences

不新增数据库迁移或目录重新生成；新行立即继承。与主要行相同的同级行——包括冻结在旧目录 URL 的完整历史快照（如 beta 时代的 `dashscope.aliyuncs.com`）——被视为继承而非显式固定：读取时继承，并在主要主机编辑移动主要端点时被丢弃，同一次 PATCH 中被修改的同级值则保留。与主要行分叉的同级行与无主要行时保存的预设同级固定仍为显式固定，读取时继承跳过它们，后续主要端点编辑、重置以及离开同宿分组的提升也保留它们；盖上 `baseUrlExplicit` 标记后，该固定还可在主要端点暂时与之相等后继续存活，而未标记的镜像行（历史冻结快照）仍按上述继承/丢弃行为处理；继承同级（无存储覆盖，或镜像主要行的冻结行）随主要端点在重置时一并恢复，前一主要端点主机的未变更回显（镜像冻结行或实时继承同级）在提升离开同宿分组时同样被丢弃。创建时输入的预设同级或与主要端点相同的同级按用户输入存储，因此预设副本的首次请求即按输入路由。未改动预设 `packages/provider-registry/src/providers/*.ts`，因此 `data/*.json` 保持不变。

## Verification

- Regression — `src/main/data/services/__tests__/ProviderService.coHosted.test.ts`（33 个测试）：继承（包括继承主机抵达 `resolveSdkConfig` 路由配置）、分叉保留、过期值丢弃、显式值在编辑后保留、重置恢复、仅 dialect 行继承、仅 Responses 替换保留 URL（#27843/1）、主要端点不变时显式预设同级端点保留（#27843/3）、首次 Host 编辑丢弃未触碰的预设同级端点、已存储的显式预设固定在后续主要端点编辑后保留、历史冻结快照（两端点均为旧目录主机）在主要端点移动时丢弃、冻结在当前预设主机的同级在首次主要端点移动时丢弃、与主要行镜像的同级行在读取时继承、仅尾斜杠不同的冻结同级行在主要端点移动时丢弃、无已存储主要行时已存储预设同级固定在主要端点移动后保留、显式预设固定在主要端点重置及后续移动后保留、无主要行的预设同级固定在预设主要端点的回显 PATCH 后保留、仅尾斜杠不同的冻结预设同级在首次主要端点移动时丢弃、仅同级与自定义主要行的预设固定在提升离开同宿分组时保留（且在切回并后续移动后仍保留）、冻结快照在提升离开分组时丢弃、预设副本创建时输入的预设同级与主要端点相同同级保留、提升不同端点时不冻结实时继承同级、无关前一主要端点不使预设回显被误判为修改、与无关前一主要端点主机巧合相等的显式预设固定保留、提升端点并移动主要主机时显式修改为已存储主要主机或传入主要主机的同级端点保留、提升进入分组时与被提升主要端点已存储行相等的已存储同级固定在该主要端点移动后保留、已存储同级显式改为已存储主要主机在提升并移动时保留、冻结快照在组内提升互换时丢弃、显式保存的同级端点在主要端点暂时与之相等后移动或重置仍保留、历史分叉固定在主要端点移到其值时被盖章为显式。
- Regression — `src/main/data/services/utils/__tests__/coHostedEndpoints.test.ts`（3 个测试，仅 main）：分组、末尾斜杠、空值用例。
- Regression — `src/renderer/pages/settings/ProviderSettings/hooks/providerSetting/__tests__/useProviderEndpointActions.test.tsx`：相同主机名的重叠提交合并为一次变更，竞态失焦沿用待处理持久化的结果且失败的自动保存不重试（#27843/2）；三个不同主机的重叠保存经队列串行化（`patch:A → get → patch:B → get → patch:C`）；排队保存的最新行读取失败时不基于过期快照发出 PATCH，显式重试随后成功；排队保存与其前序操作均失败时，认领值恢复到未持久化的前序主机之前；前序操作落地但快照尚未刷新时保存仍读取最新行；重置排队等待进行中的 Host 保存；失焦沿用失败的去抖自动保存时提示保存失败。
- Regression — `ProviderService.readMerge.test.ts`、`ProviderRegistryService.test.ts`、`ProviderService.updateEndpoints.test.ts`（含 CherryIN Responses 替换回归）、`endpoint.test.ts`、`provider.test.ts`、`providerTopology.test.ts`：既有合并与路由行为不变。
- Regression — `tsc --noEmit -p tsconfig.json` 通过；相关文件的 `oxlint` 通过。
