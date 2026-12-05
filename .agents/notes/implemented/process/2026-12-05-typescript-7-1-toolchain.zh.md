# Agent Note: TypeScript 7.1 与 Oxlint 工具链迁移

Status: implemented

[English](2026-12-05-typescript-7-1-toolchain.md) | 中文

## 问题

Cherry Studio 用 tsrs 执行独立类型检查，用 Oxlint 和 `oxlint-tsgolint@7.0.2007` 执行类型感知 lint。ESLint 原先负责仓库的架构规则，部分脚本和声明构建依赖经典 TypeScript API。即使应用类型检查通过，编译器升级也可能改变 lint 诊断或发布的声明。

## 决策

两轮 lint 均由 Oxlint 执行。类型感知检查将警告视为失败，仓库规则检查保留警告的提示性质，并用仓库自有的 JavaScript 规则检查架构约束。文件名大小写冲突检查仍属于 lint 门禁。

已迁移的编译器脚本与 watch 命令使用官方 TypeScript 7.1.1 RC API 和 CLI。`i18n:check` 用原生 API 扫描主进程翻译键。未使用翻译键扫描和硬编码字符串扫描使用 `ts-morph@27.0.2` 和它内置的 TypeScript 5.9.2。声明构建使用 tsdown 0.23.8 和 rolldown-plugin-dts 0.30.4 支持的原生生成器。包清单中的 ESM 和 CJS 导出指向实际产物。

应用的独立类型检查继续使用 tsrs。根目录的经典 TypeScript 5.9 为 lint 插件提供旧版 peer API，并作为编辑器 SDK。Oxlint 从 ESLint 插件加载兼容的规则实现。仓库 lint、自动修复、编辑器 lint 和提交前 lint 均使用 Oxlint。旧版系统同步工作流继续允许在维护分支调用 ESLint。

## 考虑过的替代方案

- 升级 ESLint 的实验性原生后端仍需经典 TypeScript，并会引入另一套类型感知 lint 后端。
- 用 ESLint 执行仓库规则会增加配置和进程启动开销。
- 替换应用类型检查门禁中的 tsrs 是单独的决策。初步测量支持继续使用 tsrs。

## 后果

贡献者使用同一套 lint 工具。两轮检查保留原有门禁的诊断级别策略，具体诊断会随规则实现而变化。包验证检查实际导出路径，并从消费者入口进行编译，因为即使应用类型检查通过，原生声明生成也可能改变推断类型或声明分块布局。

## 验证

- AC1 — 禁止执行 ESLint CLI 时，`pnpm lint`、`pnpm lint:fix` 和 `oxlint-repository-fix` 提交前钩子均通过。VS Code 工作区为显式保存启用了 `source.fixAll.oxc`，并推荐 `oxc.oxc-vscode`。工作区中没有 ESLint 保存操作或扩展推荐。将 `scripts/CaseCollisionProbe.ts` 和 `scripts/caseCollisionProbe.ts` 加入临时 Git 索引后，`pnpm lint` 以状态码 1 退出并报告两条路径。类型感知 lint 后端仍为 `oxlint-tsgolint@7.0.2007`。针对性 Oxlint 用例覆盖架构规则、允许的导入、警告级别和错误退出码。
- AC2 — 固定的 CLI 报告版本 7.1.1-rc。运行时模块追踪确认 `i18n:check` 加载同一版本的编译器，通过了相同的 138,070 条翻译校验。Codex 协议锁定输入生成的 TypeScript 在格式化后完全一致。原生 AST 测试和 sandbox 类型检查通过。两个保留的扫描器导入 `ts-morph`，后者导出的编译器报告版本 5.9.2。
- AC3 — 工作区库和智能体运行时构建通过。Provider Registry 和 Web Search 通过打包和消费者检查。迁移包在清单中显式声明的构建产物路径均可解析，UI 包入口经过 ESM 和 CJS 消费者验证。
- AC4 — 冻结安装、应用 node、web、e2e 类型检查和文档检查均通过。保留的经典编译器为 lint 插件提供 peer 依赖，并作为编辑器 SDK。
