# Agent Note: TypeScript 7.1 与 Oxlint 工具链迁移

Status: implemented

[English](2026-12-05-typescript-7-1-toolchain.md) | 中文

## 问题

Cherry Studio 用 tsrs 执行独立类型检查，用 Oxlint 和 `tsrs-lint` 执行类型感知 lint。ESLint 原先负责仓库的架构规则，部分脚本和声明构建依赖经典 TypeScript API。即使应用类型检查通过，编译器升级也可能改变 lint 诊断或发布的声明。

## 决策

Oxlint 通过 `oxlint.config.mts` 执行类型感知 lint 和仓库架构检查。`typescript/no-meaningless-void-operator` 会拒绝 `void variant` 这类非调用表达式。为避免透传已排除的属性并保留回调签名，`no-unused-vars` 允许解构中与剩余绑定同级的字段及以 `_` 开头的参数未被使用。两条规则均保持错误级别。lint 门禁对整轮检查启用 `--deny-warnings`，随后检查文件名大小写冲突。

已迁移的编译器脚本与 watch 命令使用官方 TypeScript 7.1.2 API 和 CLI。`i18n:check` 用原生 API 扫描主进程翻译键。未使用翻译键扫描和硬编码字符串扫描使用 `ts-morph@27.0.2` 和它内置的 TypeScript 5.9.2。声明构建使用 tsdown 0.23.8 和 rolldown-plugin-dts 0.30.4 支持的原生生成器。包清单中的 ESM 和 CJS 导出指向实际产物。

应用和 sandbox 的独立类型检查使用工作区的 tsrs。根目录的经典 TypeScript 5.9 只为 lint 插件的旧版 peer API 和编辑器 SDK 保留：`eslint-plugin-unused-imports` 和 `@eslint-react` 插件直接或通过 `@typescript-eslint` 包加载它。工作区包声明 TypeScript 7.1.2，包内的编译器测试使用 `@typescript/native/*`。工作区导入禁令禁止源码、脚本、包测试和插件导入 `typescript`。Oxlint 从 ESLint 插件加载兼容的规则实现。渲染进程的静态导入环由 Oxlint 检查。`import-x/no-cycle` 使用 `oxc-parser` 解析依赖，检测经过字面量动态导入的环。仓库 lint、自动修复、编辑器 lint 和提交前 lint 均使用 Oxlint。旧版系统同步工作流继续允许在维护分支调用 ESLint。

## 考虑过的替代方案

- 升级 ESLint 的实验性原生后端仍需经典 TypeScript，并会引入另一套类型感知 lint 后端。
- 用 ESLint 执行仓库规则会增加配置和进程启动开销。
- 分两轮运行 Oxlint 可以保留仓库规则警告的提示性质，但需要贡献者维护两份配置。
- 替换应用类型检查门禁中的 tsrs 是单独的决策。初步测量支持继续使用 tsrs。

## 后果

所有 Oxlint 诊断都会阻断 CI lint 门禁。包验证检查实际导出路径，并从消费者入口进行编译，因为即使应用类型检查通过，原生声明生成也可能改变推断类型或声明分块布局。UI 构建将入口加载时用到的纯 ESM 依赖打入产物，使 CommonJS 入口可在 Node 18 上加载。

## 验证

- AC1 — `pnpm lint` 使用一份 Oxlint 配置，警告会阻断检查。只有一条跨页面导入警告的测试用例验证 `--deny-warnings` 以状态码 1 退出。VS Code 工作区使用 `source.fixAll.oxc` 处理显式保存，并推荐 `oxc.oxc-vscode`。将 `scripts/CaseCollisionProbe.ts` 和 `scripts/caseCollisionProbe.ts` 加入临时 Git 索引后，`pnpm lint` 以状态码 1 退出并报告两条路径。Oxlint 现使用工作区 `tsrs` 包提供的 `tsrs-lint`。
- AC2 — 固定的 CLI 报告版本 7.1.1-rc。运行时模块追踪确认 `i18n:check` 加载同一版本的编译器，通过了相同的 138,070 条翻译校验。Codex 协议锁定输入生成的 TypeScript 在格式化后完全一致。原生 AST 测试和 sandbox 类型检查通过。两个保留的扫描器导入 `ts-morph`，后者导出的编译器报告版本 5.9.2。
- AC3 — 工作区库和智能体运行时构建通过。Provider Registry 和 Web Search 通过打包和消费者检查。迁移包在清单中显式声明的构建产物路径均可解析，UI 包入口经过 ESM 和 CJS 消费者验证。
- AC4 — 冻结安装、应用 node、web、e2e 类型检查和文档检查均通过。保留的经典编译器为 lint 插件提供 peer 依赖，并作为编辑器 SDK。
- AC5 — 移除 `@typescript-eslint/parser` 后，经过 TypeScript 模块的测试环报告路径 `./c:2`；把回边改为纯类型导入后，同一依赖图通过检查。在脚本、包测试和插件中导入 `typescript` 的测试用例均被 lint 拒绝。插件 SDK、协议包和 VCS 插件的边界测试在 `@typescript/native/*` 上通过。
