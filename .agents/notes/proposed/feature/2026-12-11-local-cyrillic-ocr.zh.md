# Agent Note: 本地西里尔文字 OCR

Status: proposed

[English](2026-12-11-local-cyrillic-ocr.md) | 中文

## Problem

随应用提供的 `pp-ocrv6-medium` 识别字典有 18,708 个条目，U+0400–U+04FF 范围内的码位为零。在 [#27217](https://github.com/CherryHQ/cherry-studio/issues/27217) 报告的俄文扫描页中，检测阶段保留了文字的位置，识别阶段却只留下条款编号和标点。文档处理器把这些残片作为页面文本返回，没有提示正文丢失。

[全空 OCR 失败记录](../../implemented/bug-fix/2026-12-01-local-document-ocr-empty-result.md) 继续负责整份文档都没有识别出文本的情况。

## Proposal

提供一个单独安装、由用户主动选择的 PP-OCRv6 西里尔文字模型包。苏垚于 2026-12-11 20:46（北京时间）同意交付本地识别器。新增可下载模型包、持久化偏好、路径注册项、检测模型复用、多页面设置，以及尽力识别页面正文严重缺失的行为，构成一项重大功能变更。其目标行为、归属、验收标准、备选方案和风险需要通过 Spec 审查。

### 模型目录

模型包 ID 为 `pp-ocrv6-medium-cyrillic`，能力为 `ocr`，依赖为 `requires: ['onnxruntime-node']`。专用 `installDirKey` 为 `feature.ocr.paddleocr_cyrillic`，解析为 `path.join(appUserDataRuntime, 'models', 'pp-ocrv6-cyrillic')`，位于已纳入 `USER_DATA_KEPT` 的 `Runtime` 下。

```ts
({
  provenance: {
    license: {
      spdx: 'Apache-2.0',
      url: 'https://huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx/blob/56787d99816ae8a26017a04a3daf359a74900c3f/LICENSE'
    },
    upstream: {
      url: 'https://huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic',
      revision: 'd27719aed650c3d091682742d243632c363d9a5c'
    },
    conversion: {
      url: 'https://huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx',
      revision: '56787d99816ae8a26017a04a3daf359a74900c3f',
      license: {
        spdx: 'Apache-2.0',
        url: 'https://huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx/blob/56787d99816ae8a26017a04a3daf359a74900c3f/LICENSE'
      }
    }
  },
  files: {
    detection: {
      relPath: 'PP-OCRv6_medium_det.onnx',
      sha256: 'eb13b44b25bb36f89528b68720af8a61d9cf381176107f465db1757b65d086e1',
      sizeBytes: 62_032_837,
      minBytes: 1_000_000,
      weight: 59,
      sources: [
        { source: 'huggingface', repo: 'PaddlePaddle/PP-OCRv6_medium_det_onnx', revision: '61323801669c338b7891481ec7bac61ce31b576a', remoteFile: 'inference.onnx' },
        { source: 'hf-mirror', repo: 'PaddlePaddle/PP-OCRv6_medium_det_onnx', revision: '61323801669c338b7891481ec7bac61ce31b576a', remoteFile: 'inference.onnx' },
        { source: 'modelscope', repo: 'PaddlePaddle/PP-OCRv6_medium_det_onnx', revision: '8cb026ecab7a28b7f7e479dccd7f93ebe3ff47c1', remoteFile: 'inference.onnx' }
      ]
    },
    recognition: {
      relPath: 'PP-OCRv6_medium_rec_cyrillic.onnx',
      sha256: '7783d40db0a9a09a6c8bdd35bc707132b1308d6ad03e03e5ec174b8c14ca0920',
      sizeBytes: 62_764_959,
      minBytes: 1_000_000,
      weight: 60,
      sources: [
        { source: 'huggingface', repo: 'metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx', revision: '56787d99816ae8a26017a04a3daf359a74900c3f', remoteFile: 'inference.onnx' },
        { source: 'hf-mirror', repo: 'metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx', revision: '56787d99816ae8a26017a04a3daf359a74900c3f', remoteFile: 'inference.onnx' }
      ]
    },
    dictionary: {
      relPath: 'ppocrv6_cyrillic_dict.txt',
      sha256: 'e12f6431b18adab6688549491b4adb99692c8a06b3943955fbed3d4564620628',
      sizeBytes: 7_875,
      minBytes: 2_000,
      weight: 1,
      derivation: 'paddle_dict_from_inference_yml',
      sources: [
        { source: 'huggingface', repo: 'metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx', revision: '56787d99816ae8a26017a04a3daf359a74900c3f', remoteFile: 'inference.yml' },
        { source: 'hf-mirror', repo: 'metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx', revision: '56787d99816ae8a26017a04a3daf359a74900c3f', remoteFile: 'inference.yml' }
      ]
    }
  }
})
```

已定方案依据 `lfs.oid` 或 `Sha256`、CDN `etag` 以及完整 `inference.yml` 的 SHA-256，确认各文件在所列镜像上字节一致。西里尔文字识别模型在 ModelScope 返回 HTTP 404，参照 `kokoro-multi-lang-v1.1` 省略该来源。字典的 `sizeBytes` 指下载的 YAML 文件大小。派生文本为 2,782 字节，因此它的 `minBytes` 不得超过 2,782。

若已安装的其他模型包包含目录中 SHA-256 相同的非派生文件，优先尝试其 `file:` URL。下载引擎沿用现有的校验和原子写入流程来流式读取本地文件，文件缺失、不可读或损坏时回退到固定版本的镜像。取消操作会在回退前停止获取。

### 偏好及使用方

在 `scripts/data-classify/data/target-key-definitions.json` 中定义 `feature.local_model.ocr.model_id`，类型为 `PreferenceTypes.LocalOcrModelBundleId`（`'pp-ocrv6-medium' | 'pp-ocrv6-medium-cyrillic'`），默认值为 `pp-ocrv6-medium`。在 `src/shared/data/preference/preferenceTypes.ts` 中重新导出该类型，并在切片 1 中生成 `src/shared/data/preference/preferenceSchemas.ts`。主进程使用 `resolveSelectedOcrModelId()`，渲染进程使用 `resolveLocalOcrBundleId(usePreference(...))`。缺失或未知的值解析为标准模型包。

1. `OcrInferenceService.ts` 的 `recognize` 默认使用所选模型 ID，并将其传给 `this.run` 和 `resolveOcrModelPaths`。
2. `capabilityHooks.ts` 保留按模型终止运行时的行为，仅在删除当前所选模型包时重置默认处理器。只清除设为 `local-paddleocr` 的 `default_image_to_text` 和设为 `local-document` 的 `default_document_to_markdown`。保留模型选择和非本地默认项。
3. `resolveProcessorConfig.ts` 在 `assertProcessorUsable` 中检查所选 OCR 模型包是否就绪，其他能力仍检查其默认模型。
4. `localDocument/documentToMarkdown/handler.ts` 在 `prepare()` 中解析一次模型 ID 并检查就绪状态，然后传给 `ocrPdfPagesToMarkdown`。
5. `pdfPageOcr.ts` 对每页调用 `OcrInferenceService.recognize` 时传入固定的模型 ID。
6. `localPaddleocr/imageToText/handler.ts` 在 `prepare()` 中解析一次模型 ID 并检查就绪状态，然后传给识别服务。
7. `screenshot/recognizeText.ts` 使用所选模型包检查就绪状态并执行回退识别。
8. `ProcessorPanel.tsx` 增加带文字体系覆盖说明的 OCR 模型选择器，并把所选 ID 传给 `LocalModelRequirement.tsx`，用于检查就绪状态和显示对应文案。所选模型已就绪时立即保存，缺少模型时仅在 `LocalModelDownloadPopup.show()` 成功后保存。取消或失败时保留当前可用的选择。待提交的默认处理器仍由现有的就绪状态效应提交。
9. 知识库的 `FileProcessingSection.tsx` 将所选模型包传给 `useLocalModel` 和下载弹窗，并显示对应副标题。
10. `ScreenshotSettings.tsx` 将所选模型包传给 `useLocalModel`。
11. `LocalModelsSection.tsx` 增加西里尔文字模型包的元数据，并在 OCR 模型行显示文字体系覆盖说明。

### 识别宽度填充

仓库现用的张量路径（等比缩放到高 48、`w = max(8, round(48 × 宽高比))`、不做宽度填充、`pixel / 127.5 - 1`、红通道复制成三通道）下，钉住的西里尔识别模型什么都解不出来：干净的六行俄语渲染返回 `""`、`тл`、`р`。发布方的预处理会把归一化张量右侧用零补到 `max(640, floor(48 × 宽高比 × 1.5))`，补上之后同样的裁切能逐字解出全部六条条款。同样的填充若作用于 `pp-ocrv6-medium`，会改变 CJK 行和一条条款号，所以它必须按包选择、默认关闭。

因此该选项落在仓库本来就在维护的 `ppu-paddle-ocr` 补丁里：`preprocessImage(..., widthPadding?: { minWidth, widthScale })`，由 `RecognitionOptions.widthPadding` 透传，两个张量构造函数都遵守它，不传时行为与现在逐字节一致。只有 `pp-ocrv6-medium-cyrillic` 在目录里设 `{ minWidth: 640, widthScale: 1.5 }`；`pp-ocrv6-medium` 不传覆盖，张量保持逐字节一致。补丁仍只是并排在既有 `onSessionFallback` 改动旁边的最小增量，上游一旦提供等价选项即删除。

### 非目标

- 自动逐页分类文字体系、二次识别回退、识别时下载，以及路由到远程或云端 OCR。
- 在 `inferenceOcrHandlers.ts` 中加入 `{ noCache: true }` 选项，或使用模拟引擎测试 `noCache`。
- 在 `LocalModelStorageService` 上新增公开的 `findInstalledFileBySha256` API、通过 `BundleInstaller` 传递回调、添加 `COPYFILE_FICLONE` 分支，或通过 `SharedArtifact` 迁移把 `PP-OCRv6_medium_det.onnx` 移出 `feature.ocr.paddleocr`。
- PP-OCRv5 移动端模型包，或阿拉伯文、韩文、天城文、泰文、希腊文和希伯来文等额外文字体系模型包。
- 修改 RAG 的数据结构或分块方式，或在 `local-paddleocr`、聊天附件、`ReadFileTool`、翻译及截图 OCR 中加入 PDF 正文识别缺失提示。
- 修改 `@firecrawl/anydoc` 或 `pdfjs` 的 PDF 文本层提取、超出上述按需 `widthPadding` 的 `ppu-paddle-ocr` 补丁、增加 Windows MSVC/VC++ 运行时诊断、添加包变更集，或将 `docs/dev/references/ai/local-models.md` 加入 `translation-pairing.manifest.json`。

## Alternatives considered

- 只提示。从新产品决定起，交付结果须包含可读的西里尔文字，仅靠提示无法恢复正文。
- 使用 2.5 MB 的西里尔文字 `tiny` 版本。其模型卡把 «Мир» 误读成 «Пир»。
- 使用官方 PP-OCRv5 移动端西里尔文字模型。不同代的架构需要在现有 v6 流程之外增加第二套引擎。
- 自动检测文字体系并进行第二次推理。自动下载需要联网，第二套模型和第二次推理会使下载量和延迟翻倍。未标注的 `MAMA` 和 `МАМА` 可以是完全相同的栅格图，无法根据识别缺失区分。
- 将两个识别器放入同一个模型包。这会强制从不使用西里尔文字的用户多下载 62.8 MB。西里尔字典的中日韩字符数为零，用它识别中日韩文字会破坏识别结果。

## Acceptance criteria

- AC1 — 选择西里尔文字模型包后，通过 `local-document` 处理俄文扫描页，可以在条款编号旁得到西里尔文字正文词语。 (verification: 实现 PR，真实离线 ONNX 回放)
- AC2 — 标准模型包已能识别的页面保持逐字节相同的输出，从不选择西里尔文字模型包的用户不会新增下载。 (verification: 实现 PR，回归测试套件)
- AC3 — 尽力识别正文严重缺失。仅当有足够的正文检测框，且识别结果退化为空白、零置信度或稀疏标点时，才用一条与模型无关、带页码的本地化提示替换残片。保留有歧义的页面和字迹浅但仍可读的已覆盖页面的输出。未标注的扫描图无法证明文字体系的身份。这是检测识别结果严重缺失的启发式规则，不是文字体系分类器。 (verification: 实现 PR，使用真实未覆盖扫描件和字迹浅的已覆盖扫描件校准)
- AC4 — 识别全程在本地运行，不调用远程 OCR，也不在识别时下载。 (verification: 实现 PR，阻断网络的 ONNX 回放和推理测试)
- AC5 — 每个来源固定到 40 字符的修订版本，每个文件提供 `sha256`、`sizeBytes` 和 `minBytes`，Apache-2.0 来源信息将修订版本与各自的仓库配对。专用 `installDirKey` 隔离卸载操作，卸载仅清除使用被卸载模型包的处理器默认项。 (verification: 实现 PR，模型目录、下载、路径和卸载测试)
- AC6 — 用户在选择 OCR 模型或查看模型说明时都能看到文字体系覆盖范围。 (verification: 实现 PR，渲染进程测试和 Electron 交互验证)

## Risks

未覆盖的六行扫描页可能只产生六个宽检测框。从现有的正文缺失判断规则出发，根据真实 ONNX 输出校准，仅保留未覆盖样本和可读对照样本能证明必要的保护条件。保留全空失败流程，并避免擦除字迹浅但仍可读的已覆盖文字。

各模型包共用一条英文提示原文 `OCR notice for page {{page}}: The selected local OCR model could not recognize this page's text; the page's script may not be supported by this model.`。

## Consequences

第二个模型包新增约 62.8 MB 的可选识别权重，以及字典。已安装的标准检测模型有效时，通过 SHA-256 复用，无需再次下载检测模型。唯一新增的偏好默认为 `pp-ocrv6-medium`。页面被替换时，RAG 索引提示句，原来无法阅读的残片不进入索引。

## Verification

从 `main` 的 `398c29a4` 出发，通过 `gh-create-pr` 先创建堆栈底层的 Spec PR，填写 `Spec PR: This PR`。门禁为 `pnpm docs:check-notes`、`pnpm docs:check-pairing` 和 `pnpm docs:check`。[`.agents/notes/proposed/AGENTS.md`](../AGENTS.md) 的目录级规则要求实现层开始前，Spec PR 的当前 head 必须已有一次明确的人工 `APPROVED` 复核；对本文件的实质性修改会让该批准失效。使用 `gh-stack` 将 `fix/27217-local-ocr-unsupported-script` 的 `3a14a933`（[#27244](https://github.com/CherryHQ/cherry-studio/pull/27244)）叠到 Spec 上，再按顺序执行两个可独立构建和测试的切片。

1. **模型目录、偏好、检测模型复用和主进程使用方。** 用 `pnpm data:generate` 生成偏好 schema，用 `pnpm i18n:sync` 更新主进程各语言中与模型无关的提示，并添加最小的渲染进程模型元数据和英文键，以保持 Web 类型检查通过。针对主进程运行聚焦的 Vitest 测试套件，覆盖目录、本地镜像复用和回退、路径隔离与重置、模型切换、卸载、处理器就绪状态、文档和图像处理器、截图 OCR 以及离线推理。在 UI 工作开始前执行真实离线回放。门禁为 `pnpm build:agent-runtimes`、聚焦的主进程 Vitest 套件、`pnpm typecheck:node`、`pnpm typecheck:web`、`pnpm lint` 和 `pnpm i18n:check`。
2. **设置、知识库、截图 UI、渲染进程本地化和参考文档。** 完成选择器、下载和覆盖范围 UI、渲染进程测试、`pnpm i18n:sync` 及翻译，以及仅英文的 `docs/dev/references/ai/local-models.md` 更新。门禁为聚焦的渲染进程 Vitest 套件、`pnpm typecheck:web`、`pnpm i18n:check`、`pnpm lint`、`pnpm agent-notes:check-transition --base <spec-branch>`、`pnpm docs:check`、`pnpm change:scope --base <spec-branch>`、`pnpm docs:affected --base <spec-branch>`，以及通过 `cherry-electron-dev` 进行 Electron 交互验证。只有为全部六项验收标准提供证据的最后一层才将三件套移至 `implemented/feature/` 并记录实际证据。

合并前必须执行离线回放。在临时目录中用 `@napi-rs/canvas` 和 PDF 图像 XObject 生成纯图像 PDF，不含文本操作符，也不提交二进制样本。为临时 `userData` 安装 `onnxruntime-node` 和 `pp-ocrv6-medium`。记录 `latin-cjk-control.pdf` 和 `faint-covered-form.pdf` 的基线 Markdown，再安装西里尔文字模型包，断言复用已安装的检测模型时远程检测模型请求数为零。用 `undici` 的 `BlockedDispatcher` 阻止网络请求，或断开网络。用真实的 `createPdfParser` 和 ONNX，从 `prepare` 到 `execute` 运行真实的 `localDocumentToMarkdownHandler`。

- 西里尔文字模型包识别 `russian-6line.pdf` 时（单页 1240×1754 RGB 图像，白底 32 px 黑色 Arial 或 Helvetica Neue 字体，五条编号条款加合约编号），在 `1.7`–`3.1` 的条款编号旁恢复 `договор`、`Стороны`、`Оплата` 和 `споры`，并保留 `RU-2026-01`。
- 标准模型包识别 `latin-cjk-control.pdf` 时，其英文、简体中文和日文的 Markdown 与基线逐字节相同。识别 `faint-covered-form.pdf` 时，保留可读的英文标签和条款编号，不显示提示。
- 标准模型包识别 `russian-6line.pdf` 时，用一条提示替换正文严重缺失的页面，包括每行都被检测合并为一个宽框的情况。标准模型包识别 `mixed-uncovered-middle.pdf` 时只替换未覆盖的第 2 页阿拉伯文，第 1 页拉丁文字和第 3 页中日韩文字保持逐字节相同；西里尔模型包能读出第 1 页，并把第 2、3 页各替换为同样的提示——这正是单一钉死识别模型无法覆盖的混合文字体系情形。
